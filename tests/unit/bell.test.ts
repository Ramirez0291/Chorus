// 门铃：什么时候叫主窗口、什么时候不叫、什么时候自己下班
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { dings, waitForBell, type WaitOptions } from '../../src/bell.js';
import { applyConfigPatch, loadConfig } from '../../src/core/config.js';
import { ChorusStore } from '../../src/core/store.js';
import { planWorkflow } from '../../src/core/workflow.js';

let home: string;
let store: ChorusStore;
// 等待进程和 runner 各有各的连接，库有没有变是靠 data_version 看出来的
let waiter: ChorusStore;
let win: string;

const fast = { pollMs: 10, settleMs: 40, graceMs: 60 };
const listen = (extra: Partial<WaitOptions> = {}) =>
  waitForBell(waiter, home, { taskIds: () => waiter.tasksOf(win), windowId: win, deadline: Date.now() + 2000, ...fast, ...extra });
const later = (ms: number, fn: () => void) => void setTimeout(fn, ms);

function begin(taskId: string): number {
  const { dispatch } = store.createDispatch({ taskId, vendor: 'codex', mode: 'read' });
  store.markRunning(taskId, dispatch.dispatchId, { pid: process.pid });
  return dispatch.dispatchId;
}
const end = (taskId: string, id: number, outcome: 'succeeded' | 'failed' = 'succeeded') => {
  store.audit('workflow_report', { taskId, dispatchId: id, detail: { status: 'done' } });
  store.reportDispatch(taskId, id, { outcome, summary: 'worker 自己写的话' });
};
const task = () => store.createTask({ title: 't', goal: 'g', coordinator: 'claude', windowId: win }).taskId;
const plan = (extra: Record<string, unknown> = {}) =>
  planWorkflow(store, 'claude', {
    workflow_id: 'p', title: 't', goal: 'g', repo_path: home, steps: [
      { id: 'a', role: 'r', vendor: 'codex', goal: 'g' },
      { id: 'b', role: 'r', vendor: 'codex', goal: 'g', after: ['a'], ...extra },
    ],
  }, win).steps.map((s) => s.taskId) as [string, string];

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), 'chorus-bell-'));
  store = ChorusStore.open({ home });
  waiter = ChorusStore.open({ home });
  win = store.openWindow({ agent: 'claude', sessionId: 'S', pid: process.pid }).windowId;
});
afterEach(() => {
  waiter.close();
  store.close();
  rmSync(home, { recursive: true, force: true });
});

describe('响铃', () => {
  it('派出去的活做完了就响；话是 Chorus 自己拼的，不带 worker 写的字；通知还留着', async () => {
    const t = task();
    const id = begin(t);
    later(60, () => end(t, id));
    const heard = await listen();
    expect(heard).toMatchObject({ why: 'ring' });
    const { text } = heard as { text: string };
    expect(text).toContain(`d${id}做完了`);
    expect(text).toContain('不是用户在说话');
    expect(text).not.toContain('worker 自己写的话');
    expect(store.pullNotifications()).toHaveLength(1);
  });

  it('敲过的不再敲，哪怕主窗口没去取；来了新的再敲', async () => {
    const t = task();
    end(t, begin(t));
    expect((await listen()).why).toBe('ring');
    expect((await listen()).why).toBe('nothing');
    end(t, begin(t));
    expect((await listen()).why).toBe('ring');
  });

  it('前后脚到的几件事一起说', async () => {
    const [x, y] = [task(), task()];
    const [dx, dy] = [begin(x), begin(y)];
    later(20, () => end(x, dx));
    later(45, () => end(y, dy, 'failed'));
    const heard = (await listen({ settleMs: 120 })) as { text: string };
    expect(heard.text).toContain(`d${dx}做完了`);
    expect(heard.text).toContain(`d${dy}失败了`);
  });

  it('别的窗口派的活不归它管', async () => {
    const other = store.openWindow({ agent: 'claude', sessionId: 'T', pid: process.pid }).windowId;
    const t = store.createTask({ title: 't', goal: 'g', coordinator: 'claude', windowId: other }).taskId;
    end(t, begin(t));
    task();
    expect((await listen()).why).toBe('nothing');
  });
});

describe('协作计划只在需要主窗口时响', () => {
  const ring = () => dings(store, loadConfig(home), store.tasksOf(win));

  it('中间一步做完、后面自己接着跑，不响；全做完才响', () => {
    const [a, b] = plan();
    end(a, begin(a));
    const id = begin(b);
    expect(ring()).toEqual([]);
    end(b, id);
    expect(ring()).toHaveLength(1);
    expect(ring()[0]!.line).toContain('b 已完成');
  });

  it('下一步要写文件、要授权、上限用完，或者关了自动接棒：别人还在跑也响', () => {
    const [a] = plan({ mode: 'write' });
    const side = planWorkflow(store, 'claude', { workflow_id: 'q', title: 't', goal: 'g', max_dispatches: 2, steps: [
      { id: 'x', role: 'r', vendor: 'codex', goal: 'g' }, { id: 'y', role: 'r', vendor: 'codex', goal: 'g' }, { id: 'z', role: 'r', vendor: 'codex', goal: 'g', after: ['x'] },
    ] }, win).steps.map((s) => s.taskId);
    end(a, begin(a));
    expect(ring().map((d) => d.line)).toEqual([expect.stringContaining('协作计划 p')]);
    end(side[0]!, begin(side[0]!));
    begin(side[1]!);
    expect(ring()).toHaveLength(2);
  });

  it('关了自动接棒，就绪的只读步骤也要靠它', () => {
    const [a, b] = plan();
    end(a, begin(a));
    // 没人在跑，本来就会响；这里要的是别人还在跑的情况
    const [x] = planWorkflow(store, 'claude', { workflow_id: 'q', title: 't', goal: 'g', steps: [
      { id: 'x', role: 'r', vendor: 'codex', goal: 'g' }, { id: 'w', role: 'r', vendor: 'codex', goal: 'g' }, { id: 'z', role: 'r', vendor: 'codex', goal: 'g', after: ['x'] },
    ] }, win).steps.map((s) => s.taskId);
    end(x!, begin(x!));
    begin(store.tasksOf(win).find((t) => ![a, b, x].includes(t))!);
    expect(ring().some((d) => d.line.includes('计划 q'))).toBe(false);
    applyConfigPatch(home, { dispatch: { autoRelay: false } });
    expect(ring().some((d) => d.line.includes('计划 q'))).toBe(true);
  });

  it('有步骤失败或者来问话，马上响，不等别的跑完', () => {
    const [a, b] = plan({ after: [] });
    begin(a);
    end(b, begin(b), 'failed');
    expect(ring()).toHaveLength(1);
    expect(ring()[0]!.line).toContain('失败了');
  });
});

describe('什么时候下班', () => {
  it('没有在跑的、也没人要答话，自己退出', async () => {
    task();
    expect((await listen()).why).toBe('nothing');
  });

  it('审批还没批：窗口前有人就等着，脚本里跑的不等', async () => {
    const t = task();
    store.requestApproval({ taskId: t, kind: 'human_permission', action: 'git push', scope: 'main' });
    expect((await listen()).why).toBe('ring');
    expect((await listen({ deadline: Date.now() + 200 })).why).toBe('timeout');
    expect((await listen({ attended: false })).why).toBe('nothing');
  });

  it('脚本里跑的也等在跑的活', async () => {
    const t = task();
    const id = begin(t);
    later(150, () => end(t, id));
    expect((await listen({ attended: false })).why).toBe('ring');
  });

  it('后来的顶替先来的，只有一个会响', async () => {
    const t = task();
    const id = begin(t);
    const first = listen();
    await new Promise((r) => setTimeout(r, 40));
    const second = listen();
    later(100, () => end(t, id));
    expect((await first).why).toBe('replaced');
    expect((await second).why).toBe('ring');
  });

  it('客户端没了就退出', async () => {
    const t = task();
    begin(t);
    expect((await listen({ hostPid: 2 ** 22 + 12345 })).why).toBe('host_gone');
  });

  it('runner 自己崩了，没留下通知：对账时发现，也会响，只响一次', async () => {
    const t = task();
    const { dispatch } = store.createDispatch({ taskId: t, vendor: 'codex', mode: 'read' });
    store.markRunning(t, dispatch.dispatchId, { pid: 2 ** 22 + 12345 });
    const heard = (await listen()) as { why: string; text: string };
    expect(heard.why).toBe('ring');
    expect(heard.text).toContain(`d${dispatch.dispatchId}结果未知`);
    expect((await listen()).why).toBe('nothing');
  });

  it('shell 里的 wait 不断 runner 的生死：它可能关在沙箱里，看不见外面的进程', async () => {
    const t = task();
    const { dispatch } = store.createDispatch({ taskId: t, vendor: 'codex', mode: 'read' });
    store.markRunning(t, dispatch.dispatchId, { pid: 2 ** 22 + 12345 });
    expect((await listen({ windowId: undefined, deadline: Date.now() + 100 })).why).toBe('timeout');
    expect(store.getDispatch(dispatch.dispatchId).status).toBe('running');
  });
});
