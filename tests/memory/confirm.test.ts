import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ChorusStore } from '../../src/core/store.js';
import { createChorusMcpServer } from '../../src/mcp/server.js';
import { importMemoryLibrary } from '../../src/memory/migrate.js';
import { serializeMemoryFile } from '../../src/memory/parser.js';
import { computeTrustScore } from '../../src/memory/schema.js';
import { MemoryStore, type WriteMemoryInput } from '../../src/memory/store.js';

let dir: string;
let mem: MemoryStore;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chorus-confirm-'));
  mem = new MemoryStore({ chorusHome: dir, autoSyncCli: false });
});

afterEach(() => {
  mem.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const say = (over: Partial<WriteMemoryInput> = {}) =>
  mem.remember({ summary: '结账页金额按整数分计算', content: '避免浮点误差，内部按分存。', type: 'decision', project: 'shop', evidence_excerpt: '用户说按分算', ...over });

describe('同样的话再记一遍', () => {
  it('写 3 次还是 1 条，确认 3 次，可信度跟着涨', () => {
    const first = say();
    expect(first.outcome).toBe('created');
    expect([say().outcome, say().outcome]).toEqual(['confirmed', 'confirmed']);

    const all = mem.listMemories();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ id: first.record.id, confirmations: 3, evidence_level: 'agent_inferred' });
    expect(computeTrustScore(all[0]!) - computeTrustScore(first.record)).toBe(16);
    expect(mem.searchMemories({ query: '整数分' })[0]).toMatchObject({ confirmations: 3 });
  });

  it('全半角、大小写、空白、句尾标点不同算同一句；没带正文、没写项目也算', () => {
    const { record } = say({ summary: 'API 价格 用整数分', content: '内部按分存' });
    for (const same of [
      { summary: 'api  价格 用整数分。', content: '内部按分存。' },
      { summary: 'ＡＰＩ 价格 用整数分', content: '内部按分存' },
      { summary: 'API 价格 用整数分', content: 'API 价格 用整数分' },
      { summary: 'API 价格 用整数分', content: '内部按分存', project: '' },
      { summary: 'API 价格 用整数分', content: '内部按分存', project: '/home/me/Shop' },
    ]) expect(say(same).record.id, JSON.stringify(same)).toBe(record.id);
    expect(mem.getMemory(record.id)!.confirmations).toBe(6);
  });

  it('正文不一样、别的项目、另一个分区，都另记一条', () => {
    say();
    expect(say({ content: '展示时再除以 100。' }).outcome).toBe('created');
    expect(say({ project: 'blog' }).outcome).toBe('created');
    expect(say({ zone: 'private' }).outcome).toBe('created');
    expect(mem.listMemories().map((m) => m.confirmations)).toEqual([1, 1, 1, 1]);
  });

  it('同一个会话说几遍只算一次，换个会话再说才加；每次的原话都留着', () => {
    const { record } = say({ session: 'claude:s1' });
    expect(say({ session: 'claude:s1' })).toMatchObject({ outcome: 'unchanged', note: expect.stringContaining('这个会话里') });
    expect(say({ session: 'codex:s2', evidence_excerpt: '第二次又提到按分算', tags: ['金额'] }).outcome).toBe('confirmed');
    expect(say({ session: 'codex:s2' }).outcome).toBe('unchanged');

    expect(mem.getMemory(record.id)).toMatchObject({
      confirmations: 2,
      session_pointer: 'claude:s1',
      confirmed_sessions: ['codex:s2'],
      evidence_excerpt: '用户说按分算\n\n第二次又提到按分算',
      tags: ['金额'],
    });
  });

  it('来源只升不降：推断的被用户亲口说了就升级，外部来源不给别人加分', () => {
    const { record } = say({ session: 'a' });
    expect(say({ session: 'a', evidence_level: 'user_said', evidence_excerpt: '用户原话' })).toMatchObject({
      outcome: 'confirmed',
      record: { evidence_level: 'user_said', confirmations: 1 },
    });
    expect(say({ session: 'b' }).record).toMatchObject({ evidence_level: 'user_said', confirmations: 2 });
    expect(say({ session: 'c', evidence_level: 'external' }).outcome).toBe('unchanged');
    expect(mem.getMemory(record.id)).toMatchObject({ evidence_level: 'user_said', confirmations: 2 });
  });

  it('本人确认过的条目 Agent 写不动；本人自己再写一遍，有争议的也恢复', () => {
    const { record } = say();
    mem.confirmMemory(record.id);
    const before = fs.readFileSync(record.file_path!, 'utf8');
    expect(say({ session: 'x', evidence_level: 'user_said' })).toMatchObject({ outcome: 'unchanged', note: expect.stringContaining('只有本人能改') });
    expect(fs.readFileSync(record.file_path!, 'utf8')).toBe(before);

    const other = say({ summary: '库存放回调里扣', content: '只预占' }).record;
    mem.markDisputed(other.id, '不确定');
    expect(say({ summary: '库存放回调里扣', content: '只预占' }).record.status).toBe('disputed');
    expect(say({ summary: '库存放回调里扣', content: '只预占', evidence_level: 'user_confirmed' }).record)
      .toMatchObject({ id: other.id, status: 'active', evidence_level: 'user_confirmed', confirmations: 3 });
  });

  it('标过失效的不会被悄悄救活：另记一条，并提醒以前为什么作废', () => {
    const { record } = say();
    mem.deprecateMemory({ id: record.id, reason: '改用 decimal 了' });
    const again = say();
    expect(again).toMatchObject({ outcome: 'created', note: expect.stringContaining('改用 decimal 了') });
    expect(again.record.id).not.toBe(record.id);
    expect(mem.getMemory(record.id)!.status).toBe('superseded');
  });

  it('导入旧库原样搬，不和已有的合并', () => {
    const { record } = say();
    const old = path.join(dir, 'old', 'memories', 'work', '2026-01');
    fs.mkdirSync(old, { recursive: true });
    fs.writeFileSync(path.join(old, 'mem_20260101_000000_aaaaaa.md'), serializeMemoryFile({ ...record, id: 'mem_20260101_000000_aaaaaa', confirmations: 5 }));
    expect(importMemoryLibrary({ sourceDir: path.join(dir, 'old'), sourceKind: 'mem0sys', chorusHome: dir }).importedCount).toBe(1);
    expect(mem.listMemories().map((m) => m.confirmations).sort()).toEqual([1, 5]);
  });
});

it('memory_write 会说清楚这次是新记的还是加了确认；两个窗口各说一遍算两次', async () => {
  const store = ChorusStore.open({ home: dir });
  const open = async (agentName: string, sessionId: string | null) => {
    const { server } = createChorusMcpServer({ home: dir, store, memoryStore: mem, agentName, window: { sessionId } });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '0' });
    await Promise.all([server.connect(a), client.connect(b)]);
    return async () => {
      const args = { summary: '价格按整数分算', content: '内部按分存', type: 'decision', project: 'shop', evidence_excerpt: '用户说的' };
      const res = (await client.callTool({ name: 'memory_write', arguments: args })) as { content: Array<{ text: string }> };
      const [json, ...rest] = res.content[0]!.text.split('\n\n');
      return { ...(JSON.parse(json!) as { status: string; id: string; confirmations?: number }), rest: rest.join('\n') };
    };
  };
  try {
    const claude = await open('claude', 'abc');
    const codex = await open('codex', null);
    const first = await claude();
    expect(first).toMatchObject({ status: 'saved', rest: '' });
    expect(await claude()).toMatchObject({ status: 'unchanged', id: first.id, confirmations: 1 });
    expect(await codex()).toMatchObject({ status: 'confirmed', id: first.id, confirmations: 2 });
    expect(await codex()).toMatchObject({ status: 'unchanged', id: first.id, confirmations: 2 });
    const rec = mem.getMemory(first.id)!;
    expect(rec.session_pointer).toBe('claude:abc');
    expect(rec.confirmed_sessions).toEqual([expect.stringMatching(/^codex:[0-9a-f-]{36}$/)]);
  } finally {
    store.close();
  }
});
