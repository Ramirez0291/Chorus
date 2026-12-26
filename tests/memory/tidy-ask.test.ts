import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyConfigPatch } from '../../src/core/config.js';
import { ChorusStore } from '../../src/core/store.js';
import type { Adapter, AdapterRunInput, CreateDispatchInput } from '../../src/core/types.js';
import type { RunSpec } from '../../src/detach.js';
import { pairKey } from '../../src/memory/compare.js';
import { MemoryStore, type WriteMemoryInput } from '../../src/memory/store.js';
import { executeDispatch } from '../../src/runner.js';
import { askModel, dailyTidy, takeOpinions } from '../../src/tidy.js';

let home: string;
let store: ChorusStore;
let mem: MemoryStore;
let clock: Date;
let runs: { dispatchId: number; spec: RunSpec }[];
let calls: AdapterRunInput[];

const at = (day: number, hour = 9, minute = 0) => new Date(2026, 11, day, hour, minute);

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'chorus-tidy-ask-'));
  clock = at(25);
  store = ChorusStore.open({ home, now: () => clock });
  mem = new MemoryStore({ chorusHome: home, autoSyncCli: false });
  runs = [];
  calls = [];
});

afterEach(() => {
  mem.close();
  store.close();
  vi.restoreAllMocks();
  fs.rmSync(home, { recursive: true, force: true });
});

const put = (summary: string, day: number, over: Partial<WriteMemoryInput> = {}) =>
  mem.writeMemory({ summary, content: summary, type: 'fact', project: 'shop', evidence_excerpt: '原话', evidence_level: 'user_said', asIs: true, now: at(day), ...over });

// 真的后台派遣会另起进程；这里只建派遣，留下运行参数，由测试决定什么时候跑、答什么
const start = (_: ChorusStore, __: string, input: CreateDispatchInput, spec: RunSpec) => {
  const { dispatch, reused } = store.createDispatch(input);
  runs.push({ dispatchId: dispatch.dispatchId, spec });
  return { dispatch, reused, runnerPid: null };
};

async function answer(finalText: string, over: { outcome?: 'completed' | 'failed'; stderrTail?: string } = {}): Promise<string[]> {
  const { dispatchId, spec } = runs.at(-1)!;
  const adapter: Adapter = {
    vendor: 'codex',
    capabilities: { observable: true, askable: false, approvable: false, interruptible: true, resumable: true },
    isAvailable: async () => true,
    run: async (input) => {
      calls.push(input);
      return { outcome: 'completed', nativeSessionId: 's1', resumed: false, finalText, exitCode: 0, stderrTail: '', pid: 1, ...over } as never;
    },
  };
  const result = await executeDispatch(store, dispatchId, spec, { adapterFor: () => adapter, home });
  return takeOpinions(store, home, result, spec.tidyPairs!);
}
const report = (milestones: string[]) => `<chorus-report>\n${JSON.stringify({ status: 'done', summary: '看完了', milestones })}\n</chorus-report>`;

const ask = () => askModel(store, mem, home, 'codex', clock, start as never);
const daily = () => dailyTidy(store, mem, home, clock, start as never);
const useCodex = () => applyConfigPatch(home, { memory: { tidyVendor: 'codex' } }, { via: 'cli' });

describe('请模型看可能重复的几对', () => {
  it('只读地问，私人区和外部来源的不发出去；看法记回来，记忆一条都不动', async () => {
    const pairs = [
      ['窄屏价格列被挤没了，要给最小宽度', '窄屏下价格列要给最小宽度，不然会被挤没'],
      ['订单号用 8 位数字', '订单号改成 10 位数字'],
      ['登录页的按钮用蓝色', '登录页的标题用蓝色'],
      ['发货单每天下午三点打印', '发货单每天下午三点前打印好'],
    ].map(([a, b], i) => [put(a!, 10 + i), put(b!, 20 + i)] as const);
    put('我的体检报告放在书房抽屉', 11, { zone: 'private' });
    put('体检报告放在书房的抽屉里', 12, { zone: 'private' });
    put('官网说运费满 99 免邮', 11, { evidence_level: 'external' });
    put('官网写着满 99 免运费邮寄', 12, { evidence_level: 'external' });
    mem.savePersona({ slug: 'pirate', name: '海盗', description: '', body: '说话像海盗' } as never);
    const before = mem.listMemories().map((m) => fs.readFileSync(m.file_path!, 'utf8')).sort();

    const asked = ask()!;
    expect(asked.pairs).toBe(4);
    expect(store.getDispatch(asked.dispatchId)).toMatchObject({ mode: 'read', vendor: 'codex' });
    expect(store.auditLog({ taskId: asked.taskId, event: 'dispatch_created' })).toMatchObject([{ detail: { trigger: 'tidy' } }]);
    expect(runs[0]!.spec).toMatchObject({ effort: 'low', bare: true });

    const order = runs[0]!.spec.tidyPairs!;
    const verdicts = new Map(pairs.map(([a, b], i) => [pairKey(a, b), ['same', 'update', 'different'][i]]));
    const lines = order.map((key, i) => (verdicts.get(key) ? `${i + 1}. ${verdicts.get(key)}：理由${i + 1}` : '')).filter(Boolean);
    expect(await answer(report([lines[0]!, lines.slice(1).join('\n')]))).toEqual(['记下了 codex 对 3 对条目的看法']);

    const prompt = calls[0]!.prompt;
    expect(prompt).toContain('订单号改成 10 位数字');
    expect(prompt).not.toMatch(/体检|运费|海盗/);
    expect(prompt.indexOf('<chorus-memory')).toBeLessThan(prompt.indexOf('订单号改成'));
    // 只在任务正文里出现一次，没有再当软记忆带一遍
    expect(prompt.split('订单号改成 10 位数字')).toHaveLength(2);

    const opinions = mem.tidyState().opinions;
    expect(pairs.map(([a, b]) => opinions[pairKey(a, b)]?.verdict)).toEqual(['same', 'update', 'different', 'unsure']);
    // 认为是两回事的不再列出来；说是更新的，建议留后写的
    const open = mem.suggestions(clock).filter((s) => s.items[0].zone === 'work' && s.items[0].evidence_level !== 'external');
    expect(open.map((s) => s.opinion?.verdict).sort()).toEqual(['same', 'unsure', 'update']);
    expect(open.find((s) => s.opinion?.verdict === 'update')).toMatchObject({ items: [{ id: pairs[1]![1].id }, { id: pairs[1]![0].id }], why: expect.stringContaining('codex 认为后写的更新了先写的') });
    expect(mem.listMemories().map((m) => fs.readFileSync(m.file_path!, 'utf8')).sort()).toEqual(before);

    // 事情办完了，不留尾巴：任务关掉，没有未读通知，问过的不再问
    expect(store.getTask(asked.taskId).status).toBe('done');
    expect(store.unreadElsewhere({ agent: 'claude', windowId: 'w1' })).toEqual([]);
    expect(ask()).toBeNull();
    expect(runs).toHaveLength(1);
  });

  it.each([
    ['没跑起来', '', { outcome: 'failed' as const, stderrTail: 'not logged in' }],
    ['没按格式回答', report(['我觉得都差不多']), {}],
  ])('%s：记下原因，任务留着给人看，几对都没算问过', async (_, text, over) => {
    put('窄屏价格列被挤没了，要给最小宽度', 10);
    put('窄屏下价格列要给最小宽度，不然会被挤没', 20);
    const first = ask()!;
    const [note] = await answer(text, over);
    expect(note).toMatch(/^没问成：./);
    expect(mem.tidyState()).toMatchObject({ asked: { taskId: first.taskId, error: expect.stringMatching(/./) }, opinions: {} });
    expect(store.getTask(first.taskId).status).toBe('open');
    expect(store.unreadElsewhere({ agent: 'claude', windowId: 'w1' })).toEqual([]);
    // 再问一次，上次那个就收掉
    const second = ask()!;
    expect(store.getTask(first.taskId).status).toBe('cancelled');
    expect(mem.tidyState().asked).toEqual({ day: '2026-12-25', taskId: second.taskId });
  });

  it('还在问就不重复问；十分钟都没结果，放弃那次重新问', () => {
    put('窄屏价格列被挤没了，要给最小宽度', 10);
    put('窄屏下价格列要给最小宽度，不然会被挤没', 20);
    const first = ask()!;
    expect(ask).toThrow('上一次还没问完');
    clock = at(25, 9, 11);
    const second = ask()!;
    expect(second.taskId).not.toBe(first.taskId);
    expect(store.getDispatch(first.dispatchId).status).toBe('abandoned');
    expect(store.getTask(first.taskId).status).toBe('cancelled');
  });
});

describe('每天开工时', () => {
  beforeEach(() => {
    put('窄屏价格列被挤没了，要给最小宽度', 10);
    put('窄屏下价格列要给最小宽度，不然会被挤没', 20);
  });

  it('没选模型就不问；有新的才提一句，一天最多一次', () => {
    expect(daily()).toContain('记忆里有 1 对可能重复，等用户拿主意');
    expect(runs).toEqual([]);
    expect(mem.tidyState().day).toBe('2026-12-25');
    expect(daily()).toBeNull();
    // 第二天还是那一对，说过了就不再说
    clock = at(26);
    expect(daily()).toBeNull();
    clock = at(27);
    put('网站部署用 Vercel', 26);
    put('改用 Cloudflare，不再用 Vercel', 27);
    expect(daily()).toContain('记忆里有 1 对说法相反、1 对可能重复');
    expect(daily()).toBeNull();
  });

  it('选了模型：一天只问一次，两个窗口同时开工也只有一个去问', () => {
    useCodex();
    // 另一个窗口在这边看过“今天没问过”之后抢先记上了
    const real = mem.changeTidy.bind(mem);
    vi.spyOn(mem, 'changeTidy').mockImplementationOnce((change) => {
      real((s) => ({ ...s, asked: { day: '2026-12-25', taskId: 'other' } }));
      real(change);
    });
    daily();
    expect(runs).toEqual([]);
    expect(mem.tidyState().asked).toEqual({ day: '2026-12-25', taskId: 'other' });

    clock = at(26);
    daily();
    daily();
    expect(runs).toHaveLength(1);
  });

  it('没有可问的就不派任务；问不出去不影响开工，原因留着给人看', () => {
    useCodex();
    const boom = dailyTidy(store, mem, home, clock, (() => { throw new Error('spawn EPERM'); }) as never);
    expect(boom).toContain('1 对可能重复');
    expect(mem.tidyState().asked).toMatchObject({ day: '2026-12-25', error: 'spawn EPERM' });
    expect(store.listTasks({ status: 'open' })).toEqual([]);

    clock = at(26);
    const [a, b] = mem.suggestions(clock)[0]!.items;
    mem.settle([a.id, b.id], a.id, 'human', clock);
    daily();
    expect(runs).toEqual([]);
    expect(store.listTasks({ status: 'open' })).toEqual([]);
    expect(mem.tidyState().asked).toEqual({ day: '2026-12-26', taskId: null });
  });
});
