import { describe, expect, it } from 'vitest';
import { alikeIn, conflictsIn, copiesIn, type Note } from '../../src/memory/compare.js';
import { fine, lookalike, missed, outdated, sameThing, unclear, updated, type Pair } from './pairs.js';

let n = 0;
const note = (summary: string, minute = 0, over: Partial<Note> = {}): Note & { content: string; confirmations: number } => ({
  id: `m${n++}`, summary, content: summary, confirmations: 1, project: 'shop', zone: 'work', evidence_level: 'user_said',
  created_at: new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString(), ...over,
});
const verdict = ([old, next]: Pair) => {
  const [c] = conflictsIn([note(old, 0), note(next, 1)]);
  return !c ? '不冲突' : c.doubt === null ? '过时' : '要问';
};
const alike = ([a, b]: Pair) => alikeIn([note(a), note(b, 1)]).length > 0;

describe('说法相反', () => {
  it.each(outdated)('过时：%s → %s', (...pair) => expect(verdict(pair)).toBe('过时'));
  it.each(unclear)('要问：%s → %s', (...pair) => expect(verdict(pair)).toBe('要问'));
  it.each(fine)('不冲突：%s → %s', (...pair) => expect(verdict(pair)).toBe('不冲突'));

  it('规则认不出来的，会列成可能是一回事，不会悄悄漏掉', () => {
    expect(missed.map(verdict)).toEqual(missed.map(() => '不冲突'));
    expect(missed.filter((p) => !alike(p))).toEqual([]);
  });

  it('说不再用的来源更弱、说得更早、只管一个项目，都不能就当另一条过时', () => {
    const doubt = (use: Partial<Note>, quit: Partial<Note>, at = 1) =>
      conflictsIn([note('网站部署用 Vercel', 0, use), note('改用 Cloudflare，不再用 Vercel', at, quit)])[0]?.doubt;
    expect(doubt({}, {})).toBeNull();
    expect(doubt({ evidence_level: 'user_confirmed' }, {})).toBe('weaker');
    expect(doubt({}, {}, -1)).toBe('earlier');
    expect(doubt({ project: '' }, {})).toBe('narrower');
    expect(doubt({}, { project: '' })).toBeNull();
    // 别的项目、另一个分区，管不着
    expect(doubt({ project: 'blog' }, {})).toBeUndefined();
    expect(doubt({ zone: 'private' }, {})).toBeUndefined();
  });

  it('换过去又换回来，以最后说的为准，一对只报一次', () => {
    const [there, back] = [note('网站部署从 Vercel 换到 Cloudflare', 0), note('网站部署从 Cloudflare 换回 Vercel', 1)];
    expect(conflictsIn([there, back])).toMatchObject([{ quit: { id: back.id }, use: { id: there.id }, doubt: null }]);
  });
});

describe('可能是一回事', () => {
  it('换了说法的同一个意思都列得出来；字面像的两回事也会列进来，所以只能提醒', () => {
    expect(sameThing.filter((p) => !alike(p))).toEqual([]);
    expect(updated.filter(alike).length).toBeGreaterThanOrEqual(9);
    expect(lookalike.filter(alike).length).toBeGreaterThan(5);
  });

  it('不相干的不列，一条最多出现在一对里', () => {
    const notes = [...sameThing.map((p, i) => note(p[0], i)), note(sameThing[0]![1], 99), note(`${sameThing[0]![1]}。`, 100)];
    const pairs = alikeIn(notes);
    expect(pairs).toHaveLength(1);
    expect(pairs.flat().every((m) => m.summary.includes('整数分'))).toBe(true);
  });
});

describe('一字不差', () => {
  it('来源最硬的留下；管得窄的并进管得宽的，反过来不并', () => {
    const [weak, strong, wide] = [note('价格含税', 0, { evidence_level: 'agent_inferred' }), note('价格含税。', 1), note('价格含税', 2, { project: '' })];
    expect(copiesIn([weak, strong, wide]).map((g) => g.map((m) => m.id))).toEqual([[wide.id, strong.id, weak.id]]);
    const sure = note('价格含税', 0, { evidence_level: 'user_confirmed' });
    expect(copiesIn([sure, wide])).toEqual([]);
  });
});
