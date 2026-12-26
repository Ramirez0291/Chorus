// 通知归谁：谁派的谁收。两个主窗口各开一个 MCP，共用一份数据库。
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AGENT_SHELL, atTerminal, insideWorker, workerEnv } from '../../src/core/proc.js';
import { ChorusStore } from '../../src/core/store.js';
import type { Notification, Vendor } from '../../src/core/types.js';
import { createChorusMcpServer, type McpOptions } from '../../src/mcp/server.js';

const bell = vi.hoisted(() => ({ state: 'absent' }));
vi.mock('../../src/hook.js', async (load) => ({ ...(await load<object>()), claudeHookState: () => bell.state }));

let home: string;
let store: ChorusStore;
let open: { close: () => Promise<void> }[];

async function window(agentName: string, sessionId: string | null, extra: Partial<McpOptions> = {}) {
  const mcp = createChorusMcpServer({ store, home, agentName, window: { sessionId, hostPid: process.pid, project: '/work/shop' }, ...extra });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0' });
  await Promise.all([mcp.server.connect(a), client.connect(b)]);
  const w = {
    client,
    leave: mcp.leave,
    // 用过记忆的 MCP 自己开着索引库。Windows 不让删还开着文件的目录，得先关上
    async close() {
      await client.close();
      mcp.closeMemoryStore();
    },
    async call<T = Record<string, unknown>>(name: string, args: Record<string, unknown> = {}): Promise<{ data: T; error: boolean; hint: string }> {
      const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
      const text = res.content[0]!.text;
      const body = text.replace(/^<chorus-data[^>]*>\n/, '').replace(/\n<\/chorus-data>$/, '');
      return { data: (res.isError ? body : JSON.parse(body)) as T, error: res.isError === true, hint: res.content[1]?.text ?? '' };
    },
    async notes(taskId?: string): Promise<string[]> {
      return (await w.call<Notification[]>('chorus_notifications', taskId ? { task_id: taskId } : {})).data.map((n) => n.taskId);
    },
    async task(title = 't'): Promise<string> {
      return (await w.call<{ taskId: string }>('chorus_task_create', { title, goal: 'g' })).data.taskId;
    },
  };
  open.push(w);
  return w;
}

function finish(taskId: string, vendor: Vendor = 'codex'): void {
  const { dispatch } = store.createDispatch({ taskId, vendor, mode: 'read' });
  store.markRunning(taskId, dispatch.dispatchId, { pid: 1 });
  store.reportDispatch(taskId, dispatch.dispatchId, { outcome: 'succeeded', summary: '做完了' });
}

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), 'chorus-windows-'));
  store = ChorusStore.open({ home });
  open = [];
  bell.state = 'absent';
});
afterEach(async () => {
  for (const w of open) await w.close();
  store.close();
  rmSync(home, { recursive: true, force: true });
});

describe('通知分窗口', () => {
  it('同一家客户端开两个窗口，各收各的；别人的只告诉它有几条', async () => {
    const a = await window('claude', 'A');
    const b = await window('claude', 'B');
    const ta = await a.task();
    const tb = await b.task();
    finish(ta);
    finish(tb);

    const got = await a.call<Notification[]>('chorus_notifications');
    expect(got.data.map((n) => n.taskId)).toEqual([ta]);
    expect(got.hint).toContain(tb);
    expect(got.hint).toContain('1 条');
    expect(await a.notes()).toEqual([]);
    expect(await b.notes()).toEqual([tb]);
    expect((await b.call('chorus_notifications')).hint).toBe('');
  });

  it('点名看别人任务的通知：给看，但不算已读', async () => {
    const a = await window('claude', 'A');
    const b = await window('codex', null);
    const tb = await b.task();
    finish(tb);
    expect(await a.notes(tb)).toEqual([tb]);
    expect(await a.notes(tb)).toEqual([tb]);
    expect(await b.notes()).toEqual([tb]);
    expect(await a.notes(tb)).toEqual([]);
  });

  it('窗口关了，同一个项目的新窗口接手；别的项目的不替它收', async () => {
    const a = await window('claude', 'A');
    const task = await a.task();
    finish(task);
    a.leave();
    const other = await window('claude', 'X', { window: { sessionId: 'X', hostPid: process.pid, project: '/work/blog' } });
    expect(await other.notes()).toEqual([]);
    const next = await window('claude', 'B');
    expect(await next.notes()).toEqual([task]);
  });

  it('同一个会话重新连上来，马上还是原来的窗口，别人插不进来', async () => {
    const a = await window('claude', 'A');
    const task = await a.task();
    a.leave();
    const again = await window('claude', 'A');
    finish(task);
    const b = await window('claude', 'B');
    expect(await b.notes()).toEqual([]);
    expect(await again.notes()).toEqual([task]);
  });

  it('认领之后归新窗口；协作计划整份一起转', async () => {
    const a = await window('claude', 'A');
    const b = await window('codex', null);
    const { data } = await a.call<{ steps: { taskId: string }[] }>('chorus_workflow_plan', {
      workflow_id: 'p', title: 't', goal: 'g', steps: [
        { id: 'x', role: 'r', vendor: 'codex', goal: 'g' },
        { id: 'y', role: 'r', vendor: 'codex', goal: 'g', after: ['x'] },
      ],
    });
    const [x, y] = data.steps.map((s) => s.taskId);
    await b.call('chorus_task_claim', { task_id: y });
    finish(x!);
    expect(await a.notes()).toEqual([]);
    expect(await b.notes()).toEqual([x]);
    expect((await a.call('chorus_workflow_status', { workflow_id: 'p' })).data).toMatchObject({ coordinator: 'codex' });
  });

  it('没人认领的任务，谁来取都行', async () => {
    const task = store.createTask({ title: 't', goal: 'g' }).taskId;
    finish(task);
    const a = await window('claude', 'A');
    expect(await a.notes()).toEqual([task]);
  });

  it('只用记忆、不派活的会话不登记窗口', async () => {
    const a = await window('claude', 'A');
    await a.client.callTool({ name: 'memory_search', arguments: { query: '价格' } });
    await a.call('chorus_task_list');
    expect(store.db.prepare('SELECT count(*) AS n FROM windows').get()).toEqual({ n: 0 });
    await a.task();
    expect(store.db.prepare('SELECT count(*) AS n FROM windows').get()).toEqual({ n: 1 });
  });
});

describe('worker 拉起的 MCP', () => {
  it('通知只给看不取走，也不能认领、不能直接点名同事', async () => {
    const task = store.createTask({ title: 't', goal: 'g', coordinator: 'codex' }).taskId;
    finish(task);
    const w = await window('codex', null, { worker: true });
    expect(await w.notes()).toEqual([task]);
    expect(await w.notes()).toEqual([task]);
    expect((await w.call('chorus_task_claim', { task_id: task })).error).toBe(true);
    const said = await w.call<string>('chorus_board_post', { task_id: task, kind: 'question', body: '?', to: 'claude' });
    expect(said.error).toBe(true);
    expect(said.data).toContain('messages');
    expect(store.db.prepare('SELECT count(*) AS n FROM windows').get()).toEqual({ n: 0 });
    expect(await (await window('codex', null)).notes()).toEqual([task]);
  });

  it('Codex 只把 PATH 这类变量传给 MCP，记号照样认得出来；普通终端认不错', () => {
    const env = workerEnv({ Path: '/a', PATH: '/usr/bin', HOME: '/h' });
    expect(insideWorker(env)).toBe(true);
    expect(insideWorker({ PATH: env.PATH })).toBe(true);
    expect(env.Path).toMatch(/^\/a.*chorus-worker$/);
    expect(insideWorker({ PATH: '/usr/bin' })).toBe(false);
    expect(insideWorker({})).toBe(false);
  });

  it('要本人亲手做的事：Agent 的 shell 就算带着伪终端也不认，名单和桌面应用里那份一致', () => {
    const streams = [process.stdin, process.stdout];
    const before = streams.map((s) => s.isTTY);
    const tty = (on: boolean[]) => streams.forEach((s, i) => Object.defineProperty(s, 'isTTY', { value: on[i], configurable: true, writable: true }));
    try {
      tty([true, true]);
      expect(atTerminal({ PATH: '/usr/bin' })).toBe(true);
      for (const name of AGENT_SHELL) expect(atTerminal({ [name]: '1' }), name).toBe(false);
      expect(atTerminal(workerEnv({ PATH: '/usr/bin' }))).toBe(false);
      tty([false, true]);
      expect(atTerminal({})).toBe(false);
    } finally {
      tty(before);
    }
    const desktop = readFileSync(new URL('../../desktop/Chorus.Desktop/Services/Terminal.cs', import.meta.url), 'utf8');
    expect(/AgentShell =\s*\[([^\]]*)\]/.exec(desktop)![1]!.match(/[A-Z_]+/g)).toEqual(AGENT_SHELL);
  });
});

describe('派出去之后', () => {
  const STEPS = [{ id: 'api', role: 'r', vendor: 'codex', goal: 'g' }];
  // 步骤已经派过，再启动只会返回原来那次，不会真起进程
  async function started(w: Awaited<ReturnType<typeof window>>): Promise<string> {
    const { data } = await w.call<{ steps: { taskId: string }[] }>('chorus_workflow_plan', { workflow_id: 'p', title: 't', goal: 'g', steps: STEPS });
    const { taskId } = data.steps[0]!;
    const { dispatch } = store.createDispatch({ taskId, vendor: 'codex', mode: 'read' });
    store.markRunning(taskId, dispatch.dispatchId, { pid: 2 ** 22 + 12345 });
    return taskId;
  }

  it('告诉没有门铃的窗口怎么等；装了门铃的、没有 shell 的不说', async () => {
    const run = async (w: Awaited<ReturnType<typeof window>>) => (await w.call('chorus_workflow_run', { workflow_id: 'p', steps: ['api'] })).hint;
    const claude = await window('claude', 'A');
    await started(claude);
    const hint = await run(claude);
    expect(hint).toMatch(/ wait p --home /);
    expect(hint).toContain('你会被叫醒');
    bell.state = 'installed';
    expect(await run(claude)).toBe('');
    // 门铃是 Claude Code 的，别家窗口照样要自己等
    const codex = await run(await window('codex', null));
    expect(codex).toMatch(/ wait p --home /);
    expect(codex).not.toContain('你会被叫醒');
    expect(await run(await window('claude-desktop', null))).toBe('');
  });

  it('runner 崩了没留通知：主窗口来看进展时发现；worker 来看不下结论', async () => {
    const a = await window('claude', 'A');
    const taskId = await started(a);
    const state = async (w: Awaited<ReturnType<typeof window>>) => (await w.call<{ steps: { state: string }[] }>('chorus_workflow_status', { workflow_id: 'p' })).data.steps[0]!.state;
    expect(await state(await window('codex', null, { worker: true }))).toBe('running');
    expect(await state(a)).toBe('unknown');
    expect((await a.call('chorus_dispatch_status', { task_id: taskId })).data).toMatchObject([{ status: 'unknown' }]);
  });
});

describe('主窗口点名留言', () => {
  it('写给还没开工的步骤：留着，开工时随交接包带上；写错名字会告诉它能写谁', async () => {
    const a = await window('claude', 'A');
    const { data } = await a.call<{ steps: { taskId: string }[] }>('chorus_workflow_plan', {
      workflow_id: 'p', title: 't', goal: 'g', steps: [{ id: 'api', role: 'r', vendor: 'codex', goal: 'g' }, { id: 'ui', role: 'r', vendor: 'claude', goal: 'g' }],
    });
    const taskId = data.steps[0]!.taskId;
    const post = await a.call('chorus_board_post', { task_id: taskId, kind: 'milestone', body: '价格用整数分', to: 'ui' });
    expect(post.data).toMatchObject({ to: 'ui', taskId: data.steps[1]!.taskId, author: 'claude' });
    expect(post.data).not.toHaveProperty('wokenDispatchId');
    expect(post.data.delivery).toContain('还没开工');
    const wrong = await a.call<string>('chorus_board_post', { task_id: taskId, kind: 'milestone', body: 'x', to: '前端' });
    expect(wrong.error).toBe(true);
    expect(wrong.data).toContain('api / ui');
  });
});
