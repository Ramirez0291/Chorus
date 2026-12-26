import { styleText } from 'node:util';
import type { FlowChangeCell, FlowChangeFile, FlowOverlapResult, ProjectChanges } from './types.js';

// 「改动」的文字版：chorus changes 打印它，桌面端画不出网页时也显示它

const KIND = { checkout: '工作树', branch: '本地分支', remote: '远端分支' };
const VENDOR = { claude: 'Claude', codex: 'Codex', agy: 'Antigravity' };
/** 只有一处在改的文件默认列这么多 */
const QUIET_ROWS = 30;

/** 路径、分支名和会话标题都可能是别人写的，控制字符和改文字方向的字符会搅乱终端 */
export const plain = (text: string) => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '?');

const WIDE = /\p{Emoji_Presentation}|[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6\u{20000}-\u{3fffd}]/u;
/** 在终端里占几格。中日韩文字和表情占两格，叠在前一个字上的符号不占 */
const width = (text: string) => [...text].reduce((sum, char) => sum + (/\p{M}/u.test(char) ? 0 : WIDE.test(char) ? 2 : 1), 0);
const pad = (text: string, to: number) => text + ' '.repeat(Math.max(0, to - width(text)));

/** 按列对齐，最后一列不补空格 */
function align(rows: string[][]): string[] {
  const widths = rows.reduce<number[]>((max, row) => row.map((text, i) => Math.max(max[i] ?? 0, width(text))), []);
  return rows.map(row => row.map((text, i) => i === row.length - 1 ? text : pad(text, widths[i]!)).join('  ').trimEnd());
}

function ago(at: number | null, now: number): string {
  if (at === null) return '';
  const minutes = Math.floor((now - at) / 60_000);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  return minutes < 1440 ? `${Math.floor(minutes / 60)} 小时前` : `${Math.floor(minutes / 1440)} 天前`;
}

/** columns 是终端宽度，放得下就排成表格，放不下每个文件占两行 */
export function changesText(data: ProjectChanges, { columns = Infinity, all = false } = {}): string {
  const now = Date.parse(data.generatedAt);
  const base = plain(data.baseBranch ?? '主干');
  const fetched = ago(data.fetchedAt, now);
  const remote = !data.remotes.length ? [] : [fetched ? `远端分支是${/^\d/.test(fetched) ? ' ' : ''}${fetched}拉取的，加 --fetch 重新拉取` : '远端分支没有拉取记录，加 --fetch 拉取'];
  const foot = [...data.notes.length ? ['', '没列出来的分支', ...data.notes.map(line => '  ' + plain(line))] : [], '', ...remote, ...data.warnings.map(line => '注意：' + plain(line))];
  const head = `${plain(data.project.name)}：还没合进 ${base} 的改动`;
  if (!data.lines.length) return [head, '', `没有。工作目录是干净的，${data.skipped.length ? `有 ${data.skipped.length} 条分支没列，原因在下面` : `分支也都进了 ${base}`}。`, ...foot].join('\n').trimEnd();

  // 每处改动一个数字，每个窗口一个字母，表格里靠它们对上号
  const place = new Map(data.lines.map((line, i) => [line.id, String(i + 1)]));
  place.set('base', base);
  const writers = [...data.writers].sort((a, b) => b.lastAt - a.lastAt);
  const letter = new Map(writers.map((writer, i) => [writer.key, i < 26 ? String.fromCharCode(97 + i) : `w${i + 1}`]));
  const letters = (keys: string[]) => keys.map(key => letter.get(key)).join(',');

  const count = (verdict: FlowChangeFile['verdict']) => data.files.filter(file => file.verdict === verdict).length;
  const summary = [[count('unresolved'), '个冲突还没解决'], [count('conflict'), '个合并会冲突'], [count('windows'), '个有几个窗口都改过'], [count('unknown'), '个没能预检']]
    .filter(([n]) => n).map(([n, text]) => `${n} ${text}`);
  const top = [head, `${data.lines.length} 处，${data.totalFiles} 个文件${summary.length ? '。' + summary.join('，') : '，没有会冲突的'}`];

  const places = align(data.lines.map(line => [
    '  ' + place.get(line.id), line.isMain ? '主目录' : KIND[line.kind], plain(line.name),
    [line.commits && `${line.commits} 个提交`, line.uncommitted && `${line.uncommitted} 个没提交`].filter(Boolean).join('，'),
    ago(line.lastAt, now), letters(line.writers), line.isMain || !line.directory ? '' : plain(line.directory)]));
  const people = align(writers.map(writer => ['  ' + letter.get(writer.key), writer.source === 'commit' ? '提交署名' : VENDOR[writer.vendor!],
    plain(writer.label) + (writer.active ? '（在用）' : '')]));

  const cellText = (cell: FlowChangeCell | undefined) => {
    if (!cell) return '';
    const lines = cell.insertions === null || cell.deletions === null ? cell.change === 'modified' ? '改了' : ''
      : [cell.insertions && '+' + cell.insertions, cell.deletions && '-' + cell.deletions].filter(Boolean).join(' ') || '+0';
    return [cell.change === 'added' ? '新增' : cell.change === 'deleted' ? '删除' : '', lines].filter(Boolean).join(' ')
      + (cell.uncommitted ? '*' : '') + ' ' + (letters(cell.writers) || '?');
  };
  const pairs = (file: FlowChangeFile, result: FlowOverlapResult) => {
    const list = file.overlaps.filter(overlap => overlap.result === result).map(({ lines }) => lines.map(id => place.get(id)).join(' 和 '));
    return list.slice(0, 3).join('、') + (list.length > 3 ? ` 等 ${list.length} 对` : '');
  };
  const verdict = (file: FlowChangeFile) => {
    switch (file.verdict) {
      case 'unresolved': return '冲突还没解决';
      case 'conflict': return pairs(file, 'conflict') + ' 会冲突';
      case 'windows': return letters([...new Set(file.cells.filter(cell => cell.uncommitted && cell.writers.length > 1).flatMap(cell => cell.writers))]) + ' 都改过';
      case 'unknown': return pairs(file, 'unknown') + ' 没能预检';
      case 'clean': return '能自动合并';
      case 'same': return '内容一样';
      default: return '';
    }
  };
  const paint = (file: FlowChangeFile, text: string) => file.verdict === 'unresolved' || file.verdict === 'conflict' ? styleText('red', text)
    : file.verdict === 'windows' || file.verdict === 'unknown' ? styleText('yellow', text) : text;
  const mark = (file: FlowChangeFile) => file.verdict === 'unresolved' || file.verdict === 'conflict' ? '!' : file.verdict === 'windows' || file.verdict === 'unknown' ? '~' : ' ';

  // 要紧的排在前面，全列；只有一处在改的太多就先收起来
  const quiet = data.files.filter(file => file.verdict === null).length;
  const shown = all ? data.files : data.files.slice(0, data.files.length - Math.max(0, quiet - QUIET_ROWS));
  let rows = align([['  文件', ...data.lines.map(line => place.get(line.id)!), ''],
    ...shown.map(file => [`${mark(file)} ${plain(file.path)}`, ...data.lines.map(line => cellText(file.cells.find(cell => cell.lineId === line.id))), verdict(file)])]);
  if (rows.some(row => width(row) >= columns)) {
    rows = ['  文件', ...shown.map(file => [`${mark(file)} ${plain(file.path)}`,
      '    ' + [...file.cells.map(cell => `[${place.get(cell.lineId)}] ${cellText(cell)}`), verdict(file)].filter(Boolean).join('   ')].join('\n'))];
  }
  const table = rows.map((row, i) => i ? paint(shown[i - 1]!, row) : row);
  const cells = shown.flatMap(file => file.cells);
  const legend = [cells.some(cell => cell.uncommitted) && '* 没提交', cells.some(cell => !cell.writers.length) && '? 来源不明，多半是命令或脚本改的']
    .filter(Boolean).join('    ');
  const hidden = data.totalFiles - shown.length;
  const more = !hidden ? [] : [shown.length < data.files.length ? `  另有 ${hidden} 个文件只有一处在改，加 --all 列出来` : `  另有 ${hidden} 个文件没列`];
  return [...top, '', '改在哪', ...places, ...people.length ? ['', '谁改的', ...people] : [], '', ...table, ...more, ...legend ? ['', legend] : [], ...foot].join('\n').trimEnd();
}
