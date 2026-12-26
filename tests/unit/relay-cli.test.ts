// 终端里的接力命令：看计划、收尾、取通知、等动静
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { main } from '../../src/cli/index.js';
import { ChorusStore } from '../../src/core/store.js';
import { planWorkflow } from '../../src/core/workflow.js';

let home: string;
let store: ChorusStore;

async function cli(...args: string[]): Promise<{ code: number; out: string }> {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const code = await main([...args, '--home', home]);
    return { code, out: log.mock.calls.map((c) => c.join(' ')).join('\n') };
  } finally {
    log.mockRestore();
  }
}
const plan = () =>
  planWorkflow(store, 'claude', { workflow_id: 'shop', title: '结账页', goal: 'g', repo_path: home, steps: [
    { id: 'api', role: '接口', vendor: 'codex', goal: 'g' },
    { id: 'ui', role: '界面', vendor: 'claude', goal: 'g', mode: 'write', after: ['api'] },
  ] }).steps.map((s) => s.taskId) as [string, string];
function finish(taskId: string): void {
  const { dispatch } = store.createDispatch({ taskId, vendor: 'codex', mode: 'read' });
  store.markRunning(taskId, dispatch.dispatchId, { pid: process.pid });
  store.audit('workflow_report', { taskId, dispatchId: dispatch.dispatchId, detail: { status: 'done' } });
  store.reportDispatch(taskId, dispatch.dispatchId, { outcome: 'succeeded', summary: '接口看完了' });
}

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), 'chorus-relay-cli-'));
  store = ChorusStore.open({ home });
});
afterEach(() => {
  store.close();
  rmSync(home, { recursive: true, force: true });
});

describe('chorus workflow', () => {
  it('列出计划，看每一步到哪了、派了几次；写入步骤没授权不启动', async () => {
    const [api] = plan();
    finish(api);
    expect((await cli('workflow')).out).toContain('结账页');
    const { out } = await cli('workflow', 'status', 'shop');
    expect(out).toMatch(/api\s+已完成.*接口看完了/);
    expect(out).toMatch(/ui\s+就绪，还没启动/);
    expect(out).toContain('已派 1 次，自动接力上限 12');
    await expect(cli('workflow', 'run', 'shop', 'ui')).rejects.toThrow('明确授权');
  });

  it('收尾：做完的留着，没做的取消；还有在跑的不让收', async () => {
    const [api, ui] = plan();
    const { dispatch } = store.createDispatch({ taskId: api, vendor: 'codex', mode: 'read' });
    await expect(cli('workflow', 'close', 'shop')).rejects.toThrow('api');
    store.abandonDispatch(api, dispatch.dispatchId);
    finish(api);
    await cli('workflow', 'close', 'shop');
    expect(store.getTask(api).status).toBe('done');
    expect(store.getTask(ui).status).toBe('cancelled');
  });
});

describe('chorus notifications', () => {
  it('终端里只取走没人认领的；留给主窗口的看得到，但还在', async () => {
    const mine = store.createTask({ title: 't', goal: 'g' }).taskId;
    const theirs = store.createTask({ title: 't', goal: 'g', coordinator: 'claude' }).taskId;
    finish(mine);
    finish(theirs);
    const first = (await cli('notifications')).out;
    expect(first).toContain(mine);
    expect(first).toMatch(new RegExp(`${theirs}.*留给 claude`));
    const second = (await cli('notifications')).out;
    expect(second).not.toContain(mine);
    expect(second).toContain(theirs);
    expect((await cli('notifications', '--window', 'claude')).out).not.toContain('留给');
    expect((await cli('notifications')).out).toContain('没有新通知');
  });
});

describe('chorus wait', () => {
  it('有动静就打印出来，退出码 0；没什么可等的马上回来，退出码 1', async () => {
    const [api] = plan();
    expect(await cli('wait', 'shop')).toMatchObject({ code: 1, out: expect.stringContaining('不用等') });
    finish(api);
    const heard = await cli('wait', 'shop');
    expect(heard.code).toBe(0);
    expect(heard.out).toContain('ui 就绪');
    // 等的是任务也行；看过不算取走
    expect((await cli('wait', api)).code).toBe(0);
    await expect(cli('wait')).rejects.toThrow('等哪个');
    await expect(cli('wait', 't_nope')).rejects.toThrow('不存在');
  });
});

describe('chorus post --to', () => {
  it('写给计划里的步骤，告诉你对方什么时候会看到', async () => {
    const [api, ui] = plan();
    const { out } = await cli('post', api, '--kind', 'milestone', '--body', '价格用整数分', '--to', 'ui');
    expect(out).toContain('还没开工');
    expect(store.entriesSince(ui, 0)).toMatchObject([{ to: 'ui', body: '价格用整数分', author: 'human' }]);
    await expect(cli('post', api, '--kind', 'milestone', '--body', 'x', '--to', '前端')).rejects.toThrow('api / ui');
  });
});

it('只有 Claude Code 装得了门铃', async () => {
  await expect(cli('hook', 'codex')).rejects.toThrow('chorus wait');
});
