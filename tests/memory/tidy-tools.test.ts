import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { main as cli } from '../../src/cli/index.js';
import { walk } from '../../src/cli/tidy-cli.js';
import { runDoctor } from '../../src/core/doctor.js';
import { ChorusStore } from '../../src/core/store.js';
import { createChorusMcpServer } from '../../src/mcp/server.js';
import { MemoryStore, type WriteMemoryInput } from '../../src/memory/store.js';
import { runBridge } from '../../src/panel/bridge.js';
import type { MemoryTidyView } from '../../src/panel/types.js';

let home: string;
let mem: MemoryStore;
const closing: (() => unknown)[] = [];

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'chorus-tidy-tools-'));
  mem = new MemoryStore({ chorusHome: home, autoSyncCli: false });
});

afterEach(async () => {
  for (const close of closing.splice(0).reverse()) await close();
  mem.close();
  vi.restoreAllMocks();
  fs.rmSync(home, { recursive: true, force: true });
});

const DAY = 86_400_000;
const put = (summary: string, daysAgo: number, over: Partial<WriteMemoryInput> = {}) =>
  mem.writeMemory({ summary, content: summary, type: 'fact', project: 'shop', evidence_excerpt: '原话', evidence_level: 'user_said', asIs: true, now: new Date(Date.now() - daysAgo * DAY), ...over });
const statusOf = (id: string) => mem.getMemory(id)!.status;
const vercel = () => [put('网站部署用 Vercel', 5), put('改用 Cloudflare，不再用 Vercel', 1)] as const;

async function agent(over: { worker?: boolean } = {}) {
  const store = ChorusStore.open({ home });
  const { server } = createChorusMcpServer({ home, store, memoryStore: mem, agentName: 'codex', ...over });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0' });
  await Promise.all([server.connect(a), client.connect(b)]);
  closing.push(() => store.close(), () => server.close(), () => client.close());
  return async (name: string, args: Record<string, unknown> = {}) =>
    ((await client.callTool({ name, arguments: args })) as { content: { text: string }[] }).content.map((c) => c.text).join('\n\n');
}

const fact = (summary: string, over: Record<string, unknown> = {}) => ({ summary, content: summary, type: 'fact', project: 'shop', evidence_excerpt: '原话', evidence_level: 'user_said', ...over });

describe('Agent 写记忆', () => {
  it('新的换掉了旧的：告诉它该把哪条标失效；说法相反又分不清的，让它先问用户', async () => {
    const call = await agent();
    const old = put('网站部署用 Vercel', 5);
    const sure = put('数据库用 MySQL', 5, { evidence_level: 'user_confirmed' });

    const swapped = await call('memory_write', fact('改用 Cloudflare，不再用 Vercel'));
    const id = (JSON.parse(swapped.split('\n\n')[0]!) as { id: string }).id;
    expect(swapped).toContain('下面的旧条目看起来被这条换掉了');
    expect(swapped).toContain(`superseded_by 填 ${id}`);
    expect(swapped.split(old.id)).toHaveLength(2);
    // 旧条目是别人写下的文字，只能当资料
    expect(swapped).toMatch(new RegExp(`<chorus-memory[^>]*>[\\s\\S]*${old.id}[\\s\\S]*</chorus-memory>`));

    const doubted = await call('memory_write', fact('不再用 MySQL，数据库换成 Postgres', { evidence_level: 'agent_inferred' }));
    expect(doubted).toContain('分不清该听哪条');
    expect(doubted).toContain('先问用户');
    expect(doubted).toContain(sure.id);
    expect([old, sure].map((m) => statusOf(m.id))).toEqual(['active', 'active']);
  });
});

describe('Agent 搜记忆', () => {
  it('换个说法也搜得到：几种说法用 | 隔开，或者写的时候就把别的叫法放进标签', async () => {
    const call = await agent();
    const squeezed = put('窄屏价格被挤没', 3);
    put('博客文章用 Markdown 写', 3, { project: 'blog' });

    // 一个字都对不上，搜不到，但会提示换种说法
    const missed = await call('memory_search', { query: '手机端金额显示不全' });
    expect(missed).toContain('"count": 0');
    expect(missed).toContain('把几种说法用 | 隔开再搜一次');
    const found = await call('memory_search', { query: '手机端 金额 显示不全 | 窄屏 价格' });
    expect(found).toContain(squeezed.id);
    expect(found).toContain('"count": 1');
    expect(found).not.toContain('再搜一次');

    const tagged = put('结账按钮被输入法挡住', 2, { tags: ['手机端', '键盘遮挡'] });
    expect(await call('memory_search', { query: '手机端 键盘' })).toContain(tagged.id);
  });

  it('只对上一部分词的、已经被换掉的，都说清楚', async () => {
    const call = await agent();
    const [old, now] = vercel();
    const partly = await call('memory_search', { query: '部署 流程 审批' });
    expect(partly).toContain('这些只对上了一部分词');
    const hits = await call('memory_search', { query: 'Vercel' });
    const { hits: rows } = JSON.parse(hits.slice(hits.indexOf('{'), hits.lastIndexOf('}') + 1)) as { hits: { id: string; replaced_by?: { id: string } }[] };
    expect(rows.map((h) => [h.id, h.replaced_by?.id]).sort()).toEqual([[now.id, undefined], [old.id, now.id]].sort());
  });
});

describe('窗口当天第一次用记忆，顺手整理', () => {
  it('主窗口加载记忆时整理一遍，有拿不准的提一句；worker 不整理也不提', async () => {
    const [a, b] = [put('价格含税', 5), put('价格含税。', 3)];
    vercel();
    const worker = await agent({ worker: true });
    expect(await worker('memory_bootstrap')).not.toContain('顺口提一句');
    expect(mem.tidyState().day).toBeNull();

    const call = await agent();
    const first = await call('memory_bootstrap');
    expect([statusOf(a.id), statusOf(b.id)].sort()).toEqual(['active', 'superseded']);
    expect(first.split('价格含税')).toHaveLength(2);
    const [memory, news] = first.split('</chorus-memory>');
    expect(memory).not.toContain('顺口提一句');
    expect(news).toContain('1 对说法相反');
    expect(news).toContain('chorus memory tidy');
    expect(await call('memory_bootstrap')).not.toContain('顺口提一句');
  });

  it('命令行窗口不来加载：当天第一次搜或记的时候整理，之后不再重算', async () => {
    const [a, b] = [put('价格含税', 5), put('价格含税。', 3)];
    const call = await agent();
    const recount = vi.spyOn(mem, 'suggestions');
    expect(await call('memory_search', { query: '价格' })).toContain('"count": 1');
    expect([statusOf(a.id), statusOf(b.id)].sort()).toEqual(['active', 'superseded']);
    vercel();
    await call('memory_search', { query: '价格' });
    expect(recount).toHaveBeenCalledTimes(1);

    // 另一个窗口记一条：结果照旧，要提的话另起一段
    const text = await (await agent())('memory_write', fact('发货单每天下午三点打印'));
    expect(JSON.parse(text.split('\n\n')[0]!)).toMatchObject({ status: 'saved' });
    expect(text).toContain('## 顺口提一句\n记忆里有 1 对说法相反');
  });
});

describe('chorus memory tidy', () => {
  const run = async (...args: string[]) => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((text: string) => void lines.push(text));
    const code = await cli(['memory', 'tidy', ...args, '--home', home]);
    return { code, text: lines.join('\n') };
  };

  it('不在终端里运行（比如 Agent 的 shell）：合并一字不差的，其余只列出来', async () => {
    const [a, b] = [put('价格含税', 5), put('价格含税。', 3)];
    const [old, now] = vercel();
    const { code, text } = await run();
    expect(code).toBe(0);
    expect(text).toContain('合并了 1 条一字不差的');
    expect(text).toMatch(/1\/1 {2}说法相反：后写的说不再用 Vercel 了\n {2}1 {2}改用 Cloudflare/);
    expect(text).toContain('留哪条由本人定');
    expect([a, b, old, now].map((m) => statusOf(m.id))).toEqual(['active', 'superseded', 'active', 'active']);
  });

  it('--dry-run 只看不动；--json 给出同样的内容', async () => {
    const [a, b] = [put('价格含税', 5), put('价格含税。', 3)];
    vercel();
    const { text } = await run('--dry-run');
    expect(text).toContain('会合并 1 条一字不差的');
    expect(mem.tidyState().day).toBeNull();
    const data = JSON.parse((await run('--dry-run', '--json')).text) as { merged: { kept: { id: string }; gone: { id: string }[] }[]; suggestions: { kind: string }[] };
    expect(data.merged.map((g) => [g.kept.id, g.gone.map((m) => m.id)])).toEqual([[a.id, [b.id]]]);
    expect(data.suggestions.map((s) => s.kind)).toEqual(['conflict']);
    expect([a, b].map((m) => statusOf(m.id))).toEqual(['active', 'active']);
  });

  it('同一句话本人确认过两遍：不合并，照实说，也不拿去问模型', async () => {
    const [a, b] = [5, 3].map((days) => put('价格含税', days, { evidence_level: 'user_confirmed' }));
    const { text } = await run();
    expect(text).toMatch(/^没有能自动合并的重复条目。\n记忆里有 1 对可能重复。\n/);
    expect(text).toContain('可能重复：两条一字不差，都是本人确认过的');
    expect((await run('--ask', 'codex')).text).toContain('没有要问模型的');
    expect([a, b].map((m) => statusOf(m!.id))).toEqual(['active', 'active']);
  });

  it('参数不对就说清楚，不动记忆', async () => {
    await expect(run('--ask', 'gemini')).rejects.toThrow('--ask 只能是');
    await expect(run('--ask', 'codex', '--dry-run')).rejects.toThrow('不能和 --ask 一起用');
    // 没有可问的，不派任务
    expect((await run('--ask', 'codex')).text).toContain('没有要问模型的');
    const store = ChorusStore.open({ home });
    closing.push(() => store.close());
    expect(store.listTasks()).toEqual([]);
  });

  it('一对一对问本人：留一条、都留着、跳过、不看了', async () => {
    const [old, now] = vercel();
    const [x, y] = [put('窄屏价格列被挤没了，要给最小宽度', 5), put('窄屏下价格列要给最小宽度，不然会被挤没', 2)];
    const [p, q] = [put('登录页的按钮用蓝色', 5), put('登录页的标题用蓝色', 2)];
    const [r, s] = [put('发货单每天下午三点打印', 5), put('发货单每天下午三点前打印好', 2)];
    const open = mem.suggestions();
    expect(open).toHaveLength(4);
    const said: Record<string, string[]> = { [now.id]: ['好', '1'], [y.id]: ['b'], [q.id]: [''], [s.id]: ['q'] };
    let showing = '';
    const done = await walk(mem, open, async () => said[Object.keys(said).find((id) => showing.includes(id))!]!.shift()!, (text) => { showing = text; });
    // 说 q 之后就停，所以处理了几对要看排在它前面的有几对
    const order = open.map((o) => o.items.map((m) => m.id));
    const stop = order.findIndex((ids) => ids.includes(s.id));
    const settled = order.slice(0, stop).filter((ids) => !ids.includes(q.id)).length;
    expect(done).toBe(settled);
    expect(statusOf(old.id)).toBe('superseded');
    expect(mem.getMemory(old.id)).toMatchObject({ superseded_by: now.id, superseded_by_agent: 'human' });
    expect([x, y, p, q, r, s].map((m) => statusOf(m.id))).toEqual(Array(6).fill('active'));
    const left = mem.suggestions().flatMap((o) => o.items.map((m) => m.id));
    expect(left).toEqual(expect.arrayContaining([p.id, q.id, r.id, s.id]));
  });
});

describe('桌面桥', () => {
  async function bridge() {
    const [input, output] = [new PassThrough(), new PassThrough()];
    const waiting = new Map<number, (m: { result?: unknown; error?: { code: string; message: string; field?: string } }) => void>();
    let buf = '';
    output.setEncoding('utf8').on('data', (chunk: string) => {
      buf += chunk;
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
        const msg = JSON.parse(buf.slice(0, i)) as { id?: number };
        buf = buf.slice(i + 1);
        waiting.get(msg.id ?? -1)?.(msg as never);
      }
    });
    const done = runBridge({ home, input, output, pollMs: 20 });
    closing.push(() => { input.end(); return done; });
    let id = 0;
    return (method: string, params?: unknown) =>
      new Promise<{ result?: unknown; error?: { code: string; message: string; field?: string } }>((resolve) => {
        waiting.set(++id, resolve);
        input.write(`${JSON.stringify({ id, method, params })}\n`);
      });
  }

  it('打开桌面应用就整理一遍；一对一对列出来，点了才动', async () => {
    const [a, b] = [put('价格含税', 5), put('价格含税。', 3)];
    const [old, now] = vercel();
    put('登录页的按钮用蓝色', 5);
    put('登录页的标题用蓝色', 2);
    const call = await bridge();
    const view = (await call('memoryTidy')).result as MemoryTidyView;
    expect(view).toMatchObject({ merged: 1, trouble: null, finishedAt: expect.any(String) });
    expect(view.pairs.map((p) => [p.kind, p.items.length])).toEqual([['conflict', 2], ['alike', 2]]);
    expect(view.pairs[0]!.items[0]).toEqual({
      id: now.id, summary: now.summary, content: now.content, project: 'shop', zone: 'work', evidenceLevel: 'user_said', confirmations: 1, createdAt: now.created_at,
    });
    expect([statusOf(a.id), statusOf(b.id), statusOf(old.id)]).toEqual(['active', 'superseded', 'active']);

    expect((await call('memorySettle', { ids: [old.id] })).error).toMatchObject({ code: 'invalid_input', field: 'ids' });
    const after = (await call('memorySettle', { ids: view.pairs[0]!.items.map((m) => m.id), keep: now.id })).result as MemoryTidyView;
    expect(after.pairs.map((p) => p.kind)).toEqual(['alike']);
    expect(mem.getMemory(old.id)).toMatchObject({ status: 'superseded', superseded_by: now.id, superseded_by_agent: 'desktop' });
    const rest = (await call('memorySettle', { ids: after.pairs[0]!.items.map((m) => m.id) })).result as MemoryTidyView;
    expect(rest.pairs).toEqual([]);
  });
});

describe('chorus doctor', () => {
  const check = async () => (await runDoctor({ home, skipAdapterProbe: true, syncTargets: {} })).checks.find((c) => c.id === 'memory-tidy')!;

  it('没整理成、没问成、有说法相反的，都要人看；只是可能重复的不算问题', async () => {
    expect(await check()).toMatchObject({ status: 'ok', detail: expect.stringContaining('还没整理过') });
    put('登录页的按钮用蓝色', 5);
    put('登录页的标题用蓝色', 2);
    mem.tidy();
    expect(await check()).toMatchObject({ status: 'ok', detail: expect.stringContaining('1 对可能重复，等你拿主意'), fixHint: expect.stringContaining('chorus memory tidy') });
    mem.changeTidy((s) => ({ ...s, asked: { day: '2026-12-25', taskId: 't', error: 'not logged in' } }));
    expect(await check()).toMatchObject({ status: 'warn', detail: expect.stringContaining('没问成：not logged in') });
    mem.changeTidy((s) => ({ ...s, asked: null, failed: { day: '2026-12-25', times: 3, reason: 'EACCES' } }));
    expect(await check()).toMatchObject({ status: 'warn', detail: expect.stringContaining('没整理成，试了 3 次：EACCES') });
    mem.tidy();
    vercel();
    expect(await check()).toMatchObject({ status: 'warn', detail: expect.stringContaining('1 对说法相反') });
  });
});
