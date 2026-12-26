import { isGeneral, sameProject } from './relevance.js';
import type { MemoryRecord } from './schema.js';

// 两条记忆之间是什么关系。只比文字，不碰文件。

export type Comparable = Pick<MemoryRecord, 'zone' | 'project' | 'summary' | 'content'>;

/** 大小写、全半角、空白和句尾标点不算差别 */
function plain(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim().replace(/[\s.。!;,、]+$/u, '');
}

/** 可能管着同一件事：同一个分区，项目对得上，或者有一条对哪个项目都成立 */
export function sameScope(a: Comparable, b: Comparable): boolean {
  return a.zone === b.zone && (isGeneral(a.project) || isGeneral(b.project) || sameProject(a.project, b.project));
}

/** 后写的这条，是不是把已有的那条又说了一遍 */
export function repeats(next: Comparable, old: Comparable): boolean {
  if (!sameScope(next, old) || plain(next.summary) !== plain(old.summary)) return false;
  // 没有自己的正文，就是只重复了那句话
  return plain(next.content) === plain(old.content) || plain(next.content) === plain(next.summary);
}
