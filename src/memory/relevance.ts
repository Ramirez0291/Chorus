import { extractQueryTokens } from './cjk-tokenizer.js';

// 交接包带哪几条记忆：先看是不是这个项目的，再看说的是不是一回事。
// 只数共同的词，不看信任分——信任分高只说明这条可信，不说明它有用。

/** 一个任务在讲什么、属于哪个项目 */
export interface Topic {
  title: string;
  goal: string;
  /** 仓库的叫法，可能不止一个；不知道就留空 */
  projects: string[];
}

interface Note {
  summary: string;
  content: string;
  tags: string[];
  project: string;
}

// 够不够格的线，用标注过的任务量出来的：再低会混进只碰巧撞上一两个字的，再高会漏掉该带的
const MIN_POINTS = 3;
const MIN_SHARE_OF_BEST = 0.4;

const FILLER = new Set(
  ('a an and are as at be by can do does for from has have how if in into is it its no not of on only or so than that ' +
    'the then they this to use was were what when where which while will with without').split(' '),
);

export function wordsOf(text: string): Set<string> {
  return new Set(extractQueryTokens(text).filter((w) => !FILLER.has(w)));
}

/** 中文按双字切，一个词常常就是一个双字；英文一个词顶两个；光是数字说明不了什么 */
export function weightOf(word: string): number {
  if (/^\d+$/.test(word)) return 0.5;
  return /^[a-z0-9]+$/.test(word) ? 2 : 1;
}

/** 共同的词加起来有多重：在任务标题里的算双倍，只在记忆正文里出现的算一半 */
function scorer(topic: Topic): (note: Note) => number {
  const title = wordsOf(topic.title);
  const all = wordsOf(`${topic.title}\n${topic.goal}`);
  return (note) => {
    const head = wordsOf([note.summary, ...note.tags].join('\n'));
    const body = wordsOf(note.content);
    let points = 0;
    for (const w of all) {
      const where = head.has(w) ? 1 : body.has(w) ? 0.5 : 0;
      points += weightOf(w) * where * (title.has(w) ? 2 : 1);
    }
    return points;
  };
}

const EVERYWHERE = new Set(['', '通用', '全局', '所有项目', 'general', 'global', 'common', 'all', '*']);

function nameParts(name: string): string[] {
  const base = name.normalize('NFKC').toLowerCase().split(/[\\/]+/).filter(Boolean).pop() ?? '';
  return base.match(/[a-z0-9]+|[^\x00-\x7f]+/g) ?? [];
}

/** 记忆里的项目名是各家模型自己填的：可能是目录名、全路径，也可能多写一截（shop 和 rakuten-shop） */
export function sameProject(a: string, b: string): boolean {
  const [x, y] = [nameParts(a), nameParts(b)];
  const within = (p: string[], q: string[]) => p.length > 0 && p.every((part) => q.includes(part));
  return within(x, y) || within(y, x);
}

/** 对哪个项目都成立的条目 */
export function isGeneral(project: string): boolean {
  return EVERYWHERE.has(project.trim().toLowerCase());
}

function inScope<T extends Note>(topic: Topic, notes: T[]): T[] {
  const ours = (n: T) => !isGeneral(n.project) && topic.projects.some((p) => sameProject(n.project, p));
  // 不知道是哪个仓库，或者库里没有一条记在它名下（多半是名字对不上）：按项目筛会把该带的也筛掉，只靠相关度把关
  if (!notes.some(ours)) return notes;
  const text = `${topic.title}\n${topic.goal}`.normalize('NFKC').toLowerCase();
  const words = wordsOf(text);
  const named = (n: T) => nameParts(n.project).every((p) => words.has(p) || (!/^[a-z0-9]+$/.test(p) && text.includes(p)));
  return notes.filter((n) => isGeneral(n.project) || ours(n) || named(n));
}

/** 从候选里挑出跟任务相关的，最相关的在前；宁可一条不带，也不凑数 */
export function pickRelevant<T extends Note>(topic: Topic, notes: T[], limit: number): T[] {
  const score = scorer(topic);
  const rated = inScope(topic, notes)
    .map((note) => ({ note, points: score(note) }))
    .filter((r) => r.points >= MIN_POINTS)
    .sort((a, b) => b.points - a.points);
  const floor = (rated[0]?.points ?? 0) * MIN_SHARE_OF_BEST;
  return rated.filter((r) => r.points >= floor).slice(0, limit).map((r) => r.note);
}
