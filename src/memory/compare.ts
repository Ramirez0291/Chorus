import { isGeneral, sameProject, weightOf, wordsOf } from './relevance.js';
import { EVIDENCE_BASE_SCORE, type MemoryRecord } from './schema.js';

// 两条记忆之间是什么关系：一字不差、说法相反、还是可能在说同一件事。只比文字，不碰文件。

type Placed = Pick<MemoryRecord, 'project' | 'summary'> & { zone?: MemoryRecord['zone'] };
type Said = Placed & Pick<MemoryRecord, 'content'>;
export type Note = Placed & Pick<MemoryRecord, 'id' | 'created_at' | 'evidence_level'>;

export function pairKey(a: { id: string }, b: { id: string }): string {
  return [a.id, b.id].sort().join(' ');
}

/** a 管的范围包住了 b：同一个分区，a 对哪个项目都成立，或者说的就是同一个项目 */
function spans(a: Placed, b: Placed): boolean {
  return a.zone === b.zone && (isGeneral(a.project) || (!isGeneral(b.project) && sameProject(a.project, b.project)));
}

/** 可能管着同一件事 */
function sameScope(a: Placed, b: Placed): boolean {
  return spans(a, b) || spans(b, a);
}

// ---------- 一字不差 ----------

/** 大小写、全半角、空白和句尾标点不算差别 */
function plain(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim().replace(/[\s.。!;,、]+$/u, '');
}

/** 后写的这条，是不是把已有的那条又说了一遍。项目名常常漏写，所以没写项目也算 */
export function repeats(next: Said, old: Said): boolean {
  if (!sameScope(next, old) || plain(next.summary) !== plain(old.summary)) return false;
  // 没有自己的正文，就是只重复了那句话
  return plain(next.content) === plain(old.content) || plain(next.content) === plain(next.summary);
}

/** 两条说的一字不差，不管哪条在前 */
export function sameWords(a: Said, b: Said): boolean {
  return repeats(a, b) || repeats(b, a);
}

/** 一字不差的放一组，来源最硬的排第一；后面几条管的范围都不比它宽，并进去不会丢东西 */
export function copiesIn<T extends Said & Note & Pick<MemoryRecord, 'confirmations'>>(notes: T[]): T[][] {
  const bySummary = new Map<string, T[]>();
  for (const n of notes) bySummary.set(plain(n.summary), [...(bySummary.get(plain(n.summary)) ?? []), n]);
  const groups: T[][] = [];
  for (const bucket of bySummary.values()) {
    let left = bucket.sort(
      (a, b) => EVIDENCE_BASE_SCORE[b.evidence_level] - EVIDENCE_BASE_SCORE[a.evidence_level]
        || Number(isGeneral(b.project)) - Number(isGeneral(a.project))
        || b.confirmations - a.confirmations || a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id),
    );
    while (left.length > 1) {
      const [best, ...others] = left as [T, ...T[]];
      const copies = others.filter((n) => spans(best, n) && repeats(n, best));
      if (copies.length) groups.push([best, ...copies]);
      left = others.filter((n) => !copies.includes(n));
    }
  }
  return groups;
}

// ---------- 说法相反 ----------

// 被换掉的东西叫什么：英文名（可以几个词连着），或者一小段中日文
const NAME = String.raw`\d*[A-Za-z][\w.+#-]*(?: [A-Z][\w.+#-]*)*`;
const THING = String.raw`(?:旧的?|原来的?|之前的?|以前的?)?(?<x>${NAME}|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー]{2,12}`;
const TO = '(?:到|成|为|至|用|上|回)';
const GONE = '(?:废弃|弃用|停用|下线|作废|淘汰|不再使用|不再用|不用)';
const QUIT = [
  // 不再用 X、弃用 X、用 Y 取代 X
  String.raw`(?:不再|别再|停止|停用|弃用|放弃|废弃|淘汰|取代|替代|代替|替换掉?|换掉)(?:使用|采用|依赖|用|走|跑|写|存)?了?\s*${THING})`,
  // 不用 X 了，不用 X 起数据库了
  String.raw`不[用走跑写存]\s*${THING}?)\s*了`,
  String.raw`不[用走跑写存]\s*(?<x>${NAME})[^，。；,;]{0,12}了`,
  // 从 X 换到 Y
  String.raw`[从由]\s*${THING}?)\s*(?=(?:换|改|迁移?|切换?|搬|转|升级)${TO})`,
  // 把 X 换成 Y、把 X 换掉。只认英文名：“把图片换成 WebP”不是不要图片了
  String.raw`[把将]\s*(?<x>${NAME})\s*(?:替?(?=(?:换|改|迁移|切换)${TO})|[换去删停砍撤]掉)`,
  // X 已弃用、X 版本废弃
  String.raw`(?<x>${NAME})\s*(?:版本?|方案|那套)?\s*(?:已经?)?${GONE}`,
  // no longer use X, replaced X with Y, migrated tests from X to Y
  String.raw`\b(?:[Nn]o longer (?:uses?|using|on|rely on|relies on)|[Ss]top(?:ped)? using|[Dd]rop(?:ped|s)?|[Rr]eplac(?:e|es|ed|ing)|[Ii]nstead of|(?:[Ss]witch|[Mm]igrat|[Mm]ov)(?:e|ed|ing)? (?<also>[^,.;]{0,40}? )?(?:away )?from) (?<x>\d*[A-Za-z][\w.+#-]*)`,
].map((p) => new RegExp(p, 'gu'));

// 一句话去掉换成了谁、客套和时间词，什么都没剩下，就是没说只管哪儿：“改用 Cloudflare，不再用 Vercel”
const SWITCHED = new RegExp(String.raw`(?:改|换|切换?|迁移?|搬|转|升级)${TO}了?\s*(?:${NAME}|\p{L}{2,4}(?=\s*(?:[，。；,;]|$)))|(?:用|\b(?:to|with|by|on|[Uu]s(?:e|es|ing)))\s*${NAME}`, 'gu');
const SMALL_TALK = /现在|目前|以后|之后|今后|从此|已经?|全部|统一|一律|我们|咱们|用户|项目|决定|要求|改用|[都全也就了的用]|\b(?:we|now|have|has|the|and|all|use[sd]?|using|switched|moved|migrated|away)\b/giu;
const saysNothing = (text: string) => !/[\p{L}\p{N}]/u.test(text.replace(SMALL_TALK, ' '));

const USES = /(?:用|走|跑|选|在|到|进|靠|依赖|基于|\b(?:use[sd]?|using|on|with|via|through|by|in|to))\s*$/iu;
const NEGATED = /(?:不要|不能|别|不用|不再|禁止|避免|弃用|停用|\bnot\b|\bnever\b|\bavoid\b|\bno longer\b|\bdon't\b)[^，。；,;.]{0,8}$/iu;

interface Quit {
  /** 不再用的那样东西 */
  what: string;
  words: Set<string>;
  /** 这句话里除了它、除了换成谁，还说了什么 */
  about: Set<string>;
  /** 没说只在哪儿不用，就是哪儿都不用 */
  everywhere: boolean;
}

interface Reading<T> {
  note: T;
  text: string;
  words: Set<string>;
  quits: Quit[];
}

function read<T extends Placed>(note: T): Reading<T> {
  const text = note.summary.normalize('NFKC');
  const quits: Quit[] = [];
  for (const re of QUIT) {
    for (const m of text.matchAll(re)) {
      const { x = '', also = '' } = m.groups ?? {};
      const words = wordsOf(x);
      if (!words.size) continue;
      const rest = [text.slice(0, m.index), also, text.slice(m.index + m[0].length)].join('\n').replace(SWITCHED, ' ');
      quits.push({ what: x.trim(), words, about: new Set([...wordsOf(rest)].filter((w) => !words.has(w))), everywhere: saysNothing(rest) });
    }
  }
  return { note, text, words: wordsOf(text), quits };
}

const weigh = (words: Iterable<string>) => [...words].reduce((sum, w) => sum + weightOf(w), 0);
const shared = (a: Set<string>, b: Set<string>) => weigh([...a].filter((w) => b.has(w)));
const covers = (text: Set<string>, thing: Set<string>) => shared(thing, text) >= weigh(thing) * 0.8;

/** 这句话还在说用它：在它被换掉的地方用（here），还是没说只在哪儿用（anywhere） */
function stillUses(r: Reading<unknown>, q: Quit): 'here' | 'anywhere' | null {
  if (!covers(r.words, q.words) || r.quits.some((own) => covers(own.words, q.words))) return null;
  const text = r.text.toLowerCase();
  const first = [...q.words].map((w) => text.search(/^[a-z0-9]+$/.test(w) ? new RegExp(`\\b${w}\\b`) : w)).filter((at) => at >= 0);
  const before = first.length ? text.slice(0, Math.min(...first)) : '';
  if (NEGATED.test(before)) return null;
  // 光提到同一样东西不算，还得在说同一件事。中文的“那样东西”长了，本身就带着是哪件事：“浮点数存金额”
  const topic = shared(q.about, r.words);
  const phrase = [...q.words].filter((w) => r.words.has(w) && !/^[a-z0-9]+$/.test(w)).length;
  if ((topic >= 1 && topic + shared(q.words, r.words) >= 3) || phrase >= 4) return 'here';
  // 有一边没说只管哪儿，就没有同一件事可比：另一边得明说在用它
  if (!USES.test(before)) return null;
  if (q.everywhere) return 'here';
  return saysNothing(text.replaceAll(q.what.toLowerCase(), ' ')) ? 'anywhere' : null;
}

export interface Conflict<T> {
  /** 说不再用的那条 */
  quit: T;
  /** 还在说用它的那条 */
  use: T;
  /** 那样东西 */
  what: string;
  /** 为什么不能就当 use 那条过时了：不再用的话说得更早、来源更弱、管得更窄。null 就是过时了 */
  doubt: 'earlier' | 'weaker' | 'narrower' | null;
}

function oneWay<T extends Note>(a: Reading<T>, b: Reading<T>): Conflict<T> | null {
  for (const q of a.quits) {
    const where = stillUses(b, q);
    if (!where) continue;
    const doubt = Date.parse(a.note.created_at) < Date.parse(b.note.created_at) ? 'earlier'
      : EVIDENCE_BASE_SCORE[a.note.evidence_level] < EVIDENCE_BASE_SCORE[b.note.evidence_level] ? 'weaker'
      : where === 'here' && spans(a.note, b.note) ? null : 'narrower';
    return { quit: a.note, use: b.note, what: q.what, doubt };
  }
  return null;
}

// 换过去又换回来的，两条都说不再用对方：以分得出新旧的那一面为准
function clash<T extends Note>(a: Reading<T>, b: Reading<T>): Conflict<T> | null {
  const ways = [oneWay(a, b), oneWay(b, a)].filter((c) => c !== null);
  const found = ways.find((c) => c.doubt === null) ?? ways[0];
  return found && sameScope(a.note, b.note) ? found : null;
}

/** 新的说法点名换掉了的旧条目 */
export function outdatedBy<T>(conflicts: Conflict<T>[]): Set<T> {
  return new Set(conflicts.filter((c) => c.doubt === null).map((c) => c.use));
}

/** 说法相反的，一对只报一次。agreed 里是本人说过“都留着”的 */
export function conflictsIn<T extends Note>(notes: T[], agreed: ReadonlySet<string> = new Set()): Conflict<T>[] {
  const all = notes.map((n) => read(n));
  return all.flatMap((a, i) => (a.quits.length ? all : []).flatMap((b, j) => {
    if (i === j || (b.quits.length && j < i)) return [];
    const c = clash(a, b);
    return c && !agreed.has(pairKey(a.note, b.note)) ? [c] : [];
  }));
}

/** 这一条跟哪几条说法相反 */
export function clashesWith<T extends Note>(note: T, others: T[]): Conflict<T>[] {
  const a = read(note);
  return others.flatMap((o) => clash(a, read(o)) ?? []);
}

// ---------- 可能在说同一件事 ----------

// 用成对的例子量过：过这条线的，同一个意思的都在里面；但“看着像、其实两回事”的也有不少在里面。
// 所以它只能用来提醒，不能用来动手。
const MIN_LIKENESS = 0.3;
const MIN_SHARED = 2;

/** 说的可能是同一件事的，最像的在前，一条最多出现一次 */
export function alikeIn<T extends Note>(notes: T[], skip: ReadonlySet<string> = new Set()): [T, T][] {
  const words = notes.map((n) => wordsOf(n.summary));
  const heft = words.map(weigh);
  const seen = new Map<string, number[]>();
  const found: { i: number; j: number; likeness: number }[] = [];
  words.forEach((mine, j) => {
    const common = new Map<number, number>();
    for (const w of mine) {
      const earlier = seen.get(w) ?? [];
      for (const i of earlier) common.set(i, (common.get(i) ?? 0) + weightOf(w));
      seen.set(w, [...earlier, j]);
    }
    for (const [i, points] of common) {
      const likeness = (2 * points) / (heft[i]! + heft[j]!);
      if (points < MIN_SHARED || likeness < MIN_LIKENESS || !sameScope(notes[i]!, notes[j]!) || skip.has(pairKey(notes[i]!, notes[j]!))) continue;
      found.push({ i, j, likeness });
    }
  });
  const taken = new Set<number>();
  return found
    .sort((x, y) => y.likeness - x.likeness || x.i - y.i || x.j - y.j)
    .flatMap(({ i, j }): [T, T][] => {
      if (taken.has(i) || taken.has(j)) return [];
      taken.add(i).add(j);
      return [[notes[i]!, notes[j]!]];
    });
}
