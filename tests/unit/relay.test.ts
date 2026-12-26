// 接力：上一步收尾时叫醒该接手的人。假 worker，不起真进程；runner、围栏、游标都是真的。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyConfigPatch } from '../../src/core/config.js';
import { buildHandoff } from '../../src/core/context.js';
import { ChorusStore } from '../../src/core/store.js';
import type { AdapterRunInput, AdapterRunResult, Dispatch } from '../../src/core/types.js';
import { planWorkflow, runSteps, workflowStatus } from '../../src/core/workflow.js';
import { runSpecPath, type RunSpec, type startDetached } from '../../src/detach.js';
import { passBaton, ringWorker } from '../../src/relay.js';
import { resolveWorker } from '../../src/core/mail.js';
import { executeDispatch } from '../../src/runner.js';

let home: string;
let store: ChorusStore;
let queue: number[];
let runs: { step: string; mode: string; prompt: string; resumed: boolean; dispatch: Dispatch }[];

// 和真的 startDetached 一样建派遣、写运行参数，只是不起进程，排进队里等 drain
const start: typeof startDetached = (s, h, input, spec) => {
  const r = s.createDispatch(input);
  if (!r.reused) {
    mkdirp(path.dirname(runSpecPath(h, r.dispatch.dispatchId)));
    writeFileSync(runSpecPath(h, r.dispatch.dispatchId), JSON.stringify(spec));
    specs.set(r.dispatch.dispatchId, spec);
    queue.push(r.dispatch.dispatchId);
  }
  return { ...r, runnerPid: null };
};
const specs = new Map<number, RunSpec>();
const mkdirp = (dir: string) => mkdirSync(dir, { recursive: true });

type Reply = Record<string, unknown> | string | Partial<AdapterRunResult>;
/** 写成函数：worker 跑到一半时发生点别的事，再交回报 */
type Script = Record<string, (Reply | (() => Promise<Reply>))[]>;
const block = (o: Record<string, unknown>) => `<chorus-report>${JSON.stringify(o)}</chorus-report>`;

const stepOf = (d: Dispatch) => workflowStatus(store, 'p').steps.find((s) => s.taskId === d.taskId)!.id;

async function runOne(id: number, script: Script): Promise<void> {
  const d = store.getDispatch(id);
  const step = stepOf(d);
  await executeDispatch(store, id, specs.get(id)!, {
    home,
    adapterFor: (vendor) => ({
      vendor,
      capabilities: { observable: true, askable: false, approvable: false, interruptible: true, resumable: true },
      isAvailable: async () => true,
      async run(input: AdapterRunInput) {
        runs.push({ step, mode: input.mode, prompt: input.prompt, resumed: input.resumeSessionId !== null, dispatch: d });
        const entry = script[step]?.shift() ?? { status: 'done', summary: `${step} 做完了` };
        const next = typeof entry === 'function' ? await entry() : entry;
        const raw = typeof next === 'object' && 'outcome' in next ? (next as Partial<AdapterRunResult>) : {};
        return {
          outcome: 'completed',
          nativeSessionId: input.resumeSessionId ?? `s-${step}`,
          resumed: input.resumeSessionId !== null,
          finalText: typeof next === 'string' ? next : block(next as Record<string, unknown>),
          exitCode: 0,
          stderrTail: '',
          pid: 1,
          ...raw,
        };
      },
    }),
  });
  passBaton(store, home, d.taskId, start);
}

/** 一直跑到没人可叫为止，返回跑过的步骤顺序 */
async function drain(script: Script = {}): Promise<string[]> {
  while (queue.length) {
    if (runs.length > 60) throw Error('停不下来');
    await runOne(queue.shift()!, script);
  }
  return runs.map((r) => r.step);
}

const step = (id: string, extra: Record<string, unknown> = {}) => ({ id, vendor: 'codex' as const, role: `角色${id}`, goal: `做 ${id}`, ...extra });
const plan = (steps: ReturnType<typeof step>[], extra: Record<string, unknown> = {}) =>
  planWorkflow(store, 'claude', { workflow_id: 'p', title: '计划', goal: '目标', repo_path: home, steps, ...extra } as never);
const run = (...ids: string[]) => runSteps(store, home, 'p', ids, true, start);
const states = () => Object.fromEntries(workflowStatus(store, 'p').steps.map((s) => [s.id, s.state]));
const at = (id: string) => workflowStatus(store, 'p').steps.find((s) => s.id === id)!;
const unread = () => store.pullNotifications().map((n) => n.kind);

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), 'chorus-relay-'));
  store = ChorusStore.open({ home });
  queue = [];
  runs = [];
  specs.clear();
});
afterEach(() => {
  store.close();
  rmSync(home, { recursive: true, force: true });
});

describe('自动接棒', () => {
  it('只读步骤一路接下去，写入步骤停在就绪，等人来启动', async () => {
    plan([step('a'), step('b', { after: ['a'] }), step('c', { after: ['b'] }), step('d', { after: ['c'], mode: 'write' })]);
    run('a');
    expect(await drain()).toEqual(['a', 'b', 'c']);
    expect(states()).toEqual({ a: 'succeeded', b: 'succeeded', c: 'succeeded', d: 'ready' });
    expect(runs[1]!.prompt).toContain('a 做完了');
    expect(runs.every((r) => r.mode === 'read')).toBe(true);
    expect(store.auditLog({ event: 'auto_relay' }).map((a) => (a.detail as { step: string }).step)).toEqual(['b', 'c']);
  });

  it('汇总步骤等前面全做完才启动，而且只启动一次；没有前置的步骤从不自己开跑', async () => {
    plan([step('a'), step('b'), step('x'), step('sum', { after: ['a', 'b'] })]);
    run('a', 'b');
    await runOne(queue.shift()!, {});
    expect(queue).toHaveLength(1);
    expect(states().sum).toBe('waiting');
    expect(await drain()).toEqual(['a', 'b', 'sum']);
    expect(passBaton(store, home, at('a').taskId, start)).toEqual([]);
    expect(states().x).toBe('ready');
  });

  it.each([
    ['失败', { status: 'failed', summary: '不行' }],
    ['有问题要问', { status: 'question', questions: ['用哪个？'] }],
    ['没按格式回报', '我觉得做完了'],
    ['要审批', { status: 'done', needs_approval: [{ action: '删库', scope: '生产' }] }],
    ['进程挂了', { outcome: 'failed', finalText: '' }],
  ])('上一步%s，就不往下接', async (_, reply) => {
    plan([step('a'), step('b', { after: ['a'] })]);
    run('a');
    expect(await drain({ a: [reply as Reply] })).toEqual(['a']);
    expect(states().b).toBe('waiting');
  });

  it('问题答完、审批批完之后再看一眼，就能接上', async () => {
    plan([step('a'), step('b', { after: ['a'] })]);
    run('a');
    await drain({ a: [{ status: 'done', summary: '好了', questions: ['顺便问一句？'] }] });
    expect(states()).toEqual({ a: 'question', b: 'waiting' });
    store.setEntryStatus(store.taskBrief(at('a').taskId).openQuestions[0]!.entryId, 'resolved');
    expect(passBaton(store, home, at('a').taskId, start)).toEqual([expect.stringContaining('b 已启动')]);
  });

  it('需要用户授权才能交原文的步骤，不自动启动', async () => {
    plan([step('a'), step('b', { after: ['a'], handoff: 'full' })]);
    run('a');
    expect(await drain()).toEqual(['a']);
    expect(states().b).toBe('ready');
  });

  it('到了计划的派遣上限就停，只跟主窗口说一次；主窗口亲手启动的不受限', async () => {
    plan([step('a'), step('b', { after: ['a'] }), step('c', { after: ['b'] }), step('d', { after: ['b'] })], { max_dispatches: 2 });
    run('a');
    expect(await drain()).toEqual(['a', 'b']);
    expect(states()).toMatchObject({ c: 'ready', d: 'ready' });
    passBaton(store, home, at('b').taskId, start);
    const notes = store.pullNotifications();
    expect(notes.filter((n) => n.kind === 'question').map((n) => n.message)).toEqual([expect.stringContaining('已经派了 2 次')]);
    run('c');
    expect(await drain()).toEqual(['a', 'b', 'c']);
  });

  it('计划只能把上限写得更紧，不能写得比设置更松', async () => {
    applyConfigPatch(home, { dispatch: { maxPerPlan: 1 } });
    plan([step('a'), step('b', { after: ['a'] })], { max_dispatches: 50 });
    run('a');
    expect(await drain()).toEqual(['a']);
  });

  it('设置里关掉自动接力，就和以前一样停着', async () => {
    applyConfigPatch(home, { dispatch: { autoRelay: false } });
    plan([step('a'), step('b', { after: ['a'] })]);
    run('a');
    expect(await drain()).toEqual(['a']);
    expect(states().b).toBe('ready');
  });

  it('接力自己出错，不影响已经做完的那一步，原因告诉主窗口', async () => {
    plan([step('a'), step('b', { after: ['a'] })]);
    run('a');
    const broken: typeof startDetached = () => {
      throw Error('磁盘满了');
    };
    await runOne(queue.shift()!, { a: [{ status: 'done', summary: '好了' }] }).catch(() => {});
    queue = [];
    expect(at('a').state).toBe('succeeded');
    // b 已经被真的启动过一次；换一份计划验证启动失败
    planWorkflow(store, 'claude', { workflow_id: 'q', title: 't', goal: 'g', steps: [step('a'), step('b', { after: ['a'] })] });
    const q = workflowStatus(store, 'q').steps;
    const d = store.createDispatch({ taskId: q[0]!.taskId, vendor: 'codex', mode: 'read' }).dispatch;
    store.audit('workflow_report', { taskId: q[0]!.taskId, dispatchId: d.dispatchId, detail: { status: 'done' } });
    store.reportDispatch(q[0]!.taskId, d.dispatchId, { outcome: 'succeeded', summary: 'ok' });
    store.pullNotifications();
    passBaton(store, home, q[0]!.taskId, broken);
    passBaton(store, home, q[0]!.taskId, broken);
    expect(store.pullNotifications().map((n) => n.message)).toEqual([expect.stringContaining('磁盘满了')]);
    expect(store.getDispatch(d.dispatchId).status).toBe('succeeded');
  });
});

describe('worker 之间对话', () => {
  const ask = (to: string, body = '接口返回什么？') => ({ status: 'question', summary: '卡住了', messages: [{ to, body }] });

  it('a 问 b：b 忙完手上的被叫醒回答，a 拿到答案接着干完，后面的步骤才启动', async () => {
    plan([step('a'), step('b', { vendor: 'claude' }), step('c', { after: ['a', 'b'] })]);
    run('a', 'b');
    const a = queue.shift()!;
    const script: Script = {
      a: [ask('b'), { status: 'done', summary: 'a 的最终结论' }],
      // b 跑到一半，a 来问
      b: [async () => {
        await runOne(a, script);
        expect(queue).toEqual([]);
        expect(at('a')).toMatchObject({ state: 'asking', asked: [{ to: 'b', body: '接口返回什么？' }] });
        return { status: 'done', summary: 'b 自己的结论' };
      }, { status: 'done', summary: '返回整数分' }],
    };
    expect(await drain(script)).toEqual(['b', 'a', 'b', 'a', 'c']);
    // 同事名单和提问方式，开工时就告诉了它
    expect(runs[1]!.prompt).toContain('- b：角色b（claude，进行中）');
    expect(runs[1]!.prompt).toContain('"messages"');
    // b 续着自己的会话被叫醒，看到的是 a 的原话
    expect(runs[2]).toMatchObject({ resumed: true, mode: 'read' });
    expect(runs[2]!.prompt).toContain('提问 来自 a（codex#d1）] 接口返回什么？');
    // a 续着自己的会话接着干
    expect(runs[3]).toMatchObject({ resumed: true, mode: 'read' });
    expect(runs[3]!.prompt).toContain('回复 来自 b（claude#d3）] 返回整数分');
    // b 被叫来答话，不改它自己那一步的结论
    expect(at('b')).toMatchObject({ state: 'succeeded', dispatchId: 2, summary: 'b 自己的结论', talks: [{ dispatchId: 3, status: 'succeeded' }] });
    expect(at('a')).toMatchObject({ state: 'succeeded', dispatchId: 4, summary: 'a 的最终结论' });
    expect(runs[4]!.prompt).toContain('a 的最终结论');
    expect(runs[4]!.prompt).not.toContain('卡住了');
    // 中间一问一答不打扰主窗口：只有三个步骤各自做完的通知
    expect(unread()).toEqual(['completed', 'completed', 'completed']);
  });

  it('对方还没开跑：提问写进它的交接包，一趟就答完', async () => {
    plan([step('a'), step('b')]);
    run('a', 'b');
    expect(await drain({ a: [ask('b')], b: [{ status: 'done', summary: '返回整数分' }] })).toEqual(['a', 'b', 'a']);
    expect(runs[1]!.prompt).toContain('接口返回什么？');
    expect(runs[2]!.prompt).toContain('返回整数分');
  });

  it('同时问两个人：两边都答完，只叫醒一次', async () => {
    plan([step('a'), step('b'), step('c')]);
    run('b', 'c');
    await drain();
    runs = [];
    run('a');
    const order = await drain({
      a: [{ status: 'question', messages: [{ to: 'b', body: '问b' }, { to: 'c', body: '问c' }] }, { status: 'done', summary: '齐了' }],
      b: [{ status: 'done', summary: 'b答' }],
      c: [{ status: 'done', summary: 'c答' }],
    });
    expect(order).toEqual(['a', 'b', 'c', 'a']);
    expect(runs[3]!.prompt).toContain('b答');
    expect(runs[3]!.prompt).toContain('c答');
  });

  it('答话的人也得先问别人：一环扣一环，最后都接得上', async () => {
    plan([step('a'), step('b'), step('c')]);
    run('b', 'c');
    await drain();
    runs = [];
    run('a');
    const order = await drain({
      a: [ask('b', '总价怎么算？'), { status: 'done', summary: '搞定' }],
      b: [ask('c', '税率多少？'), { status: 'done', summary: '含税 13%' }],
      c: [{ status: 'done', summary: '13%' }],
    });
    expect(order).toEqual(['a', 'b', 'c', 'b', 'a']);
    // b 第二次被叫醒时，a 的问题还没答，要再给它看一遍
    expect(runs[3]!.prompt).toContain('总价怎么算？');
    expect(runs[3]!.prompt).toContain('13%');
    expect(states()).toEqual({ a: 'succeeded', b: 'succeeded', c: 'succeeded' });
  });

  it('写错收件人，话不会丢：退给主窗口', async () => {
    plan([step('a')]);
    run('a');
    await drain({ a: [ask('boss', '到底要哪个？')] });
    expect(at('a')).toMatchObject({ state: 'question', questions: ['（想问 boss，但没有这个同事）到底要哪个？'] });
    expect(unread().sort()).toEqual(['completed', 'question']);
  });

  it('已经说 done 的，留言只当补充说明，不把对方叫起来重做', async () => {
    plan([step('a'), step('b')]);
    run('b');
    await drain();
    run('a');
    expect(await drain({ a: [{ status: 'done', summary: '好了', messages: [{ to: 'b', body: '字段改名了' }] }] })).toEqual(['b', 'a']);
    expect(at('b').unread_mail).toMatchObject([{ kind: 'milestone', body: '字段改名了' }]);
    expect(states()).toEqual({ a: 'succeeded', b: 'succeeded' });
  });

  it('答话失败：通知主窗口，不反复重试', async () => {
    plan([step('a'), step('b')]);
    run('b');
    await drain();
    unread();
    run('a');
    const order = await drain({ a: [ask('b')], b: [{ outcome: 'failed', finalText: '' }] });
    expect(order).toEqual(['b', 'a', 'b']);
    expect(passBaton(store, home, at('b').taskId, start)).toEqual([]);
    expect(unread()).toEqual(['failed']);
    expect(at('a').state).toBe('asking');
    expect(at('b').state).toBe('succeeded');
  });

  it('互相抬杠也停得下来：每份计划有上限', async () => {
    applyConfigPatch(home, { dispatch: { maxPerPlan: 7 } });
    plan([step('a'), step('b')]);
    run('a', 'b');
    const forever = Array.from({ length: 30 }, () => ask('b'));
    const order = await drain({ a: forever });
    expect(order).toHaveLength(7);
    expect(store.pullNotifications().filter((n) => n.message.includes('到了上限'))).toHaveLength(1);
  });

  it('会话续不上就换新会话：上游结果和还没答的提问都重新给一遍', async () => {
    plan([step('a'), step('b', { after: ['a'] }), step('c', { after: ['a'] })]);
    run('a');
    await drain({ a: [{ status: 'done', summary: '上游说用整数分' }], c: [ask('b')], b: [{ status: 'done', summary: 'b 好了' }, { outcome: 'failed', finalText: '', resumed: false }] });
    const last = runs.filter((r) => r.step === 'b').at(-1)!;
    expect(last.resumed).toBe(false);
    expect(last.prompt).toContain('上游说用整数分');
    expect(last.prompt).toContain('接口返回什么？');
    expect(last.prompt).toContain('fresh（新会话）');
  });

  it('等回复的是写入步骤：不自动改代码，告诉主窗口来续派', async () => {
    plan([step('a', { mode: 'write' }), step('b')]);
    run('b');
    await drain();
    unread();
    // 写入步骤没改动就先来问：造一条成功的写派遣和它的会话
    const a = at('a').taskId;
    const d = store.createDispatch({ taskId: a, vendor: 'codex', mode: 'write', idemKey: 'workflow:p:a' }).dispatch;
    store.audit('workflow_report', { taskId: a, dispatchId: d.dispatchId, detail: { status: 'question' } });
    store.postEntry({ taskId: a, dispatchId: d.dispatchId, kind: 'question', body: '字段叫什么？', author: 'codex', to: resolveWorker(store, a, 'b') });
    store.reportDispatch(a, d.dispatchId, { outcome: 'succeeded', summary: '卡住了', quiet: true });
    store.confirmDelivery({ taskId: a, vendor: 'codex', workdir: home, nativeSessionId: 's-a', uptoSeq: store.lastSeq(a) });
    expect(at('a').state).toBe('asking');
    passBaton(store, home, a, start);
    expect(await drain({ b: [{ status: 'done', summary: '叫 price_cents' }] })).toEqual(['b', 'b']);
    expect(store.pullNotifications().map((n) => [n.kind, n.message])).toEqual([['question', expect.stringContaining('mode=write 续派')]]);
    expect(at('a').state).toBe('review');
    expect(at('a').unread_mail).toMatchObject([{ body: '叫 price_cents' }]);
  });
});

describe('主窗口点名', () => {
  it('回答 worker 的追问：它被叫醒接着干，做完后追问自动了结，后面的步骤接上', async () => {
    plan([step('a'), step('b', { after: ['a'] })]);
    run('a');
    await drain({ a: [{ status: 'question', questions: ['要不要支持深色？'] }] });
    expect(states()).toEqual({ a: 'question', b: 'waiting' });
    const to = resolveWorker(store, at('b').taskId, 'a');
    store.postEntry({ taskId: at('b').taskId, kind: 'milestone', body: '要，跟随系统', author: 'claude', to });
    expect(ringWorker(store, home, to, start)).toMatchObject({ outcome: 'woken' });
    const order = await drain({ a: [{ status: 'done', summary: '支持深色' }] });
    expect(order).toEqual(['a', 'a', 'b']);
    expect(runs[1]!.prompt).toContain('回复 来自 主窗口 claude] 要，跟随系统');
    expect(runs[2]!.prompt).toContain('支持深色');
  });

  it('问做完的 worker 一句话：它只答话，结论不变，答案通知主窗口', async () => {
    plan([step('a')], { max_dispatches: 1 });
    run('a');
    await drain({ a: [{ status: 'done', summary: '原结论' }] });
    unread();
    const to = resolveWorker(store, at('a').taskId, 'a');
    store.postEntry({ taskId: at('a').taskId, kind: 'question', body: '为什么不用缓存？', author: 'claude', to });
    // 主窗口亲自点名的不受上限约束
    expect(ringWorker(store, home, to, start).outcome).toBe('woken');
    await drain({ a: [{ status: 'done', summary: '因为价格要实时' }] });
    expect(at('a')).toMatchObject({ state: 'succeeded', summary: '原结论' });
    expect(store.pullNotifications().map((n) => n.message)).toEqual([expect.stringContaining('因为价格要实时')]);
  });

  it('还没开工的先记着，开工时随交接包送到', async () => {
    plan([step('a'), step('b', { after: ['a'] })]);
    const to = resolveWorker(store, at('a').taskId, 'b');
    store.postEntry({ taskId: at('a').taskId, kind: 'milestone', body: '记得看窄屏', author: 'claude', to });
    expect(ringWorker(store, home, to, start).outcome).toBe('not_started');
    run('a');
    await drain();
    expect(runs[1]).toMatchObject({ step: 'b', resumed: false });
    expect(runs[1]!.prompt).toContain('记得看窄屏');
    expect(at('b').unread_mail).toBeUndefined();
  });

  it('名字写错当场报错，并说清楚能写谁', () => {
    plan([step('a'), step('b')]);
    expect(() => resolveWorker(store, at('a').taskId, 'z')).toThrow(/没有收件人 z，可以写 a \/ b \/ /);
  });
});

it('迟到的回报碰不到别人的提问', async () => {
  plan([step('a'), step('b')]);
  run('b');
  await drain();
  const b = at('b').taskId;
  const to = resolveWorker(store, b, 'b');
  const q = store.postEntry({ taskId: b, kind: 'question', body: '在吗？', author: 'claude', to });
  const old = store.createDispatch({ taskId: b, vendor: 'codex', mode: 'read' }).dispatch;
  store.createDispatch({ taskId: b, vendor: 'codex', mode: 'read', replace: true });
  expect(() => store.reportDispatch(b, old.dispatchId, { outcome: 'succeeded', resolves: [q.entryId] })).toThrow(/当前派遣/);
  expect(store.getEntry(q.entryId).status).toBe('open');
});

it('不在计划里的任务，留言只给收件人看：同一块布告板上的另一家续会话时看不到', async () => {
  const { taskId } = store.createTask({ title: 't', goal: 'g', repoPath: home });
  for (const vendor of ['codex', 'claude'] as const) {
    store.confirmDelivery({ taskId, vendor, profile: 'default', workdir: home, nativeSessionId: `s-${vendor}`, uptoSeq: store.lastSeq(taskId) });
  }
  store.postEntry({ taskId, kind: 'milestone', body: '只给 claude 的话', author: 'main', to: resolveWorker(store, taskId, 'claude') });
  store.postEntry({ taskId, kind: 'milestone', body: '大家都看', author: 'main' });
  const packet = (vendor: 'codex' | 'claude') => buildHandoff(store, { taskId, dispatchId: 1, vendor, workdir: home }).text;
  expect(packet('claude')).toContain('只给 claude 的话');
  expect(packet('codex')).not.toContain('只给 claude 的话');
  expect(packet('codex')).toContain('大家都看');
});
