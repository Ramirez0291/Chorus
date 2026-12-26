// 停工提醒：放在桌面端的轮询里算。只读连接，时钟是假的。
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyConfigPatch } from '../../src/core/config.js';
import { resolveWorker } from '../../src/core/mail.js';
import { ChorusStore } from '../../src/core/store.js';
import { planWorkflow } from '../../src/core/workflow.js';
import { CommandBuilder } from '../../src/panel/commands.js';
import { ReadOnlyDb } from '../../src/panel/readonly.js';
import { recap } from '../../src/panel/recap.js';
import { PanelViews } from '../../src/panel/views.js';

const MIN = 60_000;
let home: string;
let clock: number;
let store: ChorusStore;
let db: ReadOnlyDb;
let views: PanelViews;

const stalled = (afterMin: number) => {
  clock += afterMin * MIN;
  const list = views.attention().filter((a) => a.kind === 'stalled');
  expect(views.counts().attention).toBe(views.attention().length);
  return list;
};
const plan = (last: Record<string, unknown> = {}) =>
  planWorkflow(store, 'claude', { workflow_id: 'shop', title: '结账页', goal: 'g', repo_path: home, steps: [
    { id: 'api', role: '接口', vendor: 'codex', goal: 'g' },
    { id: 'ui', role: '界面', vendor: 'claude', goal: 'g', mode: 'write', after: ['api'], ...last },
  ] }).steps.map((s) => s.taskId) as [string, string];
function run(taskId: string, status: string | null = 'done', outcome: 'succeeded' | 'failed' = 'succeeded'): number {
  const { dispatch } = store.createDispatch({ taskId, vendor: 'codex', mode: 'read' });
  store.markRunning(taskId, dispatch.dispatchId, { pid: process.pid });
  if (status) store.audit('workflow_report', { taskId, dispatchId: dispatch.dispatchId, detail: { status } });
  store.reportDispatch(taskId, dispatch.dispatchId, { outcome, summary: '好了' });
  return dispatch.dispatchId;
}

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), 'chorus-stalled-'));
  clock = Date.parse('2026-12-26T08:00:00.000Z');
  store = ChorusStore.open({ home, now: () => new Date(clock) });
  db = new ReadOnlyDb(path.join(home, 'chorus.db'));
  views = new PanelViews(db, { home, isDefaultHome: false, now: () => new Date(clock), commands: () => new CommandBuilder('chorus', home) });
});
afterEach(() => {
  db.close();
  store.close();
  rmSync(home, { recursive: true, force: true });
});

describe('停工提醒', () => {
  it('3 分钟没动静说一次，之后每 10 分钟一次，第 3 次之后不再变；每次给的都是终端命令', () => {
    const [api, ui] = plan();
    run(api);
    expect(stalled(2.9)).toEqual([]);
    const [first] = stalled(0.2);
    expect(first).toMatchObject({ taskId: ui, taskTitle: '结账页', tone: 'caution', title: '停了 3 分钟以上：ui 就绪，还没启动' });
    expect(first!.actions.map((a) => a.command.split(' --home')[0])).toEqual([
      'chorus workflow status shop', 'chorus workflow run shop ui --allow-write', 'chorus workflow close shop',
    ]);
    expect(stalled(5)[0]!.key).toBe(first!.key);
    const keys = [first!.key, stalled(5)[0]!.key, stalled(10)[0]!.key, stalled(10)[0]!.key, stalled(300)[0]!.key];
    expect(new Set(keys).size).toBe(3);
    expect(keys[2]).toBe(keys[4]);
    // 桌面端拿 key 当通知标签，最长 64 个字符；会变的部分要排在前面
    expect(keys[2]).toMatch(/^stalled:3:[a-z0-9]+:shop$/);
    expect(stalled(24 * 60)).toEqual([]);
  });

  it('有人接着干了重新数；主窗口刚取走通知也算有动静', () => {
    const [api] = plan();
    run(api);
    const key = stalled(4)[0]!.key;
    store.pullNotifications();
    expect(stalled(1)).toEqual([]);
    expect(stalled(2.5)[0]!.key).toMatch(/^stalled:1:/);
    run(api);
    expect(stalled(1)).toEqual([]);
    expect(stalled(3)[0]!.key).not.toBe(key);
  });

  it('没开工的、做完的、收了尾的、有人在跑的，都不提醒', () => {
    const [api, ui] = plan();
    expect(stalled(10)).toEqual([]);
    run(api);
    const { dispatch } = store.createDispatch({ taskId: ui, vendor: 'claude', mode: 'write' });
    expect(stalled(10)).toEqual([]);
    store.markRunning(ui, dispatch.dispatchId, { pid: process.pid });
    store.audit('workflow_report', { taskId: ui, dispatchId: dispatch.dispatchId, detail: { status: 'done' } });
    store.reportDispatch(ui, dispatch.dispatchId, { outcome: 'succeeded', summary: '好了' });
    expect(stalled(10)).toEqual([]);
  });

  it('失败、追问、审批本来就在「需要你」里，不再加一条', () => {
    const [api] = plan();
    run(api, null, 'failed');
    expect(stalled(10)).toEqual([]);
    expect(views.attention().map((a) => a.kind)).toEqual(['failed']);
  });

  it('没按协议回报的，提醒去核对；接力到了上限会写出来', () => {
    applyConfigPatch(home, { dispatch: { maxPerPlan: 1 } });
    const [api] = plan();
    run(api, 'missing');
    const [item] = stalled(4);
    expect(item!.title).toContain('api 交回来了，要核对报告');
    expect(item!.detail).toContain('上限 1');
  });

  it('桌面桥每秒轮询时推给界面', async () => {
    const [api] = plan();
    run(api);
    clock += 4 * MIN;
    const { runBridge } = await import('../../src/panel/bridge.js');
    const input = new PassThrough();
    const output = new PassThrough();
    let text = '';
    output.on('data', (d) => (text += d));
    const done = runBridge({ home, input, output, now: () => new Date(clock), pollMs: 20 } as never);
    const pushed = () => text.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as { type: string; attention?: { key: string; kind: string }[] })
      .filter((e) => e.type === 'changed').flatMap((e) => e.attention!.filter((a) => a.kind === 'stalled').map((a) => a.key.split(':')[1]));
    await expect.poll(pushed).toEqual(['1']);
    clock += 10 * MIN;
    await expect.poll(pushed).toEqual(['1', '2']);
    input.end();
    await done;
  });
});

describe('worker 之间的留言不算在问用户', () => {
  it('不进「需要你」和任务的待回答数；任务的布告板上看得到是写给谁的；动态里单独标出来', () => {
    const [api, ui] = plan();
    store.postEntry({ taskId: api, kind: 'question', body: '金额是什么格式？', author: 'claude', to: resolveWorker(store, api, 'ui') });
    expect(views.attention()).toEqual([]);
    expect(views.counts().attention).toBe(0);
    expect(views.task(ui)).toMatchObject({ counts: { openQuestions: 0 }, board: [{ to: 'ui', kind: 'question' }] });
    const item = recap(db, new Date(clock + 1000), 1).items.find((i) => i.kind === 'message');
    expect(item).toMatchObject({ taskId: ui, text: '写给 ui：金额是什么格式？' });
    store.postEntry({ taskId: ui, kind: 'question', body: '用中文吗？', author: 'claude' });
    expect(views.attention().map((a) => a.kind)).toEqual(['question']);
    expect(views.task(ui).counts.openQuestions).toBe(1);
  });

  it('还没升级的老库照样能看', () => {
    const [api] = plan();
    store.postEntry({ taskId: api, kind: 'question', body: '老问题', author: 'claude' });
    run(api);
    for (const [t, c] of [['board_entries', 'recipient'], ['tasks', 'window_id']]) store.db.exec(`ALTER TABLE ${t} DROP COLUMN ${c}`);
    clock += 10 * MIN;
    expect(views.attention().map((a) => a.kind)).toEqual(['question']);
    expect(views.task(api).board[0]!.to).toBeNull();
    expect(recap(db, new Date(clock), 1).items.some((i) => i.kind === 'question')).toBe(true);
  });
});
