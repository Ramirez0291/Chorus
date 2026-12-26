import fs from 'node:fs';
import { z } from 'zod';
import { alikeIn, conflictsIn, pairKey, sameWords, type Conflict } from './compare.js';
import { EVIDENCE_BASE_SCORE, formatLocalTimestamps, type SearchMemoryHit } from './schema.js';

// 每天整理一次：先按规则合并一字不差的，再把说法相反、可能重复的列出来；拿不准的可以问模型。
// 规则和模型都不碰本人确认过的条目，列出来的也只有本人能处理。
// 整理到哪记在 tidy.json 里，丢了只是从头再看一遍，记忆本身不受影响。

const opinion = z.object({
  /** same 一回事；update 后写的更新了先写的；different 两回事；unsure 没说清 */
  verdict: z.enum(['same', 'update', 'different', 'unsure']),
  reason: z.string(),
  by: z.string(),
});

// 哪一项坏了就只丢哪一项：写记忆时也要读它，不能让一个坏文件拦住写入
const stateSchema = z.object({
  /** 最近一次整理算哪天的；还没整理过是 null */
  day: z.string().nullable().catch(null),
  finishedAt: z.string().nullable().catch(null),
  /** 最近一次合并掉几条 */
  merged: z.number().catch(0),
  /** 最近常用的条目 */
  used: z.array(z.string()).catch([]),
  /** 不用再提的几对：本人说都留着的，或者自动合并过一次的（被恢复就说明不该合并） */
  agreed: z.array(z.string()).catch([]),
  opinions: z.record(opinion).catch({}),
  /** 最近一次问模型。没什么可问的那天 taskId 是 null；没问成的话 error 里有原因 */
  asked: z.object({ day: z.string(), taskId: z.string().nullable(), error: z.string().optional() }).nullable().catch(null),
  /** 最近一次请 Agent 跟用户提起：哪天，当时有哪几对 */
  told: z.object({ day: z.string(), pairs: z.array(z.string()) }).nullable().catch(null),
  failed: z.object({ day: z.string(), times: z.number(), reason: z.string() }).nullable().catch(null),
});

export type Opinion = z.infer<typeof opinion>;
export type TidyState = z.infer<typeof stateSchema>;

export function readTidy(file: string): TidyState {
  try {
    return stateSchema.parse(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {
    return stateSchema.parse({});
  }
}

/** 凌晨 3 点才换天：熬夜干活时不算第二天 */
export function tidyDay(now: Date): string {
  return formatLocalTimestamps(new Date(now.getTime() - 3 * 3_600_000)).effectiveFrom;
}

const USED_DAYS = 30;
const USED_KEEP = 10;
// 一次检索会带出好几条，排在前面的才算用上了
const TOP_HITS = 3;

/** 最近一个月里，至少有两天用到过的条目，天数多的在前 */
export function frequent(reads: { timestamp?: string; ids?: string[] }[], now: Date): string[] {
  const days = new Map<string, Set<string>>();
  for (const { timestamp = '', ids = [] } of reads) {
    if (!(now.getTime() - Date.parse(timestamp) <= USED_DAYS * 86_400_000)) continue;
    for (const id of ids.slice(0, TOP_HITS)) days.set(id, (days.get(id) ?? new Set()).add(timestamp.slice(0, 10)));
  }
  return [...days]
    .filter(([, on]) => on.size > 1)
    .sort((a, b) => b[1].size - a[1].size)
    .slice(0, USED_KEEP)
    .map(([id]) => id);
}

export interface Suggestion {
  /** conflict 说法相反；alike 说的可能是一回事 */
  kind: 'conflict' | 'alike';
  /** 建议留的在前 */
  items: [SearchMemoryHit, SearchMemoryHit];
  why: string;
  /** 模型看过的话，它的看法 */
  opinion: Opinion | null;
}

const newerFirst = (a: SearchMemoryHit, b: SearchMemoryHit): [SearchMemoryHit, SearchMemoryHit] =>
  Date.parse(a.created_at) >= Date.parse(b.created_at) ? [a, b] : [b, a];

function whyConflict({ what, doubt }: Conflict<unknown>): string {
  if (doubt === 'earlier') return `先写的说不再用 ${what} 了，后写的又在用`;
  const but = doubt === 'weaker' ? '，但先写的来源更可靠' : doubt === 'narrower' ? '，但先写的管得更宽' : '';
  return `后写的说不再用 ${what} 了${but}`;
}

function whyAlike([a, b]: Suggestion['items'], o: Opinion | null): string {
  if (sameWords(a, b)) return `两条一字不差${a.evidence_level === 'user_confirmed' && b.evidence_level === 'user_confirmed' ? '，都是本人确认过的，所以没有自动合并' : ''}`;
  if (o?.verdict === 'same') return `${o.by} 认为是一回事：${o.reason}`;
  if (o?.verdict === 'update') return `${o.by} 认为后写的更新了先写的：${o.reason}`;
  return o ? `说的可能是一回事，${o.by} 也没说清` : '说的可能是一回事';
}

/** 该由本人拿主意的，说法相反的在前。只看不改；模型认为是两回事的不列 */
export function suggest(notes: SearchMemoryHit[], state: TidyState): Suggestion[] {
  const conflicts = conflictsIn(notes, new Set(state.agreed));
  const skip = new Set([
    ...state.agreed,
    ...conflicts.map((c) => pairKey(c.quit, c.use)),
    ...Object.keys(state.opinions).filter((k) => state.opinions[k]!.verdict === 'different'),
  ]);
  return [
    ...conflicts.map((c): Suggestion => ({ kind: 'conflict', items: newerFirst(c.quit, c.use), why: whyConflict(c), opinion: null })),
    ...alikeIn(notes, skip).map(([a, b]): Suggestion => {
      const o = state.opinions[pairKey(a, b)] ?? null;
      const items = newerFirst(a, b);
      const surer = EVIDENCE_BASE_SCORE[items[1].evidence_level] > EVIDENCE_BASE_SCORE[items[0].evidence_level];
      return { kind: 'alike', items: surer && o?.verdict !== 'update' ? [items[1], items[0]] : items, why: whyAlike(items, o), opinion: o };
    }),
  ];
}

/** 值得请模型看一眼的：可能重复、还没看过。一字不差的不用问 */
export function unsure({ kind, items, opinion }: Suggestion): boolean {
  return kind === 'alike' && !opinion && !sameWords(...items);
}

/** 最近哪一步没做成，原因是什么 */
export function troubleOf({ failed, asked }: TidyState): string | null {
  if (failed) return `${failed.day} 没整理成，试了 ${failed.times} 次：${failed.reason}`;
  return asked?.error ? `请模型看可能重复的条目，没问成：${asked.error}` : null;
}

export function tally(open: { kind: 'conflict' | 'alike' }[]): string {
  const conflicts = open.filter((s) => s.kind === 'conflict').length;
  const parts = [conflicts ? `${conflicts} 对说法相反` : '', open.length > conflicts ? `${open.length - conflicts} 对可能重复` : ''];
  return `记忆里有 ${parts.filter(Boolean).join('、')}`;
}
