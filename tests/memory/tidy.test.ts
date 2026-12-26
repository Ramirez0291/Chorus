import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pairKey } from '../../src/memory/compare.js';
import { DREAM_BEGIN_MARKER, DREAM_END_MARKER, SHALLOW_MAX_CHARS } from '../../src/memory/shallow.js';
import { MemoryStore, type WriteMemoryInput } from '../../src/memory/store.js';
import { frequent, readTidy, tidyDay } from '../../src/memory/tidy.js';

let dir: string;
let mem: MemoryStore;
// 本地时间：换天的线划在凌晨 3 点，按时区来
const at = (day: number, hour = 9) => new Date(2026, 11, day, hour);

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chorus-tidy-'));
  mem = new MemoryStore({ chorusHome: dir, autoSyncCli: false });
});

afterEach(() => {
  mem.close();
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

// 原样落盘，模拟升级之前攒下来的重复条目
const put = (summary: string, now: Date, over: Partial<WriteMemoryInput> = {}) =>
  mem.writeMemory({ summary, content: over.content ?? summary, type: 'fact', project: 'shop', evidence_excerpt: '原话', evidence_level: 'user_said', asIs: true, now, ...over });
const live = () => mem.listMemories({ status: 'active' }).map((m) => m.id);
const files = () => mem.listMemories().map((m) => fs.readFileSync(m.file_path!, 'utf8')).sort();
const suggested = (now = at(25)) => mem.suggestions(now).map((s) => [s.kind, ...s.items.map((m) => m.id)]);

describe('说法相反的', () => {
  it('后写的说不再用 Vercel：旧的那条不进快照，也不进交接包，文件不动', () => {
    const old = put('网站部署用 Vercel', at(20));
    const now = put('改用 Cloudflare，不再用 Vercel', at(24));
    const before = files();

    const shallow = mem.readShallow();
    expect(shallow).toContain('改用 Cloudflare，不再用 Vercel');
    expect(shallow).not.toContain('网站部署用 Vercel');
    const handed = mem.findRelevantWorkMemories({ title: '网站部署到 Vercel 还是 Cloudflare', goal: '', projects: ['shop'] });
    expect(handed.map((m) => m.id)).toEqual([now.id]);

    expect(files()).toEqual(before);
    expect(live()).toHaveLength(2);
    expect(mem.suggestions(at(25))).toMatchObject([{ kind: 'conflict', items: [{ id: now.id }, { id: old.id }], why: '后写的说不再用 Vercel 了' }]);
  });

  it('分不出该信哪条的，两条都留在快照里，做梦区块提醒先问本人', () => {
    put('网站部署用 Vercel', at(20), { evidence_level: 'user_confirmed' });
    put('改用 Cloudflare，不再用 Vercel', at(24), { evidence_level: 'agent_inferred' });
    const shallow = mem.readShallow();
    const dream = shallow.slice(shallow.indexOf(DREAM_BEGIN_MARKER), shallow.indexOf(DREAM_END_MARKER));
    expect(dream).toContain('## 说法相反，先问本人再用\n- 「改用 Cloudflare，不再用 Vercel」和「网站部署用 Vercel」');
    expect(shallow.split(DREAM_END_MARKER)[1]).toMatch(/改用 Cloudflare[\s\S]*网站部署用 Vercel|网站部署用 Vercel[\s\S]*改用 Cloudflare/);
    expect(mem.suggestions(at(25))[0]!.why).toBe('后写的说不再用 Vercel 了，但先写的来源更可靠');
  });

  it('一个项目换了做法，不会把对所有项目都成立的那条藏起来', () => {
    put('网站部署用 Vercel', at(20), { project: '' });
    put('改用 Cloudflare，不再用 Vercel', at(24));
    expect(mem.readShallow()).toContain('网站部署用 Vercel');
    expect(mem.suggestions(at(25))[0]!.why).toContain('先写的管得更宽');
    // 反过来，对所有项目说的不再用，就管得到这个项目
    put('数据库用 MySQL', at(20));
    put('不再用 MySQL，数据库都换成 Postgres', at(24), { project: '' });
    expect(mem.readShallow()).not.toContain('数据库用 MySQL');
  });

  it('本人说都留着，旧的那条就回到快照里，以后也不再提', () => {
    const old = put('网站部署用 Vercel', at(20));
    const now = put('改用 Cloudflare，不再用 Vercel', at(24));
    mem.settle([old.id, now.id], null, 'human', at(25));
    expect(mem.readShallow()).toContain('网站部署用 Vercel');
    expect(suggested()).toEqual([]);
    mem.tidy({ now: at(26) });
    expect(suggested(at(26))).toEqual([]);
  });

  it('本人留下一条，另一条标失效；要留的那条已经不在了就不动', () => {
    const old = put('网站部署用 Vercel', at(20), { evidence_level: 'user_confirmed' });
    const now = put('改用 Cloudflare，不再用 Vercel', at(24));
    mem.settle([old.id, now.id], now.id, 'human', at(25));
    expect(mem.getMemory(old.id)).toMatchObject({ status: 'superseded', superseded_by: now.id });
    expect(mem.getMemory(now.id)).toMatchObject({ status: 'active', confirmations: 1, evidence_level: 'user_said' });
    expect(suggested()).toEqual([]);
    expect(() => mem.settle([old.id, now.id], old.id, 'human')).toThrow('已经不在了');
    expect(() => mem.settle([old.id, now.id], 'mem_other', 'human')).toThrow('已经不在了');
    expect(mem.getMemory(now.id)!.status).toBe('active');
  });
});

describe('每天整理', () => {
  it('攒下来的一字不差的合并成一条，确认次数加起来，多出来的只标失效', () => {
    const a = put('结账页金额按整数分计算', at(20), { tags: ['金额'], session_pointer: 'claude:s1' });
    const b = put('结账页金额按整数分计算。', at(21), { evidence_level: 'agent_inferred', evidence_excerpt: '第二次说', tags: ['结账'], session_pointer: 'codex:s2' });
    const c = put('结账页金额按整数分计算', at(22), { evidence_level: 'agent_inferred', project: 'blog' });

    expect(mem.tidy({ now: at(25), dryRun: true }).merged.map((g) => [g.kept.id, g.gone.map((m) => m.id)])).toEqual([[a.id, [b.id]]]);
    expect(live()).toHaveLength(3);
    expect(mem.tidyState().day).toBeNull();

    mem.tidy({ now: at(25) });
    expect(live().sort()).toEqual([a.id, c.id].sort());
    expect(mem.getMemory(a.id)).toMatchObject({ confirmations: 2, tags: ['金额', '结账'], confirmed_sessions: ['codex:s2'] });
    expect(mem.getMemory(a.id)!.evidence_excerpt).toBe('原话\n\n第二次说');
    expect(mem.getMemory(b.id)).toMatchObject({ status: 'superseded', superseded_by: a.id, superseded_by_agent: 'chorus' });
    expect(mem.searchMemories({ query: '整数分' }).map((m) => m.id).sort()).toEqual([a.id, c.id].sort());
    expect(mem.tidyState()).toMatchObject({ day: '2026-12-25', merged: 1 });

    // 再整理一次什么都不变
    const settled = files();
    mem.tidy({ now: at(26) });
    expect(files()).toEqual(settled);
  });

  it('本人确认过的一条都不动，恢复过的不会又被合并', () => {
    const mine = put('商品图统一用 WebP', at(20), { evidence_level: 'user_confirmed' });
    const alsoMine = put('商品图统一用 WebP', at(21), { evidence_level: 'user_confirmed' });
    const extra = put('商品图统一用 WebP', at(22), { evidence_level: 'agent_inferred' });
    const confirmed = [mine, alsoMine].map((m) => fs.readFileSync(m.file_path!, 'utf8'));

    mem.tidy({ now: at(25) });
    expect(live().sort()).toEqual([mine.id, alsoMine.id].sort());
    expect([mine, alsoMine].map((m) => fs.readFileSync(m.file_path!, 'utf8'))).toEqual(confirmed);
    // 两条都是本人确认的，留哪条由本人定
    expect(suggested()).toEqual([['alike', alsoMine.id, mine.id]]);
    expect(mem.suggestions(at(25))[0]!.why).toBe('两条一字不差，都是本人确认过的，所以没有自动合并');

    mem.restoreMemory(extra.id);
    mem.tidy({ now: at(26) });
    expect(live()).toHaveLength(3);
  });

  it('只管一个项目的并进对所有项目都成立的，反过来不行；有争议的不碰', () => {
    const general = put('写入步骤一律独立 worktree', at(21), { project: '' });
    const narrow = put('写入步骤一律独立 worktree', at(20));
    const surer = put('不直接推主分支', at(20), { evidence_level: 'user_confirmed' });
    const wider = put('不直接推主分支', at(21), { project: '' });
    const doubtful = put('价格含税', at(20));
    put('价格含税', at(21));
    mem.markDisputed(doubtful.id);

    mem.tidy({ now: at(25) });
    expect(mem.getMemory(narrow.id)).toMatchObject({ status: 'superseded', superseded_by: general.id });
    expect(mem.getMemory(general.id)).toMatchObject({ project: '', confirmations: 2 });
    expect([surer.id, wider.id, doubtful.id].map((id) => mem.getMemory(id)!.status)).toEqual(['active', 'active', 'disputed']);
    expect(mem.tidyState().merged).toBe(1);
  });

  it('最近常用的进做梦区块，不重复出现；别人写的区块不碰', () => {
    const often = put('窄屏价格被挤没，给价格列 min-width', at(1), { type: 'pitfall' });
    const once = put('发版前跑 npm run gate', at(1));
    put('首页首屏不放视频', at(1));
    for (const day of [18, 19, 20]) mem.searchMemories({ query: '窄屏价格' }, { now: at(day), agent: 'claude' });
    mem.searchMemories({ query: '发版前跑' }, { now: at(20), agent: 'claude' });
    expect(mem.readShallow()).not.toContain(DREAM_BEGIN_MARKER);

    mem.tidy({ now: at(25) });
    expect(mem.tidyState().used).toEqual([often.id]);
    const shallow = mem.readShallow();
    expect(shallow).toContain(`${DREAM_BEGIN_MARKER}\n<!-- chorus-tidy -->\n## 最近常用\n- [pitfall] [shop] 窄屏价格被挤没，给价格列 min-width\n${DREAM_END_MARKER}`);
    expect(shallow.split('窄屏价格被挤没')).toHaveLength(2);
    expect(shallow.split(DREAM_END_MARKER)[1]).toContain('发版前跑 npm run gate');
    expect(once.id).not.toBe(often.id);
    expect(shallow.length).toBeLessThanOrEqual(SHALLOW_MAX_CHARS);

    fs.writeFileSync(mem.paths.shallowPath, shallow.replace(/<!-- chorus-tidy -->\n## 最近常用\n.*\n/, '## 项目精华\n- 手写的\n'));
    mem.tidy({ now: at(26) });
    expect(mem.readShallow()).toContain('## 项目精华\n- 手写的');
    expect(mem.readShallow()).not.toContain('最近常用');
  });

  it('正文里提到做梦区块的标记，不会被当成区块', () => {
    const often = put(`做梦区块夹在 ${DREAM_BEGIN_MARKER} 和 ${DREAM_END_MARKER} 之间`, at(24));
    put('首页首屏不放视频', at(24));
    for (const day of [23, 24]) mem.searchMemories({ query: '首屏不放视频' }, { now: at(day) });
    mem.tidy({ now: at(25) });
    expect(mem.readShallow()).toContain('## 最近常用\n- [fact] [shop] 首页首屏不放视频');
    expect(mem.readShallow()).toContain(often.summary);
  });
});

describe('一天一次', () => {
  it('凌晨 3 点才换天，同一天只整理一次，没有记忆库就不建', () => {
    expect([tidyDay(at(26, 2)), tidyDay(at(26, 3))]).toEqual(['2026-12-25', '2026-12-26']);
    expect(mem.tidyIfDue(at(25))).toBeNull();
    expect(fs.existsSync(mem.homeDir)).toBe(false);

    put('首页首屏不放视频', at(20));
    expect(mem.tidyIfDue(at(25))).toEqual({ merged: [] });
    put('首页首屏不放视频', at(21));
    expect(mem.tidyIfDue(at(25, 23))).toBeNull();
    expect(mem.tidyIfDue(at(26, 2))).toBeNull();
    expect(mem.tidyIfDue(at(26))!.merged).toHaveLength(1);
  });

  it('两个进程同时到点，只整理一遍', () => {
    put('首页首屏不放视频', at(20));
    put('首页首屏不放视频', at(21));
    const other = new MemoryStore({ chorusHome: dir, autoSyncCli: false });
    // 另一个进程先看过“还没整理”，等拿到锁时这边已经做完了
    const before = other.tidyState();
    const seen = vi.spyOn(other, 'tidyState').mockReturnValueOnce(before);
    expect(mem.tidyIfDue(at(25))!.merged).toHaveLength(1);
    expect(other.tidyIfDue(at(25))).toBeNull();
    expect(seen).toHaveBeenCalledTimes(2);
    expect(mem.tidyState().merged).toBe(1);
    other.close();
  });

  it('做不成只记原因，不往外抛，一天试 3 次就停，第二天再来', () => {
    put('首页首屏不放视频', at(20));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    fs.mkdirSync(mem.paths.readsLogPath, { recursive: true });
    for (let i = 0; i < 5; i++) expect(mem.tidyIfDue(at(25))).toBeNull();
    expect(log).toHaveBeenCalledTimes(3);
    expect(mem.tidyState()).toMatchObject({ day: null, failed: { day: '2026-12-25', times: 3, reason: expect.stringContaining('EISDIR') } });

    fs.rmdirSync(mem.paths.readsLogPath);
    expect(mem.tidyIfDue(at(25))).toBeNull();
    expect(mem.tidyIfDue(at(26))).toEqual({ merged: [] });
    expect(mem.tidyState().failed).toBeNull();
  });

  it('状态文件坏了只丢坏的那几项，照样能写记忆', () => {
    const a = put('网站部署用 Vercel', at(20));
    const b = put('改用 Cloudflare，不再用 Vercel', at(24));
    fs.writeFileSync(mem.paths.tidyPath, JSON.stringify({ day: 5, used: 'x', agreed: [pairKey(a, b)], opinions: { x: { verdict: '?' } }, asked: null }));
    expect(mem.tidyState()).toMatchObject({ day: null, used: [], agreed: [pairKey(a, b)], opinions: {} });
    for (const broken of ['{', 'null', '[]']) {
      fs.writeFileSync(mem.paths.tidyPath, broken);
      expect(readTidy(mem.paths.tidyPath)).toMatchObject({ day: null, agreed: [] });
      put(`坏文件 ${broken}`, at(24));
    }
  });

  it('用得多不多，看有几天用到过；翻在后面的、一个月以前的不算', () => {
    const read = (day: number, ...ids: string[]) => ({ timestamp: at(day).toISOString(), ids });
    const old = { timestamp: new Date(2026, 9, 1).toISOString(), ids: ['old'] };
    expect(frequent([read(10, 'a', 'b', 'c', 'd'), read(11, 'b', 'a', 'x', 'd'), read(12, 'b'), read(12, 'c'), read(12, 'x'), read(12, 'x'), old, old, {}], at(25)))
      .toEqual(['b', 'a', 'c', 'x']);
  });
});
