// 本人确认过的条目只有本人能改：MCP 之外，Agent 还能在自己的 shell 里敲 chorus memory
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { main } from '../../src/cli/index.js';
import type { MemoryRecord } from '../../src/memory/schema.js';
import { MemoryStore } from '../../src/memory/store.js';

const seat = vi.hoisted(() => ({ human: false }));
vi.mock('../../src/core/proc.js', async (load) => ({ ...(await load<object>()), atTerminal: () => seat.human }));

let home: string;
let mem: MemoryStore;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'chorus-owner-'));
  mem = new MemoryStore({ chorusHome: home, autoSyncCli: false });
});
afterEach(() => {
  mem.close();
  vi.restoreAllMocks();
  fs.rmSync(home, { recursive: true, force: true });
});

async function memory(human: boolean, ...args: string[]): Promise<string> {
  seat.human = human;
  const lines: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((text: string) => void lines.push(text));
  await main(['memory', ...args, '--home', home]);
  return lines.join('\n');
}
const write = async (human: boolean, summary: string) => JSON.parse(await memory(human, 'write', '--summary', summary, '--json')) as MemoryRecord;

it('终端里写的算本人确认；Agent 的 shell 里写的最高算本人口述，也确认不了', async () => {
  expect(await write(true, '金额一律用整数分')).toMatchObject({ evidence_level: 'user_confirmed', source_agent: 'human' });
  const theirs = await write(false, '日期一律用 UTC');
  expect(theirs).toMatchObject({ evidence_level: 'user_said', source_agent: 'cli' });
  await expect(memory(false, 'confirm', theirs.id)).rejects.toThrow('亲手做');
  expect(mem.getMemory(theirs.id)!.evidence_level).toBe('user_said');
  await memory(true, 'confirm', theirs.id);
  expect(mem.getMemory(theirs.id)!.evidence_level).toBe('user_confirmed');
});

it('本人确认过的，Agent 的 shell 改不了、删不掉，照抄一遍也不动它；没确认过的不拦', async () => {
  const mine = await write(true, '金额一律用整数分');
  const before = mem.getMemory(mine.id);
  for (const args of [['deprecate', mine.id], ['move', mine.id, '--zone', 'private'], ['delete', mine.id], ['restore', mine.id]]) {
    await expect(memory(false, ...args)).rejects.toThrow('只有本人能改');
  }
  expect(await memory(false, 'write', '--summary', '金额一律用整数分')).toContain('没有改它');
  expect(mem.getMemory(mine.id)).toEqual(before);

  const theirs = await write(false, '日期一律用 UTC');
  await memory(false, 'deprecate', theirs.id);
  expect(mem.getMemory(theirs.id)).toMatchObject({ status: 'superseded', superseded_by_agent: 'cli' });

  await memory(true, 'deprecate', mine.id);
  expect(mem.getMemory(mine.id)).toMatchObject({ status: 'superseded', superseded_by_agent: 'human' });
  await memory(true, 'restore', mine.id);
  await memory(true, 'move', mine.id, '--zone', 'private');
  expect(mem.getMemory(mine.id)).toMatchObject({ status: 'active', zone: 'private' });
  await memory(true, 'delete', mine.id);
  expect(mem.getMemory(mine.id)).toBeNull();
});
