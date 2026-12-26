// 「改动」视图：每行一个文件，每列一处还没合并的改动。数据契约见 src/flow/types.ts 的 ProjectChanges。
// 分支名、路径、会话标题都是不可信文本：只走 textContent。
(() => {
'use strict';

const host = window.chrome?.webview;
const post = (action) => { try { host?.postMessage({ type: 'changes', action }); } catch { /* 宿主正在关闭 */ } };
const arr = (v) => (Array.isArray(v) ? v : []);
const clean = (s) => String(s ?? '').replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]+/g, ' ').trim();
/** 造 DOM 节点；字符串子节点一律成为文本节点 */
function el(tag, cls, ...kids) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  e.append(...kids.filter((x) => x != null && x !== '' && x !== false));
  return e;
}
function button(cls, text, act, title = '') {
  const b = el('button', cls, text);
  b.type = 'button';
  b.title = title;
  b.addEventListener('click', act);
  return b;
}

const KIND = { checkout: '工作树', branch: '本地分支', remote: '远端分支' };
const VENDOR = { claude: 'Claude', codex: 'Codex', agy: 'Antigravity' };
const VERDICT = {
  unresolved: ['冲突还没解决', 'bad'], conflict: ['会冲突', 'bad'], windows: ['几个窗口都改过', 'warn'], unknown: ['没能预检', 'warn'],
  clean: ['能自动合并', ''], same: ['内容一样', ''],
};

function ago(at) {
  const minutes = Math.floor((Date.now() - at) / 60e3);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes}\u00a0分钟前`;
  return minutes < 1440 ? `${Math.floor(minutes / 60)}\u00a0小时前` : `${Math.floor(minutes / 1440)}\u00a0天前`;
}
/** 相对时间。数据没变时只更新这些字，不重画表格 */
function time(at, suffix = '') {
  if (!at) return null;
  const e = el('time', '', ago(at) + suffix);
  e.dataset.at = at;
  e.dataset.suffix = suffix;
  return e;
}

// ───────────────────────── 骨架 ─────────────────────────
let data = null, drawn = '', filter = 'all', problem = '', fetching = false;
const tabs = { all: button('', '全部', () => setFilter('all')), overlap: button('', '有重叠', () => setFilter('overlap'), '不止一处在改的文件') };
const seg = el('div', 'seg', tabs.all, tabs.overlap);
seg.setAttribute('role', 'group');
seg.setAttribute('aria-label', '筛选文件');
const summary = el('p', 'summary'), remote = el('span', 'sub');
const pull = button('tool', '拉取远端', () => post('fetch'), '执行一次 git fetch，更新远端分支的记录，不动你的文件。平时不会自动联网');
const alerts = el('ul', 'alerts'), scroller = el('div', 'scroller');
alerts.setAttribute('role', 'status');
scroller.tabIndex = 0;
const bar = el('header', '', seg, summary, remote, pull);
const root = el('section', '', bar, alerts, scroller);
root.id = 'changes';
root.setAttribute('aria-label', '没合并的改动');
document.body.append(root);

function setFilter(value) { filter = value; scroller.scrollTop = 0; render(); }

// ───────────────────────── 表格 ─────────────────────────
function draw() {
  const lines = arr(data.lines), files = arr(data.files);
  const base = clean(data.baseBranch) || '主干';
  const writers = new Map(arr(data.writers).map((w) => [w.key, w]));
  const place = new Map([['base', base], ...lines.map((line) => [line.id, line.isMain ? '主目录' : clean(line.name)])]);
  const about = (w) => `${w.source === 'commit' ? '提交署名' : VENDOR[w.vendor]}：${clean(w.label)}${w.active ? '（在用）' : ''}`;

  /** 是谁改的：厂商色的圆点加窗口的第一句话；空心圆点是提交署名 */
  function who(keys, max, live) {
    const list = keys.map((key) => writers.get(key)).filter(Boolean);
    const rows = list.slice(0, max).map((w) => {
      const row = el('div', `who ${w.vendor || ''}${w.source === 'commit' ? ' signed' : ''}${w.active ? ' on' : ''}`, el('i'), el('span', '', clean(w.label)), live && w.active && el('b', '', '在用'));
      row.title = about(w);
      return row;
    });
    if (list.length > max) rows.push(el('div', 'sub', `一共 ${list.length} 个窗口`));
    return rows;
  }
  function head(line) {
    const th = el('th', '',
      el('div', 'sub', line.isMain ? '主目录' : KIND[line.kind], line.lastAt && ' · ', time(line.lastAt)),
      el('div', 'name', clean(line.name)),
      el('div', 'sub', [line.commits && `${line.commits}\u00a0个提交`, line.uncommitted && `${line.uncommitted}\u00a0个没提交`].filter(Boolean).join('，')),
      ...who(arr(line.writers), 2, true));
    th.scope = 'col';
    th.title = [clean(line.name), clean(line.directory), ...arr(line.writers).map((key) => writers.get(key)).filter(Boolean).map(about)].filter(Boolean).join('\n');
    return th;
  }
  function cellOf(cell, line, hit) {
    if (!cell) return el('td');
    const mark = { added: '新增', deleted: '删除' }[cell.change];
    const counts = cell.insertions == null ? (mark ? '' : '改了')
      : [cell.insertions && `+${cell.insertions}`, cell.deletions && `−${cell.deletions}`].filter(Boolean).join(' ') || '+0';
    const td = el('td', hit ? 'hit' : '',
      el('div', '', mark && el('span', 'sub', mark + ' '), counts, cell.uncommitted && line.commits > 0 && el('span', 'sub', ' 没提交')),
      // 这一列只有一个窗口时，表头已经写了是谁
      ...(cell.writers.length ? (line.writers.length > 1 ? who(cell.writers, 2) : []) : [el('div', 'who none', el('i'), el('span', '', '来源不明'))]));
    td.title = [cell.at && `改于 ${ago(cell.at)}`, ...(cell.writers.length ? cell.writers.map((key) => writers.get(key)).filter(Boolean).map(about) : ['没有窗口留下记录，多半是命令或脚本改的'])]
      .filter(Boolean).join('\n');
    return td;
  }
  function verdictOf(file) {
    const [text, tone] = VERDICT[file.verdict] || ['', ''];
    const pairs = arr(file.overlaps).filter((o) => o.result === file.verdict).map((o) => o.lines.map((id) => place.get(id)).join(' 和 '));
    const windows = Math.max(0, ...file.cells.filter((cell) => cell.uncommitted).map((cell) => cell.writers.length));
    const td = el('td', '', el('div', tone, file.verdict === 'windows' && windows > 1 ? `${windows} 个窗口都改过` : text),
      ...pairs.slice(0, 2).map((pair) => el('div', 'sub', pair)), pairs.length > 2 && el('div', 'sub', `一共 ${pairs.length} 对`));
    td.title = pairs.join('\n');
    return td;
  }

  const rows = files.filter((file) => filter === 'all' || file.verdict).map((file) => {
    const cut = file.path.lastIndexOf('/');
    const name = el('th', '', el('div', '', clean(file.path.slice(cut + 1))), cut > 0 && el('div', 'sub', clean(file.path.slice(0, cut))));
    name.scope = 'row';
    name.title = clean(file.path);
    const clash = new Set(arr(file.overlaps).filter((o) => o.result === 'conflict').flatMap((o) => o.lines));
    return el('tr', (VERDICT[file.verdict] || ['', ''])[1], name,
      ...lines.map((line) => cellOf(file.cells.find((cell) => cell.lineId === line.id), line, clash.has(line.id))), verdictOf(file));
  });
  const file = el('th', '', el('div', 'sub', '文件')), end = el('th', '', el('div', 'sub', '合起来'));
  file.scope = end.scope = 'col';
  const table = el('table', '', el('thead', '', el('tr', '', file, ...lines.map(head), end)), el('tbody', '', ...rows));
  const rest = data.totalFiles - files.length;
  return [table,
    !rows.length && el('p', 'foot', '没有哪个文件是两处都在改的。'),
    filter === 'all' && rest > 0 && el('p', 'foot', `另有 ${rest} 个文件没列，要紧的都在上面。`),
    notes()];
}
function notes() {
  const list = arr(data.notes);
  return list.length > 0 && el('div', 'foot', el('h2', '', '没列出来的分支'), ...list.map((note) => el('p', '', clean(note))));
}

/** 没有表格可画的时候说清楚为什么 */
function blank() {
  if (!data) return problem ? ['没能读取改动', problem] : ['正在读取改动…', '头一次要读完最近的会话记录，可能要半分钟。'];
  if (!data.project?.isGitRepo) return ['这里不在 Git 仓库里', '「改动」靠 Git 来比较，这个目录看不了。'];
  if (!arr(data.lines).length) {
    const skipped = arr(data.skipped).length;
    return ['没有待合并的改动', `工作目录是干净的，${skipped ? `有 ${skipped} 条分支没列，原因在下面` : `分支也都进了 ${clean(data.baseBranch) || '主干'}`}。`];
  }
  return null;
}

function render() {
  const next = JSON.stringify([{ ...data, generatedAt: 0 }, filter, problem, fetching]);
  if (next === drawn) {
    for (const e of root.querySelectorAll('time')) e.textContent = ago(Number(e.dataset.at)) + e.dataset.suffix;
    return;
  }
  // 正在选中文字准备复制，先别换掉
  const picked = getSelection();
  if (picked && !picked.isCollapsed && scroller.contains(picked.anchorNode)) return;
  drawn = next;

  const files = arr(data?.files), empty = blank();
  const count = (...kinds) => files.filter((file) => kinds.includes(file.verdict)).length;
  const bad = count('conflict', 'unresolved'), windows = count('windows');
  for (const [key, tab] of Object.entries(tabs)) tab.setAttribute('aria-pressed', String(filter === key));
  tabs.all.textContent = `全部 ${data?.totalFiles ?? 0}`;
  tabs.overlap.textContent = `有重叠 ${files.filter((file) => file.verdict).length}`;
  seg.hidden = summary.hidden = Boolean(empty);
  summary.replaceChildren(...(bad || windows ? [bad && el('span', 'bad', `${bad} 个会冲突`), windows && el('span', 'warn', `${windows} 个有几个窗口都改过`)].filter(Boolean) : [el('span', 'sub', '没有会冲突的')]));
  const remotes = arr(data?.remotes).length > 0;
  remote.replaceChildren(...(remotes ? [data.fetchedAt ? time(data.fetchedAt, '拉取') : '没有拉取记录'] : []));
  if (remotes) remote.prepend('远端分支：');
  pull.hidden = !remotes || !host;
  // 里面什么都没有时，不留一条空栏
  bar.hidden = Boolean(data && empty && !remotes);
  pull.disabled = fetching;
  pull.textContent = fetching ? '正在拉取…' : '拉取远端';
  alerts.replaceChildren(...[data && problem, ...arr(data?.warnings).map(clean)].filter(Boolean).map((text) => el('li', '', text)));

  const { scrollTop, scrollLeft } = scroller;
  scroller.replaceChildren(...(empty ? [el('div', 'blank', el('strong', '', empty[0]), el('p', '', empty[1])), data?.project?.isGitRepo && notes()] : draw()).filter(Boolean));
  Object.assign(scroller, { scrollTop, scrollLeft });
  fit();
}
/** 列多到要横着滚时，给钉住的两列加条边线 */
function fit() { scroller.classList.toggle('wide', scroller.scrollWidth > scroller.clientWidth); }
new ResizeObserver(fit).observe(scroller);
document.addEventListener('selectionchange', () => { if (drawn && getSelection()?.isCollapsed) render(); });

// ───────────────────────── 宿主推来的消息 ─────────────────────────
function onMessage(message) {
  if (message?.type === 'changes') data = message.data && typeof message.data === 'object' ? message.data : null;
  else if (message?.type === 'changesState') { problem = clean(message.problem); fetching = message.fetching === true; }
  else return;
  render();
}
host?.addEventListener?.('message', (ev) => onMessage(ev.data));
// 调试入口只认本窗口自己发的消息
addEventListener('message', (ev) => { if (ev.source === window) onMessage(ev.data); });
render();
})();
