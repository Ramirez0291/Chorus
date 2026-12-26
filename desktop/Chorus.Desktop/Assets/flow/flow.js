// Chorus Flow 画布。数据契约见 src/flow/types.ts。
// 图里的标题、摘要、路径、证据全部是不可信文本：只走 textContent 或 fillText。
(() => {
'use strict';

// ───────────────────────── 常量与小工具 ─────────────────────────
const $ = (id) => document.getElementById(id);
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const lerp = (a, b, p) => a + (b - a) * p;
const ease = (p) => 1 - Math.pow(1 - p, 3);
const arr = (v) => (Array.isArray(v) ? v : []);
const num = (v) => (Number.isFinite(v) ? v : 0);
// 控制符会破坏单行排版，双向覆盖符能伪造文件名，一并剔掉
const clean = (s) => String(s ?? '').replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]+/g, ' ').trim();

const UI = '"Segoe UI Variable Text","Segoe UI","Microsoft YaHei UI",system-ui,sans-serif';
const MONO = '"Cascadia Mono",Consolas,"Microsoft YaHei UI",monospace';
const HEAD_W = 160, RULER_H = 28, MIN_K = 0.05, MAX_K = 4;
const AUTO_IN = 1.35, AUTO_OUT = 1.2; // 语义展开带滞回，避免在阈值附近来回跳
const BRIDGE_MS = 30 * 60e3, BRIDGE_PX = 56, WAVE_SPAN = 380;
const DIM = 0.14;

const VENDOR = { claude: 'Claude Code', codex: 'Codex', agy: 'Antigravity' };
const ACTOR = { ...VENDOR, human: '人类', chorus: 'Chorus', git: 'Git' };
const KIND = {
  human_turn: '人类发话', human_approval: '人类审批', human_contract: '硬约束', human_git_action: '人工 Git 操作',
  session_turn: '会话回合', subagent: '子代理', burst_wave: '扇出波次', chorus_dispatch: '跨厂商派遣',
  board_entry: '布告板', memory_item: '记忆', artifact: '产出文件', git_commit: 'Git 提交',
};
const EDGE = {
  human_trigger: '人类触发', spawn: '派生', return: '返回', wait_absorb: '等待吸收', agent_message: '代理互聊',
  chorus_dispatch: '派遣交接', chorus_return: '派遣返回', stale_fenced: '诈尸拦截', board_post: '布告', board_handoff: '布告交接',
  memory_write: '写入记忆', memory_read: '读取记忆', file_write: '写文件', file_shared: '共享文件', file_to_commit: '文件进提交',
  git_parent: 'Git 父子', git_merge: 'Git 合并', wave_fanout: '波次扇出', wave_fanin: '波次汇入',
};
const STATUS = {
  ok: '正常', running: '运行中', waiting: '等待中', failed: '失败', abandoned: '已放弃', fenced: '已拦截',
  pending: '待审批', unmerged: '待合并', uncommitted: '未提交',
};
const ART_STATUS = { merged: '已合入', in_worktree: 'worktree 待合', uncommitted: '未提交', superseded: '已改回或删掉', artifact_only: '仅产物' };
const CONF = { exact: '确证', strong: '强关联', inferred: '推断' };
const PATTERN = { deepsearch: 'DeepSearch', swarm: 'Swarm', parallel_subagents: '并行子代理', cross_vendor_fanout: '跨厂商扇出' };
const DASH = { exact: [], strong: [6, 4], inferred: [1.5, 4] };
const HUMAN = new Set(['human_turn', 'human_approval', 'human_contract', 'human_git_action']);
const LIVE = new Set(['running', 'waiting', 'pending']);
const BAD = new Set(['failed', 'abandoned', 'fenced']);
const LANE_RANK = { human: 0, session: 1, artifacts: 2, git: 3 };
const DRAW_RANK = { subagent: 0, chorus_dispatch: 1, session_turn: 2, board_entry: 3, memory_item: 3, artifact: 4, git_commit: 5, burst_wave: 6 };

const pad = (n) => String(n).padStart(2, '0');
const hm = (t) => { const d = new Date(t); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const hms = (t) => `${hm(t)}:${pad(new Date(t).getSeconds())}`;
const md = (t) => { const d = new Date(t); return `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
function fmtDur(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const s = ms / 1000;
  if (s < 60) return `${s < 10 ? s.toFixed(1) : Math.round(s)}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m${pad(Math.floor(s % 60))}s`;
  if (s < 86400) { const m = Math.floor((s % 3600) / 60); return `${Math.floor(s / 3600)}h${m ? `${pad(m)}m` : ''}`; }
  return `${Math.floor(s / 86400)}d${Math.floor((s % 86400) / 3600)}h`;
}
function fmtNum(n) {
  n = num(n);
  if (n < 1000) return String(Math.round(n));
  if (n < 1e6) return `${(n / 1e3).toFixed(n < 1e4 ? 1 : 0)}k`;
  return `${(n / 1e6).toFixed(1)}M`;
}
function cacheRate(n) {
  const c = num(n.cachedInputTokens), i = num(n.inputTokens);
  if (!c) return null;
  return Math.round((c / (i >= c ? i : i + c)) * 100); // 有的厂商 input 已含缓存，有的不含
}
const baseName = (p) => clean(p).split(/[\\/]/).pop();

/** 造 DOM 节点；字符串子节点一律成为文本节点 */
function el(tag, props, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') e.className = v;
    else if (k === 'color') e.style.setProperty('--c', v);
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else e.setAttribute(k, v === true ? '' : v);
  }
  e.append(...kids.filter((x) => x != null && x !== ''));
  return e;
}
// 命名空间从页面现有图标取，代码里就不必出现任何网址
const SVG_NS = document.querySelector('svg').namespaceURI;
function svgEl(tag, attrs) {
  const e = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs || {})) e.setAttribute(k, v);
  return e;
}

// ───────────────────────── 宿主通信 ─────────────────────────
const host = window.chrome?.webview;
const hasHost = typeof host?.postMessage === 'function';
function postHost(msg) { if (hasHost) { try { host.postMessage(msg); } catch { /* 宿主正在关闭 */ } } }

// ───────────────────────── 状态 ─────────────────────────
const cv = $('cv'), cx = cv.getContext('2d');
let c = cx;            // 当前绘制目标；导出 SVG 时临时换成 SvgCtx
let textK = 1;         // 当前坐标系的缩放，用来判断字是否小到不必画
let W = 1, H = 1, dpr = 1;
let P = {};            // 当前主题色
let raw = null, M = null;
let scale = null;
const view = { x: HEAD_W + 30, y: RULER_H + 20, k: 1 };
const S = {
  lens: 'vendor', timeMode: 'compressed',
  layers: { memory: true, shared: true, weak: true, pruned: true },
  hiddenVendors: new Set(), expanded: new Map(), auto: false,
  sel: null, rel: null, mix: 0, hover: null, hoverEdge: null,
  funnel: null, funnelWeight: 'returnChars', pendingFocus: null,
};
const R = { on: false, playing: false, t: 0, speed: 1, events: [] };
let layoutAnim = null, viewAnim = null, zoom = null, inertia = null;
let raf = 0, dirty = true, lastT = 0, lastDraw = 0, liveVisible = false;
const reduced = matchMedia('(prefers-reduced-motion: reduce)');

// ───────────────────────── 模型 ─────────────────────────
function buildModel(g) {
  const m = { g, lanes: [], lane: new Map(), V: new Map(), list: [], waves: new Map(), waveByNode: new Map(), member: new Map(), pruned: new Set(), out: new Map(), in: new Map(), edges: [], draw: [], maxTok: 1, maxAt: 0, minAt: 0 };
  const nodes = arr(g.nodes).filter((n) => n && typeof n.id === 'string' && Number.isFinite(n.at));
  let lo = Infinity, hi = -Infinity;
  for (const n of nodes) { lo = Math.min(lo, n.at); hi = Math.max(hi, n.at, num(n.endAt), num(n.absorbAt)); }
  m.minAt = lo; m.maxAt = Math.max(hi, num(g.timeRange?.maxAt));

  for (const l of arr(g.lanes)) if (l && typeof l.id === 'string' && !m.lane.has(l.id)) addLane(l);
  function addLane(l) {
    const L = { l, id: l.id, kind: l.kind in LANE_RANK ? l.kind : 'session', vs: [], y: 0, h: 0, rail: 0, x0: 0, x1: 0, subs: 0 };
    m.lane.set(L.id, L); m.lanes.push(L); return L;
  }
  // 泳道缺失或种类对不上时按节点类型改投，没有就补一条，保证节点不丢也不会画错形状
  function laneFor(n) {
    const hit = m.lane.get(n.laneId);
    const kind = HUMAN.has(n.kind) ? 'human' : n.kind === 'git_commit' ? 'git' : n.kind === 'artifact' ? 'artifacts' : 'session';
    if (hit && (hit.kind === kind || n.kind === 'board_entry' || n.kind === 'memory_item')) return hit;
    if (kind !== 'session') { const same = m.lanes.find((x) => x.kind === kind); if (same) return same; }
    const id = kind === 'session' && n.laneId && !hit ? String(n.laneId) : `?${kind}`;
    const label = { human: '人类介入', session: '未归属会话', artifacts: '产出文件', git: 'Git' }[kind];
    return m.lane.get(id) || addLane({ id, kind, label, actor: n.actor, vendor: n.vendor, order: 1e6 });
  }

  for (const w of arr(g.waves)) {
    if (!w || typeof w.id !== 'string') continue;
    m.waves.set(w.id, w);
    if (!nodes.some((n) => n.id === w.nodeId) && Number.isFinite(w.startedAt)) {
      nodes.push({ id: w.nodeId, kind: 'burst_wave', laneId: w.laneId, actor: 'chorus', label: clean(w.label), status: w.runningCount > 0 ? 'running' : 'ok', at: w.startedAt, endAt: w.endedAt, tokens: w.totalTokens, waveId: w.id });
    }
    m.waveByNode.set(w.nodeId, w);
    for (const x of arr(w.members)) { m.member.set(x.nodeId, w); if (x.isPruned) m.pruned.add(x.nodeId); }
    for (const id of arr(w.prunedIds)) m.pruned.add(id);
  }

  for (const n of nodes) {
    if (m.V.has(n.id)) continue;
    const L = laneFor(n);
    if (n.waveId && m.waves.has(n.waveId) && n.kind !== 'burst_wave' && !m.member.has(n.id)) m.member.set(n.id, m.waves.get(n.waveId));
    if (n.status === 'abandoned' || n.status === 'fenced') m.pruned.add(n.id);
    const v = { n, id: n.id, lane: L, x: 0, y: 0, w: 0, h: 0, vis: true, mini: false, fresh: true };
    m.V.set(n.id, v); m.list.push(v); L.vs.push(v);
    if (n.kind === 'subagent') L.subs++;
    if (n.kind !== 'burst_wave') m.maxTok = Math.max(m.maxTok, num(n.tokens));
  }
  m.list.sort((a, b) => (DRAW_RANK[a.n.kind] ?? 3) - (DRAW_RANK[b.n.kind] ?? 3) || a.n.at - b.n.at);
  m.lanes.sort((a, b) => LANE_RANK[a.kind] - LANE_RANK[b.kind] || num(a.l.order) - num(b.l.order));
  for (const L of m.lanes) L.vs.sort((a, b) => a.n.at - b.n.at || num(a.n.depth) - num(b.n.depth));

  const seen = new Set();
  const maxW = { c: 1, t: 1, l: 1 };
  for (const e of arr(g.edges)) {
    if (!e || seen.has(e.id) || !m.V.has(e.from) || !m.V.has(e.to)) continue;
    seen.add(e.id);
    let { from, to } = e;
    // Git 边的方向各家写法不一，统一成从旧到新
    if ((e.kind === 'git_parent' || e.kind === 'git_merge') && m.V.get(from).n.at > m.V.get(to).n.at) [from, to] = [to, from];
    const E = { e, from, to, conf: e.confidence in CONF ? e.confidence : 'inferred' };
    m.edges.push(E);
    (m.out.get(from) || m.out.set(from, []).get(from)).push(to);
    (m.in.get(to) || m.in.set(to, []).get(to)).push(from);
    maxW.c = Math.max(maxW.c, num(e.weightChars)); maxW.t = Math.max(maxW.t, num(e.weightTokens)); maxW.l = Math.max(maxW.l, num(e.weightLines));
  }
  for (const E of m.edges) E.weight = Math.max(num(E.e.weightChars) / maxW.c, num(E.e.weightTokens) / maxW.t, num(E.e.weightLines) / maxW.l);

  // 未合入分支的末端提示
  m.unmerged = new Map();
  const bySha = new Map(nodes.filter((n) => n.kind === 'git_commit' && n.commitSha).map((n) => [n.commitSha, n.id]));
  for (const b of arr(g.gitBranches)) {
    if (!b || b.isBase || b.mergedIntoBase || b.aheadOfBase === 0) continue;
    const tip = bySha.get(b.headSha) || m.list.filter((v) => v.n.kind === 'git_commit' && v.n.branch === b.name).pop()?.id;
    if (tip) m.unmerged.set(tip, clean(b.name));
  }
  for (const v of m.list) if (v.n.kind === 'git_commit' && v.n.status === 'unmerged' && !m.unmerged.has(v.id) && !(m.out.get(v.id) || []).some((id) => m.V.get(id).n.kind === 'git_commit')) m.unmerged.set(v.id, clean(v.n.branch));
  return m;
}

const anomaly = (v) => {
  const n = v.n;
  return BAD.has(n.status) || n.status === 'unmerged' || n.status === 'pending' || n.gatesPassed === false || num(n.staleRejections) > 0 || M.unmerged.has(v.id);
};

function edgeLayer(E) {
  const k = E.e.kind;
  if (k === 'memory_write' || k === 'memory_read') return 'memory';
  if (k === 'file_shared') return 'shared';
  return E.conf === 'inferred' || E.e.optional ? 'weak' : null;
}
/** 图层默认值：某类边若全被后端标成 optional，就默认关 */
function defaultLayers() {
  for (const key of ['memory', 'shared', 'weak']) {
    const es = M.edges.filter((E) => edgeLayer(E) === key);
    S.layers[key] = !es.length || es.some((E) => !E.e.optional);
  }
  S.layers.pruned = true;
  syncLayerInputs();
}

// ───────────────────────── 时间轴 ─────────────────────────
function buildScale(vs) {
  const mode = S.timeMode;
  const set = new Set();
  for (const { n } of vs) {
    set.add(n.at);
    if (mode !== 'topo') { if (num(n.endAt) > n.at) set.add(n.endAt); if (num(n.absorbAt) > n.at) set.add(n.absorbAt); }
    if (n.status === 'running' && !n.endAt) set.add(M.maxAt);
  }
  let ts = [...set].sort((a, b) => a - b);
  if (!ts.length) ts = [0];
  let xs = [0];
  const bridges = [];

  if (mode === 'linear') {
    const span = ts[ts.length - 1] - ts[0];
    const total = clamp((span / 60e3) * 10, 1600, 24000);
    ts = span > 0 ? [ts[0], ts[ts.length - 1]] : [ts[0]];
    if (span > 0) xs = [0, total];
  } else {
    const gaps = ts.slice(1).map((t, i) => t - ts[i]);
    let thr = BRIDGE_MS;
    if (mode === 'compressed') while (gaps.filter((g) => g > thr).length > 60) thr *= 2;
    const isBridge = (g) => mode === 'compressed' && g > thr;
    const base = gaps.map((g) => (mode === 'topo' ? 64 : isBridge(g) ? BRIDGE_PX : 15 * Math.log1p(g / 3000)));
    if (mode === 'compressed') {
      // 事件很多时整体收一收，免得总宽失控
      const sum = base.reduce((a, b) => a + b, 0), cap = Math.max(1600, 420 * Math.sqrt(ts.length));
      if (sum > cap) for (let i = 0; i < base.length; i++) if (!isBridge(gaps[i])) base[i] *= cap / sum;
    }
    // 同泳道主节点的最小间距 + 波次丝带的最小跨度，一次前向松弛解决
    const starts = new Map(), spans = new Map();
    for (const v of vs) (starts.get(v.n.at) || starts.set(v.n.at, []).get(v.n.at)).push(v);
    for (const v of vs) {
      const w = M.waveByNode.get(v.id);
      if (!w) continue;
      const syn = M.V.get(w.synthesisNodeId);
      for (const t of [syn ? syn.n.at : 0, w.endedAt]) if (t > w.startedAt && set.has(t)) { spans.set(t, Math.min(spans.get(t) ?? Infinity, v.n.at)); break; }
    }
    const sep = (v) => (v.n.kind === 'session_turn' ? 62 : v.n.kind === 'git_commit' ? 54 : HUMAN.has(v.n.kind) ? 46 : 0);
    const last = new Map(), xOf = new Map();
    for (let i = 0; i < ts.length; i++) {
      const t = ts[i];
      let x = i ? xs[i - 1] + base[i - 1] : 0;
      const here = starts.get(t) || [];
      for (const v of here) { const need = sep(v); if (need && last.has(v.lane.id)) x = Math.max(x, last.get(v.lane.id) + need); }
      if (spans.has(t) && xOf.has(spans.get(t))) x = Math.max(x, xOf.get(spans.get(t)) + WAVE_SPAN);
      const count = new Map();
      for (const v of here) if (sep(v)) { const j = count.get(v.lane.id) || 0; last.set(v.lane.id, x + j * sep(v)); count.set(v.lane.id, j + 1); }
      xs[i] = x; xOf.set(t, x);
      if (i && isBridge(gaps[i - 1])) bridges.push({ x0: xs[i - 1], x1: x, ms: gaps[i - 1] });
    }
    if (mode === 'topo' && M.maxAt > ts[ts.length - 1]) { xs.push(xs[xs.length - 1] + 64); ts.push(M.maxAt); }
  }
  const interp = (from, to, v) => {
    const n = from.length - 1;
    if (v <= from[0] || n === 0) return to[0];
    if (v >= from[n]) return to[n];
    let a = 0, b = n;
    while (b - a > 1) { const mid = (a + b) >> 1; if (from[mid] <= v) a = mid; else b = mid; }
    const d = from[b] - from[a];
    return d > 0 ? to[a] + ((to[b] - to[a]) * (v - from[a])) / d : to[a];
  };
  return { x: (t) => interp(ts, xs, t), t: (x) => interp(xs, ts, x), max: xs[xs.length - 1], bridges };
}

// ───────────────────────── 布局 ─────────────────────────
const isOpen = (L) => (S.expanded.has(L.id) ? S.expanded.get(L.id) : S.auto);

function packRow(rows, x0, x1, min = 0, gap = 10) {
  let r = min;
  while (r < rows.length && rows[r] + gap > x0) r++;
  while (rows.length < r) rows.push(-Infinity);
  rows[r] = x1;
  return r;
}

const V_KEYS = ['x', 'y', 'w', 'h', 'xa', 'xe'], L_KEYS = ['y', 'h', 'rail', 'x0', 'x1'];

/**
 * 重算全部几何。opts.anim 为真时从旧位置补间；opts.anchorY 指定屏幕纵坐标，布局变化时该处泳道不动。
 */
function layout(opts = {}) {
  if (!M) return;
  finishLayout();
  const before = opts.anim && !reduced.matches ? new Map() : null;
  if (before) {
    for (const v of M.list) if (v.vis && !v.fresh) before.set(v, V_KEYS.map((k) => v[k]));
    for (const L of M.lanes) before.set(L, L_KEYS.map((k) => L[k]));
  }
  let anchor = null;
  if (opts.anchorY != null) {
    const wy = (opts.anchorY - view.y) / view.k;
    const L = M.lanes.find((l) => l.vis && wy >= l.y && wy < l.y + l.h);
    if (L) anchor = { L, off: Math.min(wy - L.y, 60), sy: 0 };
    if (anchor) anchor.sy = view.y + (L.y + anchor.off) * view.k;
  }

  for (const L of M.lanes) L.vis = !(L.kind === 'session' && S.hiddenVendors.has(L.l.vendor)) && (L.vs.length > 0 || L.kind === 'session');
  for (const v of M.list) {
    const n = v.n, open = isOpen(v.lane);
    v.vis = v.lane.vis && !(n.vendor && S.hiddenVendors.has(n.vendor)) && !(M.pruned.has(v.id) && !S.layers.pruned);
    v.mini = n.kind === 'subagent' && !open;
    if (v.mini && M.member.has(v.id) && M.V.has(M.member.get(v.id).nodeId)) v.vis = false; // 收在波次丝带里
  }
  const vis = M.list.filter((v) => v.vis);
  scale = buildScale(vis);

  let y = 0;
  for (const L of M.lanes) {
    if (!L.vis) continue;
    L.y = y; L.rail = 0; L.h = 0;
    const vs = L.vs.filter((v) => v.vis);
    if (L.kind === 'human') placeHuman(L, vs);
    else if (L.kind === 'artifacts') placeArtifacts(L, vs);
    else if (L.kind === 'git') placeGit(L, vs);
    else placeSession(L, vs);
    y += L.h + 8;
  }
  M.height = y;
  M.width = scale.max;
  for (const v of vis) { M.width = Math.max(M.width, v.x + v.w, v.xe ?? 0); v.fresh = false; }
  buildDrawEdges();

  if (anchor && !before) view.y = anchor.sy - (anchor.L.y + anchor.off) * view.k;
  if (before) {
    const items = [];
    for (const [o, f] of before) {
      const keys = o.lane ? V_KEYS : L_KEYS;
      if (o.vis) items.push({ o, keys, f, t: keys.map((k) => o[k]) });
    }
    layoutAnim = { items, t0: performance.now(), dur: 280, anchor };
    stepLayout(layoutAnim.t0);
  }
  if (R.on) syncReplay();
  miniDirty = true;
  invalidate();
}
function finishLayout() { if (layoutAnim) { const a = layoutAnim; layoutAnim = null; for (const it of a.items) it.keys.forEach((k, i) => { it.o[k] = it.t[i]; }); } }
function stepLayout(now) {
  if (!layoutAnim) return false;
  const a = layoutAnim, p = ease(clamp((now - a.t0) / a.dur, 0, 1));
  for (const it of a.items) it.keys.forEach((k, i) => { const t = it.t[i], f = it.f[i]; it.o[k] = typeof t === 'number' && typeof f === 'number' ? lerp(f, t, p) : t; });
  if (a.anchor) view.y = a.anchor.sy - (a.anchor.L.y + a.anchor.off) * view.k;
  if (p >= 1) layoutAnim = null;
  return true;
}

function placeHuman(L, vs) {
  L.h = 66;
  let right = -Infinity;
  vs.forEach((v) => {
    v.w = 22; v.h = 22; v.y = L.y + 10;
    v.x = Math.max(scale.x(v.n.at) - 11, right + 10);
    right = v.x + v.w;
  });
  vs.forEach((v, i) => { v.room = (vs[i + 1]?.x ?? Infinity) - v.x - 4; });
}

const endOf = (n) => (n.endAt ? n.endAt : LIVE.has(n.status) && n.status === 'running' ? M.maxAt : n.at);

function placeSession(L, vs) {
  const rail = L.y + 42;
  L.rail = rail;
  const of = (k) => vs.filter((v) => v.n.kind === k);
  const special = new Set(['subagent', 'burst_wave', 'chorus_dispatch', 'board_entry', 'memory_item']);

  const turns = vs.filter((v) => !special.has(v.n.kind));
  let right = -Infinity;
  for (const v of turns) { v.h = 22; v.y = rail - 11; v.x = Math.max(scale.x(v.n.at), right + 8); right = v.x + 40; }
  turns.forEach((v, i) => {
    const room = (turns[i + 1]?.x ?? Infinity) - v.x - 8;
    v.w = clamp(Math.max(scale.x(endOf(v.n)) - v.x, Math.min(room, 132)), 34, Math.max(34, Math.min(room, 4000)));
  });

  right = -Infinity;
  for (const v of vs.filter((x) => x.n.kind === 'board_entry' || x.n.kind === 'memory_item')) {
    v.w = 16; v.h = 16; v.y = L.y + 7; v.x = Math.max(scale.x(v.n.at) - 8, right + 4); right = v.x + v.w;
  }

  let y = rail + 30;
  let rows = [];
  for (const v of of('chorus_dispatch')) {
    v.x = scale.x(v.n.at); v.h = 26;
    v.w = Math.max(scale.x(endOf(v.n)) - v.x, 180);
    v.xa = v.n.absorbAt ? scale.x(v.n.absorbAt) : null;
    v.y = y + packRow(rows, v.x, v.x + v.w) * 34;
  }
  y += rows.length * 34;

  rows = [];
  for (const v of of('burst_wave')) {
    const w = M.waveByNode.get(v.id), xs = scale.x(v.n.at);
    const syn = M.V.get(w?.synthesisNodeId);
    const far = Math.max(scale.x(num(w?.endedAt) || v.n.endAt || v.n.at), syn?.vis ? scale.x(syn.n.at) : 0);
    v.x0 = xs;
    v.xe = Math.max(far, xs + WAVE_SPAN - 20);
    v.text = waveText(v);
    v.w = measure(v.text, 12, 600) + 24; v.h = 24;
    v.x = (xs + v.xe) / 2 - v.w / 2;
    const row = packRow(rows, Math.min(xs, v.x), v.xe);
    v.y = y + 4 + row * 70 + 20;
  }
  y += rows.length * 70;

  const subs = of('subagent');
  if (subs.length) {
    const mini = subs[0].mini, pitch = mini ? 8 : 24, h = mini ? 5 : 19, rowOf = new Map();
    rows = [];
    for (const v of subs.slice().sort((a, b) => num(a.n.depth) - num(b.n.depth) || a.n.at - b.n.at)) {
      v.x = scale.x(v.n.at); v.h = h;
      v.w = Math.max(scale.x(endOf(v.n)) - v.x, mini ? 10 : 64);
      v.xa = v.n.absorbAt ? Math.max(scale.x(v.n.absorbAt), v.x + v.w + 12) : null;
      const pr = rowOf.get(v.n.parentNodeId);
      let r = packRow(rows, v.x, Math.max(v.x + v.w, mini ? 0 : v.xa ?? 0), pr != null ? pr + 1 : 0, 6);
      rowOf.set(v.id, r);
      if (mini) r = Math.min(r, 5);
      v.y = y + r * pitch;
    }
    y += Math.min(rows.length, mini ? 6 : Infinity) * pitch + 4;
  }
  L.h = y - L.y + 6;
  L.x0 = scale.x(num(L.l.startedAt) || vs[0]?.n.at || 0);
  L.x1 = scale.x(num(L.l.endedAt) || vs[vs.length - 1]?.n.at || 0);
  for (const v of turns) { L.x0 = Math.min(L.x0, v.x); L.x1 = Math.max(L.x1, v.x + v.w); }
}

const ART_ROW = 38; // 盒子 24，上面留 14 写增删行数
function placeArtifacts(L, vs) {
  const rows = [];
  for (const v of vs) {
    v.info = M.g.artifacts && arr(M.g.artifacts).find((a) => a.nodeId === v.id);
    v.name = baseName(v.n.relPath || v.info?.relPath || v.n.label);
    v.w = clamp(measure(v.name, 11, 400, true) + 64, 96, 230); v.h = 24;
    const x = Math.max(0, scale.x(v.n.at) - v.w / 2);
    let r = rows.findIndex((e) => e + 8 <= x);
    if (r < 0) r = rows.length < 8 ? rows.length : rows.indexOf(Math.min(...rows));
    v.x = Math.max(x, (rows[r] ?? -Infinity) + 8);
    rows[r] = v.x + v.w;
    v.y = L.y + 16 + r * ART_ROW;
  }
  L.h = Math.max(1, rows.length) * ART_ROW + 12;
}

function placeGit(L, vs) {
  const baseBranch = M.g.project?.baseBranch || arr(M.g.gitBranches).find((b) => b?.isBase)?.name;
  const key = (n) => (n.isBase || n.branch === baseBranch || (!n.branch && !arr(n.branches).length) ? '' : n.branch || arr(n.branches)[0]);
  const groups = new Map();
  for (const v of vs) { v.track = key(v.n) || ''; (groups.get(v.track) || groups.set(v.track, []).get(v.track)).push(v); }
  const rows = [], rowOf = new Map([['', -1]]);
  for (const [k, g] of groups) {
    if (k === '') continue;
    const x0 = scale.x(g[0].n.at) - 60, x1 = scale.x(g[g.length - 1].n.at) + 150;
    rowOf.set(k, packRow(rows, x0, x1, 0, 4));
  }
  const base = L.y + 24 + rows.length * 40;
  L.rail = base;
  L.labels = [];
  const right = new Map();
  for (const v of vs) {
    const row = rowOf.get(v.track);
    v.w = v.h = v.track === '' ? 15 : 13;
    v.x = Math.max(scale.x(v.n.at) - v.w / 2, (right.get(row) ?? -Infinity) + 10);
    right.set(row, v.x + v.w);
    v.y = base - (row + 1) * 40 - v.h / 2;
  }
  for (const [k, g] of groups) if (k) g[0].branchLabel = clean(k);
  L.h = base - L.y + 38;
  const trunk = groups.get('') || [];
  L.x0 = trunk.length ? trunk[0].x - 30 : 0;
  L.x1 = trunk.length ? trunk[trunk.length - 1].x + 40 : -1;
}

/** 把边解析到实际可见的节点：被收起的波次成员归到波次节点上 */
function shownV(id) {
  const v = M.V.get(id);
  if (!v || v.vis) return v;
  const w = M.member.get(id), wv = w && v.lane.vis && v.mini && M.V.get(w.nodeId);
  return wv?.vis && !(v.n.vendor && S.hiddenVendors.has(v.n.vendor)) ? wv : null;
}
function buildDrawEdges() {
  M.draw = [];
  const seen = new Set();
  for (const E of M.edges) {
    const layer = edgeLayer(E);
    if (layer && !S.layers[layer]) continue;
    const A = shownV(E.from), B = shownV(E.to), k = E.e.kind;
    if (!A || !B || A === B) continue;
    // 子代理的派生/返回/等待由胶囊自己画三时刻；波次扇出扇入由丝带画
    const sub = A.n.kind === 'subagent' || B.n.kind === 'subagent';
    if (sub && /^(spawn|return|wait_absorb|wave_fanout|wave_fanin)$/.test(k)) continue;
    const ribbon = A.n.kind === 'burst_wave' || B.n.kind === 'burst_wave';
    if (ribbon && /^(spawn|return|wait_absorb|wave_fanout|wave_fanin)$/.test(k) && A.n.kind !== 'chorus_dispatch' && B.n.kind !== 'chorus_dispatch') continue;
    const id = `${A.id}\n${B.id}\n${k}`;
    if (seen.has(id)) continue;
    seen.add(id);
    M.draw.push({ E, e: E.e, A, B });
  }
}

function waveText(v) {
  const w = M.waveByNode.get(v.id);
  if (!w) return `⚡ ${clean(v.n.label)}`;
  const part = [`${num(w.succeededCount)}✓`];
  if (w.failedCount) part.push(`${w.failedCount}✕`);
  if (w.runningCount) part.push(`${w.runningCount} 运行中`);
  if (w.crossVendorCount) part.push(`${w.crossVendorCount}跨厂`);
  return `⚡ ${PATTERN[w.pattern] || '波次'} · ${num(w.memberCount)} 代理 (${part.join(' ')}) · 压缩比 ${num(w.compressionRatio).toFixed(1)}x`;
}

// ───────────────────────── 颜色与文字 ─────────────────────────
function readPalette() {
  const cs = getComputedStyle(document.documentElement);
  P = {};
  for (const k of ['bg', 'panel', 'hover', 'sel', 'line', 'text', 'sub', 'weak', 'claude', 'codex', 'agy', 'human', 'git', 'artifact', 'memory', 'critical', 'ok']) P[k] = cs.getPropertyValue(`--${k}`).trim();
  P.up = P.artifact; P.down = P.human;
  inks.clear();
  for (const k of HUES) inks.set(P[k], cs.getPropertyValue(`--${k}-ink`).trim());
  rgbaCache.clear();
}
const HUES = ['claude', 'codex', 'agy', 'human', 'git', 'artifact', 'memory', 'critical', 'ok'];
const inks = new Map();
// 线和色块用原色；同一种颜色拿来写字就换成深一档（深色主题是亮一档）。灰线和热力渐变色写不清字，改用正文色
const ink = (col) => inks.get(col) || (!col || col === P.sub ? col || P.text : col === P.weak ? P.sub : P.text);
const rgbaCache = new Map();
const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
function rgba(hex, a) {
  const key = hex + a;
  let s = rgbaCache.get(key);
  if (!s) { if (rgbaCache.size > 800) rgbaCache.clear(); s = `rgba(${rgb(hex).join(',')},${a})`; rgbaCache.set(key, s); }
  return s;
}
function heat(tokens) {
  const p = Math.log1p(num(tokens)) / Math.log1p(M.maxTok), cold = '#4A90E2';
  const [a, b, q] = p < 0.6 ? [cold, '#F5A623', p / 0.6] : ['#F5A623', '#F25C54', (p - 0.6) / 0.4];
  const A = rgb(a), B = rgb(b);
  return `#${A.map((x, i) => Math.round(lerp(x, B[i], q)).toString(16).padStart(2, '0')).join('')}`;
}
function ownColor(n) {
  if (n.kind === 'artifact') return P.artifact;
  if (n.kind === 'memory_item') return P.memory;
  if (n.kind === 'git_commit') return P.git;
  if (HUMAN.has(n.kind)) return P.human;
  return P[n.vendor] || P[n.actor] || P.sub;
}
function colorOf(v) {
  if (S.lens === 'burn' && n_hasTokens(v.n)) return heat(v.n.tokens);
  if (S.lens === 'burn') return P.weak;
  if (S.lens === 'health') return anomaly(v) ? (BAD.has(v.n.status) || v.n.gatesPassed === false || v.n.staleRejections > 0 ? P.critical : P.human) : P.weak;
  return ownColor(v.n);
}
const n_hasTokens = (n) => num(n.tokens) > 0;

// 画布上的字只有两档：界面字 12，等宽字看着偏大，用 11
const sizeOf = (mono) => (mono ? 11 : 12);
const fontOf = (size, weight = 400, mono = false) => `${weight} ${size}px ${mono ? MONO : UI}`;
const wCache = new Map();
function measure(s, size, weight, mono) {
  const key = `${size}|${weight}|${mono ? 1 : 0}|${s}`;
  let w = wCache.get(key);
  if (w === undefined) { if (wCache.size > 8000) wCache.clear(); cx.font = fontOf(size, weight, mono); w = cx.measureText(s).width; wCache.set(key, w); }
  return w;
}
const fitCache = new Map();
function fitText(s, max, size, weight, mono) {
  if (max < size) return '';
  if (measure(s, size, weight, mono) <= max) return s;
  const key = `${size}|${weight}|${mono ? 1 : 0}|${Math.round(max)}|${s}`;
  let r = fitCache.get(key);
  if (r === undefined) {
    if (fitCache.size > 6000) fitCache.clear();
    const ch = Array.from(s.slice(0, 200));
    cx.font = fontOf(size, weight, mono);
    let a = 0, b = ch.length;
    while (a < b) { const mid = (a + b + 1) >> 1; if (cx.measureText(`${ch.slice(0, mid).join('')}…`).width <= max) a = mid; else b = mid - 1; }
    r = a ? `${ch.slice(0, a).join('')}…` : '';
    fitCache.set(key, r);
  }
  return r;
}
function text(s, x, y, o = {}) {
  const size = o.size || sizeOf(o.mono);
  if (size * textK < 7) return; // 缩得太小就不画，放大或悬停再看
  s = clean(s);
  if (o.max != null) s = fitText(s, o.max, size, o.weight, o.mono);
  if (!s) return;
  c.font = fontOf(size, o.weight, o.mono);
  c.fillStyle = ink(o.color);
  c.textAlign = o.align || 'left';
  c.textBaseline = 'middle';
  c.fillText(s, x, y);
}

// ───────────────────────── 图元 ─────────────────────────
const ga = (a) => { c.globalAlpha = a; };
function rr(x, y, w, h, r) { c.beginPath(); c.roundRect(x, y, Math.max(0, w), h, Math.min(r, h / 2, Math.max(0, w) / 2)); }
function poly(pts) { c.beginPath(); pts.forEach(([x, y], i) => (i ? c.lineTo(x, y) : c.moveTo(x, y))); }
function line(x0, y0, x1, y1) { c.beginPath(); c.moveTo(x0, y0); c.lineTo(x1, y1); c.stroke(); }
function fillS(f) { c.fillStyle = f; c.fill(); }
function strokeS(s, w = 1, dash) { c.strokeStyle = s; c.lineWidth = w; if (dash) c.setLineDash(dash); c.stroke(); if (dash) c.setLineDash([]); }
const bez = (p, t) => { const u = 1 - t; return [u * u * u * p[0] + 3 * u * u * t * p[2] + 3 * u * t * t * p[4] + t * t * t * p[6], u * u * u * p[1] + 3 * u * u * t * p[3] + 3 * u * t * t * p[5] + t * t * t * p[7]]; };
function badge(s, x, y, col, size = 11) {
  if (size * textK < 7) return 0;
  const w = measure(s, size, 600) + 10;
  rr(x, y - 8.5, w, 17, 4); fillS(P.panel); fillS(rgba(col, 0.18)); strokeS(col, 1);
  text(s, x + 5, y + 0.5, { size, weight: 600, color: col });
  return w;
}

/** 回放时裁切横条：返回可见宽度以及是否被游标截断 */
function cutBar(v) {
  if (!R.on || (v.n.kind !== 'subagent' && v.n.kind !== 'chorus_dispatch')) return { w: v.w, cut: false };
  const x = scale.x(R.t);
  return (v.n.endAt || M.maxAt) > R.t && x < v.x + v.w ? { w: Math.max(4, x - v.x), cut: true } : { w: v.w, cut: false };
}
const shown = (v) => v.vis && (!R.on || v.n.at <= R.t);
const related = (id) => S.rel && (id === S.rel.id || S.rel.up.has(id) || S.rel.down.has(id));
function relatedV(v) {
  if (!S.rel || related(v.id)) return true;
  // 波次收起时，任一成员在血缘里就算波次在血缘里
  const w = M.waveByNode.get(v.id);
  return !!w && arr(w.members).some((x) => related(x.nodeId));
}
function alphaOf(v) {
  let a = 1;
  if (S.mix > 0 && !relatedV(v)) a = lerp(1, DIM, S.mix);
  if (S.lens === 'health' && !anomaly(v)) a *= 0.35;
  return a;
}
const isLive = (v) => LIVE.has(v.n.status);

// ───────────────────────── 场景绘制 ─────────────────────────
function drawScene(now) {
  c.globalAlpha = 1;
  c.setTransform(dpr, 0, 0, dpr, 0, 0);
  c.fillStyle = P.bg;
  c.fillRect(0, 0, W, H);
  if (!M || !M.list.length) return;
  const k = view.k;
  textK = k;
  c.setTransform(dpr * k, 0, 0, dpr * k, dpr * view.x, dpr * view.y);
  const b = { x0: -view.x / k, y0: -view.y / k, x1: (W - view.x) / k, y1: (H - view.y) / k };
  liveVisible = false;
  drawLanes(b);
  drawBeams(b);
  drawRibbons(b, now);
  drawEdges(b, false, now);
  drawNodes(b, now);
  if (S.mix > 0) drawEdges(b, true, now);
  if (R.on) {
    const x = scale.x(R.t);
    ga(1); c.strokeStyle = P.human; c.lineWidth = 1.5 / k; line(x, b.y0, x, b.y1);
  }
  ga(1);
  textK = 1;
  c.setTransform(dpr, 0, 0, dpr, 0, 0);
  drawHeaders();
  drawRuler();
}

function drawLanes(b) {
  for (const L of M.lanes) {
    if (!L.vis || L.y > b.y1 || L.y + L.h < b.y0) continue;
    ga(1);
    c.fillStyle = rgba(P.panel, 0.55);
    c.fillRect(b.x0, L.y, b.x1 - b.x0, L.h);
  }
  // 时间桥：折叠掉的静默空档
  const fade = layoutAnim ? 0.4 : 1;
  for (const g of scale.bridges) {
    if (g.x1 < b.x0 || g.x0 > b.x1) continue;
    ga(fade);
    c.fillStyle = rgba(P.weak, 0.06);
    c.fillRect(g.x0 + 4, b.y0, Math.max(0, g.x1 - g.x0 - 8), b.y1 - b.y0);
    c.strokeStyle = rgba(P.weak, 0.4); c.lineWidth = 1 / view.k; c.setLineDash([3 / view.k, 5 / view.k]);
    const x = (g.x0 + g.x1) / 2;
    line(x, b.y0, x, b.y1);
    c.setLineDash([]);
  }
  const cur = R.on ? scale.x(R.t) : Infinity;
  for (const L of M.lanes) {
    if (!L.vis || L.y > b.y1 || L.y + L.h < b.y0 || !(L.x1 > L.x0) || L.x0 > cur) continue;
    if (L.kind !== 'session' && L.kind !== 'git') continue;
    const x1 = Math.min(L.x1, cur);
    const col = L.kind === 'git' ? P.git : S.lens === 'vendor' ? P[L.l.vendor] || P.sub : P.weak;
    ga(lerp(1, 0.3, S.mix) * (S.lens === 'health' ? 0.4 : 1));
    c.strokeStyle = rgba(col, L.kind === 'git' ? 0.85 : 0.55);
    c.lineWidth = L.kind === 'git' ? 4 : 3; c.lineCap = 'round';
    line(L.x0, L.rail, x1, L.rail);
    c.lineCap = 'butt';
  }
}

function drawBeams(b) {
  for (const id of new Set([S.hover, S.sel])) {
    const v = id && M.V.get(id);
    if (!v || !HUMAN.has(v.n.kind) || !shown(v)) continue;
    const x = v.x + v.w / 2, y = v.y + v.h;
    const g = c.createLinearGradient(0, y, 0, Math.max(y + 1, M.height));
    g.addColorStop(0, rgba(P.human, 0.6)); g.addColorStop(1, rgba(P.human, 0.08));
    ga(1);
    c.fillStyle = g;
    c.fillRect(x - 1, y, 2, M.height - y);
    ga(0.22);
    c.fillRect(x - 9, y, 18, M.height - y);
  }
}

function drawRibbons(b, now) {
  for (const v of M.list) {
    if (v.n.kind !== 'burst_wave' || !shown(v)) continue;
    const L = v.lane, w = M.waveByNode.get(v.id);
    if (!w || v.x0 > b.x1 || v.xe < b.x0 || L.y > b.y1 || L.y + L.h < b.y0) continue;
    const members = arr(w.members).filter((x) => S.layers.pruned || !M.pruned.has(x.nodeId)).slice(0, 28);
    const n = Math.max(members.length, 1);
    const yc = v.y + v.h / 2, y0 = L.rail, span = v.xe - v.x0;
    const xl = v.x0 + span * 0.2, xr = v.x0 + span * 0.8, xg = v.x0 + span * 0.92;
    const a = alphaOf(v) * (isOpen(L) ? 0.4 : 1);
    const maxChars = Math.max(1, ...members.map((m) => num(m.returnChars)));
    const cur = R.on ? R.t : Infinity;
    members.forEach((m, i) => {
      if (m.tSpawn > cur) return;
      const off = n > 1 ? ((i / (n - 1)) * 2 - 1) * 29 : 0;
      const bad = BAD.has(m.status) || M.pruned.has(m.nodeId);
      const col = bad ? P.critical : S.lens === 'burn' ? heat(m.tokens) : S.lens === 'health' ? P.weak : P[m.vendor] || P.sub;
      const back = !(m.tFinish > cur) && !bad && m.status !== 'running';
      const path = () => {
        c.beginPath(); c.moveTo(v.x0, y0);
        c.bezierCurveTo(v.x0 + span * 0.12, y0, v.x0 + span * 0.08, yc + off, xl, yc + off);
        if (back) { c.lineTo(xr, yc + off); c.bezierCurveTo(xr + span * 0.06, yc + off, xg - span * 0.04, yc + off * 0.1, xg, yc + off * 0.1); }
        else c.lineTo(lerp(xl, xr, bad ? 0.55 + 0.4 * ((i * 37) % 10) / 10 : 0.9), yc + off);
      };
      const lw = S.lens === 'weight' ? 0.8 + 4 * Math.sqrt(num(m.returnChars) / maxChars) : 1.2;
      ga(a * 0.14); path(); strokeS(col, lw + 4);
      ga(a * (bad ? 0.55 : 0.85)); path(); strokeS(col, lw, bad ? [4, 4] : null);
    });
    // 拧成一股，汇入结论节点
    const syn = M.V.get(w.synthesisNodeId);
    if (w.synthesisNodeId && (!syn || (shown(syn) && syn.vis)) && w.endedAt <= cur) {
      const main = P[L.l.vendor] || P.sub;
      const ok = syn && syn.x > xg - 4;
      const ex = ok ? syn.x : v.xe + 20, ey = ok ? syn.y + syn.h / 2 : y0;
      const p = [xg - 8, yc, lerp(xg, ex, 0.6), yc, lerp(xg, ex, 0.5), ey, ex, ey];
      const path = () => { c.beginPath(); c.moveTo(p[0], p[1]); c.bezierCurveTo(p[2], p[3], p[4], p[5], p[6], p[7]); };
      const fat = clamp(2 + n * 0.35, 3, 9);
      ga(a * 0.18); path(); strokeS(main, fat + 6);
      ga(a * 0.9); path(); strokeS(main, fat);
    }
    if (w.runningCount > 0) {
      liveVisible = true;
      const t = (now / 1800) % 1;
      ga(a); c.beginPath(); c.arc(lerp(xl, xr, t), yc + 14 * Math.sin(now / 500), 2.2, 0, Math.PI * 2); fillS(P.text);
    }
  }
}

/** 边的几何：普通边是竖向贝塞尔；Git 边是一段直线加一段 S 弯 */
function curve(d) {
  const { A, B, e } = d;
  const acy = A.y + A.h / 2, bcy = B.y + B.h / 2;
  if (A.n.kind === 'git_commit' && B.n.kind === 'git_commit') {
    let a = [A.x + A.w / 2, acy], z = [B.x + B.w / 2, bcy];
    if (a[0] > z[0]) [a, z] = [z, a];
    const dx = z[0] - a[0], s = Math.min(54, dx);
    const up = z[1] < a[1]; // 分叉：弯在前；合并：弯在后
    const p = up ? [a[0], a[1], a[0] + s * 0.5, a[1], a[0] + s * 0.5, z[1], a[0] + s, z[1]] : [z[0] - s, a[1], z[0] - s * 0.5, a[1], z[0] - s * 0.5, z[1], z[0], z[1]];
    return { p, a, z, up, git: true };
  }
  const bar = (v) => v.n.kind === 'chorus_dispatch' || v.n.kind === 'subagent';
  const ax = /return|absorb|fanin/.test(e.kind) ? A.x + A.w : A.x + Math.min(A.w / 2, 60);
  const bx = bar(B) ? B.x + 10 : B.x + Math.min(B.w / 2, 60);
  const dy = bcy - acy;
  if (Math.abs(dy) < 24) {
    const dx = bx - ax, lift = clamp(16 + Math.abs(dx) * 0.1, 18, 54);
    return { p: [ax, A.y, ax + dx * 0.25, A.y - lift, bx - dx * 0.25, B.y - lift, bx, B.y] };
  }
  const ay = dy > 0 ? A.y + A.h : A.y, by = dy > 0 ? B.y : B.y + B.h, m = (by - ay) * 0.5;
  return { p: [ax, ay, ax, ay + m, bx, by - m, bx, by] };
}
function traceCurve(g) {
  const p = g.p;
  c.beginPath();
  if (g.git) {
    c.moveTo(g.a[0], g.a[1]); c.lineTo(p[0], p[1]);
    c.bezierCurveTo(p[2], p[3], p[4], p[5], p[6], p[7]); c.lineTo(g.z[0], g.z[1]);
  } else { c.moveTo(p[0], p[1]); c.bezierCurveTo(p[2], p[3], p[4], p[5], p[6], p[7]); }
}
function edgeStyle(d) {
  const k = d.e.kind;
  if (S.lens === 'health') return k === 'stale_fenced' ? [P.critical, 1] : [P.weak, 0.22];
  switch (k) {
    case 'stale_fenced': return [P.critical, 1];
    case 'human_trigger': return [P.human, 0.4];
    case 'memory_write': case 'memory_read': return [P.memory, 0.6];
    case 'file_shared': return [P.sub, 0.5];
    case 'file_write': return [P.artifact, 0.22];
    case 'file_to_commit': return [P.git, 0.4];
    case 'git_parent': case 'git_merge': return [P.git, 0.85];
    case 'chorus_dispatch': return [ownColor(d.B.n), 0.8];
    case 'chorus_return': return [ownColor(d.A.n), 0.6];
    case 'agent_message': return [P.sub, 0.6];
    default: return [P.sub, 0.4];
  }
}
function edgeDash(d) {
  const k = d.e.kind;
  if (k === 'stale_fenced') return [7, 5];
  if (k === 'memory_write' || k === 'memory_read' || k === 'file_shared') return d.E.conf === 'inferred' ? DASH.inferred : DASH.strong;
  return DASH[d.E.conf];
}
/** 边在血缘中的归属：两端同在上游侧或同在下游侧 */
function edgeRel(d) {
  const r = S.rel;
  if (!r) return null;
  const { from, to } = d.E;
  if (to === r.id ? r.up.has(from) : r.up.has(from) && r.up.has(to)) return 'up';
  if (from === r.id ? r.down.has(to) : r.down.has(from) && r.down.has(to)) return 'down';
  return null;
}
function arrow(x, y, dx, dy, s, col) {
  const l = Math.hypot(dx, dy) || 1, ux = dx / l, uy = dy / l;
  poly([[x, y], [x - ux * s - uy * s * 0.55, y - uy * s + ux * s * 0.55], [x - ux * s + uy * s * 0.55, y - uy * s - ux * s * 0.55]]);
  c.closePath(); fillS(col);
}

function drawEdges(b, hot, now) {
  const k = view.k;
  for (const d of M.draw) {
    const rel = S.mix > 0 ? edgeRel(d) : null;
    if (hot !== !!rel) continue;
    if (!shown(d.A) || !shown(d.B) || (R.on && d.e.at > R.t)) continue;
    const g = curve(d), p = g.p;
    d.g = g;
    const xs = g.git ? [g.a[0], g.z[0]] : [p[0], p[2], p[4], p[6]], ys = [p[1], p[3], p[5], p[7]];
    if (Math.min(...xs) > b.x1 || Math.max(...xs) < b.x0 || Math.min(...ys) > b.y1 || Math.max(...ys) < b.y0) continue;
    let [col, a] = edgeStyle(d);
    const git = d.e.kind === 'git_parent' || d.e.kind === 'git_merge';
    let w = git ? 2.2 : 1.2;
    if (S.lens === 'weight' && !git) { w = 0.7 + 8 * Math.sqrt(d.E.weight); a = Math.max(0.25, a); }
    if (d === S.hoverEdge) { a = 1; w += 1; }
    if (rel) { col = rel === 'up' ? P.up : P.down; a = lerp(a, 1, S.mix); w = Math.max(w, 1.8); }
    else if (S.mix > 0) a *= lerp(1, DIM, S.mix);
    w = Math.max(w, 0.6 / k);
    if (rel && d.e.kind !== 'stale_fenced') { ga(0.2 * S.mix); traceCurve(g); strokeS(col, w + 5); }
    ga(a);
    traceCurve(g);
    strokeS(col, w, edgeDash(d));

    if (!git && k > 0.3) arrow(p[6], p[7], p[6] - p[4], p[7] - p[5], 6, col);
    if (d.e.kind === 'agent_message' && k > 0.3) arrow(p[0], p[1], p[0] - p[2], p[1] - p[3], 6, col);
    if (d.e.kind === 'stale_fenced') {
      const [mx, my] = bez(p, 0.5);
      const bw = measure('✕ FENCED', 11, 600) + 10;
      ga(S.mix > 0 && !rel ? a : 1);
      c.beginPath(); c.arc(mx, my, bw / 2 + 5, 0, Math.PI * 2); fillS(rgba(P.panel, 0.9));
      badge('✕ FENCED', mx - bw / 2, my, P.critical);
    } else if (k > 0.75 && (d.e.kind === 'memory_read' || d.e.kind === 'memory_write' || d.e.kind === 'file_shared')) {
      const [mx, my] = bez(p, 0.5);
      text(d.e.label || (d.e.kind === 'file_shared' ? '同文件' : d.e.kind === 'memory_read' ? '读' : '写'), mx + 5, my, { color: col, max: 140 });
    } else if (S.lens === 'weight' && d.E.weight > 0.15 && k > 0.6) {
      const [mx, my] = bez(p, 0.5);
      const s = d.e.weightChars ? `${fmtNum(d.e.weightChars)} 字` : d.e.weightTokens ? `${fmtNum(d.e.weightTokens)} tok` : `${fmtNum(d.e.weightLines)} 行`;
      text(s, mx + 6, my, { mono: true, color: P.sub });
    }
    if (rel && !reduced.matches) {
      for (const o of [0, 0.5]) {
        const [x, y] = bez(p, (now / 1500 + o) % 1);
        ga(S.mix); c.beginPath(); c.arc(x, y, Math.max(2.2, 1.6 / k), 0, Math.PI * 2); fillS(P.text);
      }
    }
  }
}

function drawNodes(b, now) {
  const pad2 = 260; // 标签会伸出节点本体
  const on = M.list.filter((v) => shown(v) && v.x < b.x1 + 20 && Math.max(v.x + v.w, v.xa ?? 0) + pad2 > b.x0 && v.y < b.y1 + 20 && v.y + v.h + 60 > b.y0);
  for (const v of on) if (v.n.kind === 'subagent') drawSubLinks(v);
  for (const v of on) {
    ga(alphaOf(v));
    const kind = v.n.kind;
    if (kind === 'subagent') drawSub(v, now);
    else if (kind === 'chorus_dispatch') drawDispatch(v, now);
    else if (kind === 'burst_wave') drawWave(v);
    else if (kind === 'artifact' || v.lane.kind === 'artifacts') drawArtifact(v);
    else if (kind === 'git_commit') drawCommit(v, now);
    else if (HUMAN.has(kind)) drawHuman(v);
    else if (kind === 'board_entry' || kind === 'memory_item') drawFlag(v);
    else drawTurn(v, now);
    drawRings(v, now);
    if (S.lens === 'burn' && n_hasTokens(v.n) && !v.mini && view.k > 0.5) {
      const r = cacheRate(v.n);
      ga(alphaOf(v));
      text(`${fmtNum(v.n.tokens)}${r != null ? ` · 缓存 ${r}%` : ''}`, v.x + 2, v.y - 8, { mono: true, weight: 600 });
    }
  }
}

function drawRings(v, now) {
  const k = view.k, a = alphaOf(v), r = v.n.kind === 'git_commit' || HUMAN.has(v.n.kind) ? 14 : 8;
  if (S.mix > 0 && S.rel && v.id !== S.rel.id && related(v.id)) {
    const col = S.rel.up.has(v.id) ? P.up : P.down;
    ga(0.22 * S.mix); rr(v.x - 4, v.y - 4, v.w + 8, v.h + 8, r); strokeS(col, 5);
    ga(0.9 * S.mix); rr(v.x - 2, v.y - 2, v.w + 4, v.h + 4, r); strokeS(col, 1.4);
  }
  if (v.id === S.sel || v.id === S.hover) {
    ga(1); rr(v.x - 3, v.y - 3, v.w + 6, v.h + 6, r); strokeS(v.id === S.sel ? P.text : P.sub, Math.max(1.4, 1.4 / k));
  }
  if (isLive(v)) {
    liveVisible = true;
    if (v.n.status !== 'running') {
      const t = reduced.matches ? 0.5 : 0.5 + 0.5 * Math.sin(now / 420);
      ga(a * (0.35 + 0.6 * t)); rr(v.x - 4 - 2 * t, v.y - 4 - 2 * t, v.w + 8 + 4 * t, v.h + 8 + 4 * t, r + 4); strokeS(P.human, 2);
    }
  }
  ga(1);
}
/** 运行中的流动微光 */
function shimmer(x, y, w, h, now, col) {
  if (reduced.matches || w < 8) return;
  const t = ((now / 1600) % 1) * (w + 30) - 30;
  const x0 = Math.max(x, x + t), x1 = Math.min(x + w, x + t + 30);
  if (x1 > x0) { rr(x0, y, x1 - x0, h, 4); fillS(rgba(col, 0.45)); }
}

function capsule(v, col, w, r) {
  const bad = BAD.has(v.n.status);
  rr(v.x, v.y, w, v.h, r); fillS(P.panel); fillS(rgba(col, 0.17));
  strokeS(bad ? P.critical : col, 1.2, v.n.status === 'abandoned' ? [4, 3] : null);
}
function drawTurn(v, now) {
  const col = colorOf(v), w = v.w;
  if (view.k < 0.4) { rr(v.x, v.y + 3, w, v.h - 6, 6); fillS(col); return; }
  capsule(v, col, w, 11);
  if (v.n.status === 'running') shimmer(v.x, v.y, w, v.h, now, col);
  text(v.n.label, v.x + 9, v.y + v.h / 2 + 0.5, { max: w - 16, weight: 500 });
  const model = v.n.model || v.n.subtitle;
  if (model && w >= 60) text(model, v.x + 9, v.y + v.h + 9.5, { mono: true, color: P.sub, max: w - 10 });
}

function subParentY(v) {
  const p = M.V.get(v.n.parentNodeId);
  if (p && p.n.kind === 'subagent' && p.vis && p.lane === v.lane) return p.y + p.h;
  return v.lane.rail + 2;
}
/** 子代理三时刻：派生竖线、完成到吸收的虚线等待段、回流箭头 */
function drawSubLinks(v) {
  const a = alphaOf(v), col = colorOf(v), py = subParentY(v), cy = v.y + v.h / 2;
  ga(a * 0.35);
  line2(v.x + 1, py, v.x + 1, cy, col, 1);
  const n = v.n, { w, cut } = cutBar(v);
  if (cut || BAD.has(n.status)) return;
  const x = v.x + w;
  if (v.xa == null) return;
  if (R.on && n.absorbAt > R.t) { line2(x, cy, Math.min(v.xa, scale.x(R.t)), cy, col, 1, [2, 3]); return; }
  if (v.mini) { ga(a * 0.3); line2(x, cy, v.xa, cy, col, 1, [2, 3]); return; }
  ga(a * 0.75);
  const bend = Math.min(16, (v.xa - x) / 2);
  line2(x, cy, v.xa - bend, cy, col, 1, [2, 3]);
  c.beginPath(); c.moveTo(v.xa - bend, cy); c.bezierCurveTo(v.xa, cy, v.xa, cy, v.xa, Math.max(py + 12, cy - 22)); c.lineTo(v.xa, py + 12); strokeS(col, 1.1);
  arrow(v.xa, py + 6, 0, -1, 7, col);
}
function line2(x0, y0, x1, y1, col, w, dash) { c.beginPath(); c.moveTo(x0, y0); c.lineTo(x1, y1); strokeS(col, w, dash); }

function drawSub(v, now) {
  const col = colorOf(v), { w, cut } = cutBar(v), bad = BAD.has(v.n.status) && !cut;
  if (v.mini || view.k < 0.4) { rr(v.x, v.y, w, v.h, 3); fillS(bad ? P.critical : col); return; }
  capsule(v, col, w, 6);
  if (v.n.status === 'running' || cut) shimmer(v.x, v.y, w, v.h, now, col);
  const deep = num(v.n.depth) >= 2;
  const name = `${deep ? '↳ ' : ''}${clean(v.n.agentType || v.n.role || v.n.label)}`;
  text(name, v.x + (deep ? 12 : 7), v.y + v.h / 2 + 0.5, { max: w - (bad ? 26 : 12) - (deep ? 6 : 0) });
  if (bad) text('✕', v.x + w - 13, v.y + v.h / 2, { weight: 700, color: P.critical });
}

function drawDispatch(v, now) {
  const n = v.n, col = colorOf(v), { w, cut } = cutBar(v), cy = v.y + v.h / 2;
  if (view.k < 0.3) { rr(v.x, v.y + 4, w, v.h - 8, 6); fillS(col); return; }
  // 双轨外框：和原生子代理一眼区分
  rr(v.x - 2.5, v.y - 2.5, w + 5, v.h + 5, 10); strokeS(rgba(col, 0.55), 1, n.dispatchMode === 'read' ? [4, 3] : null);
  capsule(v, col, w, 8);
  if (n.status === 'running' || cut) shimmer(v.x, v.y, w, v.h, now, col);
  let right = v.x + w - 8;
  if (!cut && w > 60) {
    if (n.status === 'fenced' || num(n.staleRejections) > 0) { const bw = measure('✕ FENCED', 11, 600) + 10; right -= bw; badge('✕ FENCED', right, cy, P.critical); right -= 6; }
    else if (typeof n.gatesPassed === 'boolean') { right -= 10; text(n.gatesPassed ? '✓' : '✗', right, cy + 0.5, { weight: 700, color: n.gatesPassed ? P.ok : P.critical }); right -= 6; }
  }
  const tag = `d${n.dispatchId ?? '?'} · ${n.dispatchMode || '—'}`;
  const tw = measure(tag, 11, 600, true);
  if (w > tw + 20) text(tag, v.x + 9, cy + 0.5, { weight: 600, mono: true, color: col });
  text(n.label, v.x + 17 + tw, cy + 0.5, { max: right - v.x - 19 - tw });
}

function drawWave(v) {
  const col = S.lens === 'vendor' || S.lens === 'weight' ? P.human : colorOf(v);
  const w = M.waveByNode.get(v.id), warn = w?.failedCount > 0 && S.lens === 'health';
  rr(v.x, v.y, v.w, v.h, 12); fillS(P.panel); fillS(rgba(warn ? P.critical : col, 0.14)); strokeS(warn ? P.critical : col, 1.4);
  text(v.text, v.x + v.w / 2, v.y + v.h / 2 + 0.5, { weight: 600, align: 'center' });
}

function drawArtifact(v) {
  const n = v.n, col = colorOf(v), cy = v.y + v.h / 2, st = n.artifactStatus || v.info?.status;
  if (view.k < 0.35) { rr(v.x, v.y + 4, v.w, v.h - 8, 4); fillS(rgba(col, 0.7)); return; }
  rr(v.x, v.y, v.w, v.h, 5); fillS(P.panel); fillS(rgba(col, 0.1));
  strokeS(rgba(col, 0.7), 1, st === 'superseded' ? [4, 3] : null);
  c.beginPath(); c.arc(v.x + 10, cy, 3.2, 0, Math.PI * 2);
  if (st === 'uncommitted') strokeS(P.human, 1.4); else fillS(st === 'merged' ? P.ok : st === 'in_worktree' ? P.human : P.weak);
  const vendors = arr(v.info?.vendors).length ? v.info.vendors : n.vendor ? [n.vendor] : [];
  let right = v.x + v.w - 7;
  for (const x of vendors.slice().reverse()) { c.beginPath(); c.arc(right - 3, cy, 3, 0, Math.PI * 2); strokeS(P[x] || P.sub, 1.6); right -= 9; }
  text(v.name, v.x + 19, cy + 0.5, { mono: true, max: right - v.x - 22 });
  const ins = num(n.insertions ?? v.info?.insertions), del = num(n.deletions ?? v.info?.deletions);
  if ((ins || del) && view.k > 0.9 && S.lens !== 'burn') {
    const s = `+${fmtNum(ins)}`;
    text(s, v.x + 6, v.y - 7, { mono: true, color: P.ok });
    text(`-${fmtNum(del)}`, v.x + 13 + measure(s, 11, 400, true), v.y - 7, { mono: true, color: P.critical });
  }
}

function drawCommit(v, now) {
  const n = v.n, col = colorOf(v), x = v.x + v.w / 2, y = v.y + v.h / 2, a = alphaOf(v);
  c.beginPath(); c.arc(x, y, v.w / 2, 0, Math.PI * 2); fillS(n.isMerge ? P.panel : col); strokeS(col, 2);
  if (n.isMerge) { c.beginPath(); c.arc(x, y, 3, 0, Math.PI * 2); fillS(col); }
  if (n.isHead) { c.beginPath(); c.arc(x, y, v.w / 2 + 4, 0, Math.PI * 2); strokeS(col, 1.2); }
  if (view.k > 0.55) text(n.shortSha || clean(n.commitSha).slice(0, 7) || n.label, x, y + 18, { mono: true, color: P.sub, align: 'center', max: 52 });
  if (v.branchLabel) text(v.branchLabel, v.x - 2, y - 17, { mono: true, color: col, max: 190 });
  if (M.unmerged.has(v.id)) {
    liveVisible = true;
    const t = reduced.matches ? 0.5 : 0.5 + 0.5 * Math.sin(now / 520);
    line2(x + v.w / 2, y, x + 20, y, P.human, 1.6, [2, 3]);
    ga(a * (0.45 + 0.5 * t)); c.beginPath(); c.arc(x + 24, y, 4, 0, Math.PI * 2); fillS(P.human);
    ga(a * 0.25 * t); c.beginPath(); c.arc(x + 24, y, 8, 0, Math.PI * 2); fillS(P.human);
    ga(a); badge('待合并', x + 34, y, P.human, 12);
  }
}

function drawHuman(v) {
  const n = v.n, col = colorOf(v), x = v.x + 11, y = v.y + 11, bad = n.status === 'failed' || n.status === 'abandoned';
  if (n.kind === 'human_turn') { poly([[x, y - 10], [x + 10, y], [x, y + 10], [x - 10, y]]); c.closePath(); }
  else if (n.kind === 'human_approval') { c.beginPath(); c.moveTo(x, y - 10); c.lineTo(x + 9, y - 7); c.lineTo(x + 9, y); c.bezierCurveTo(x + 9, y + 6, x + 4, y + 9, x, y + 11); c.bezierCurveTo(x - 4, y + 9, x - 9, y + 6, x - 9, y); c.lineTo(x - 9, y - 7); c.closePath(); }
  else if (n.kind === 'human_contract') { c.beginPath(); c.moveTo(x, y + 11); c.bezierCurveTo(x - 4, y + 5, x - 9, y + 2, x - 9, y - 2); c.bezierCurveTo(x - 9, y - 13, x + 9, y - 13, x + 9, y - 2); c.bezierCurveTo(x + 9, y + 2, x + 4, y + 5, x, y + 11); c.closePath(); }
  else { c.beginPath(); c.roundRect(x - 9, y - 9, 18, 18, 5); }
  fillS(P.panel); fillS(rgba(col, 0.28)); strokeS(bad ? P.critical : col, 1.6);
  if (n.kind === 'human_turn') { c.beginPath(); c.arc(x, y, 2.6, 0, Math.PI * 2); fillS(col); }
  else if (n.kind === 'human_approval') text(LIVE.has(n.status) ? '?' : bad ? '✕' : '✓', x, y, { weight: 700, color: col, align: 'center' });
  else if (n.kind === 'human_contract') { c.beginPath(); c.arc(x, y - 2, 3, 0, Math.PI * 2); fillS(col); }
  else { poly([[x - 4, y - 5], [x - 4, y + 5]]); strokeS(col, 1.5); c.beginPath(); c.moveTo(x + 4, y - 5); c.bezierCurveTo(x + 4, y + 1, x - 4, y, x - 4, y + 5); strokeS(col, 1.5); }
  if (view.k > 0.5) text(n.label, v.x, v.y + v.h + 12, { color: P.sub, max: Math.min(v.room ?? 160, 200) });
}

function drawFlag(v) {
  const col = colorOf(v), x = v.x + 8, y = v.y + 8;
  if (v.n.kind === 'memory_item') { poly([[x, y - 7], [x + 2, y - 2], [x + 7, y], [x + 2, y + 2], [x, y + 7], [x - 2, y + 2], [x - 7, y], [x - 2, y - 2]]); c.closePath(); fillS(col); }
  else { rr(v.x + 2, v.y + 2, 12, 12, 3); fillS(P.panel); fillS(rgba(col, 0.2)); strokeS(col, 1.2); line2(v.x + 5, y - 2, v.x + 11, y - 2, col, 1); line2(v.x + 5, y + 1.5, v.x + 9, y + 1.5, col, 1); }
}

// ───────────────────────── 标尺与泳道头（屏幕坐标） ─────────────────────────
function drawRuler() {
  c.fillStyle = rgba(P.panel, 0.94); c.fillRect(0, 0, W, RULER_H);
  c.fillStyle = P.line; c.fillRect(0, RULER_H - 1, W, 1);
  const k = view.k, ox = view.x, busy = [];
  let last = -Infinity;
  for (const g of scale.bridges) {
    const x = ox + ((g.x0 + g.x1) / 2) * k;
    if (x < HEAD_W - 40 || x > W + 40) continue;
    const s = (g.x1 - g.x0) * k > 44 ? `⋯ ${fmtDur(g.ms)} ⋯` : '⋯';
    const w = measure(s, 11, 400, true) + 14;
    if (x - w / 2 < last + 4) continue;
    last = x + w / 2;
    rr(x - w / 2, 5, w, 17, 8.5); fillS(P.bg); strokeS(P.line, 1);
    text(s, x, 14, { mono: true, color: P.sub, align: 'center' });
    busy.push([x - w / 2, x + w / 2]);
  }
  const step = 112 / k;
  let prevDay = '', prevS = '';
  const from = Math.max(0, Math.floor((HEAD_W - ox) / k / step));
  const to = Math.min(scale.max, (W - ox) / k);
  for (let i = from; i * step <= to + 0.1; i++) {
    const wx = i * step, sx = ox + wx * k, t = scale.t(wx);
    const day = md(t), fine = scale.t(wx + step) - t < 150e3;
    const s = day !== prevDay ? `${day} ${hm(t)}` : fine ? hms(t) : hm(t);
    const w = measure(s, 11, 400, true);
    if (sx < HEAD_W - 2 || s === prevS || busy.some(([a, z]) => sx + w + 6 > a && sx - 4 < z)) continue;
    prevDay = day; prevS = s;
    c.fillStyle = P.line; c.fillRect(sx, RULER_H - 7, 1, 6);
    text(s, sx + 4, 14, { mono: true, color: P.sub });
  }
  c.fillStyle = P.panel; c.fillRect(0, 0, HEAD_W, RULER_H - 1);
  text(M.g.project?.name || '', 10, 14, { weight: 600, max: HEAD_W - 18 });
}

function drawHeaders() {
  c.fillStyle = rgba(P.panel, 0.97); c.fillRect(0, RULER_H, HEAD_W, H - RULER_H); // 底下的图形别透上来压着字
  c.fillStyle = P.line; c.fillRect(HEAD_W - 1, RULER_H, 1, H - RULER_H);
  for (const L of M.lanes) {
    if (!L.vis) continue;
    const y0 = view.y + L.y * view.k, h = L.h * view.k, top = Math.max(y0, RULER_H), bot = Math.min(y0 + h, H);
    if (bot - top < 3) continue;
    const l = L.l, col = P[l.vendor] || P[l.actor] || (L.kind === 'artifacts' ? P.artifact : L.kind === 'git' ? P.git : L.kind === 'human' ? P.human : P.sub);
    c.fillStyle = col; c.fillRect(0, top + 1, 3, bot - top - 2);
    c.fillStyle = P.line; c.fillRect(0, Math.max(RULER_H, y0 + h), HEAD_W - 1, 1);
    const room = bot - top;
    if (room < 14) continue;
    const ly = Math.min(top + Math.min(14, room / 2), bot - 7);
    const tail = L.subs ? `${isOpen(L) ? '▾' : '▸'}${L.subs}` : '';
    const tw = tail ? measure(tail, 11, 400, true) + 8 : 0;
    const icon = { human: '🧑 ', artifacts: '📄 ', git: '🌳 ' }[L.kind] || '';
    text(icon + clean(l.label), 11, ly, { weight: 600, max: HEAD_W - 22 - tw });
    if (tail) text(tail, HEAD_W - 9, ly, { mono: true, color: P.sub, align: 'right' });
    if (room > 37) text(l.sublabel || [l.model, l.effort].filter(Boolean).join(' · '), 11, ly + 16, { color: P.sub, max: HEAD_W - 20 });
    if (room > 54 && l.branch) text(`⎇ ${clean(l.branch)}`, 11, ly + 32, { mono: true, color: P.sub, max: HEAD_W - 20 });
  }
}

// ───────────────────────── 主循环（只在需要时跑） ─────────────────────────
// 切到「改动」视图时画布整个被盖住，不画，也不接键盘
const covered = () => document.documentElement.dataset.view === 'changes';
function setView(view) {
  const next = view === 'changes' ? 'changes' : 'graph';
  if (document.documentElement.dataset.view === next) return;
  document.documentElement.dataset.view = next;
  $('bar').inert = $('stage').inert = covered();
  for (const pop of document.querySelectorAll('.pop:popover-open')) pop.hidePopover();
  hideTip();
  invalidate();
}
function kick() { if (!raf && !document.hidden && !covered()) raf = requestAnimationFrame(frame); }
function invalidate() { dirty = true; kick(); }
function frame(now) {
  raf = 0;
  const dt = clamp(now - lastT, 1, 50);
  lastT = now;
  let busy = stepView(now, dt);
  busy = stepLayout(now) || busy;
  const target = S.sel ? 1 : 0;
  if (S.mix !== target) {
    S.mix = reduced.matches ? target : clamp(S.mix + Math.sign(target - S.mix) * (dt / 180), 0, 1);
    if (S.mix === 0) S.rel = null;
    busy = true;
  }
  busy = stepReplay(dt) || busy;
  const ambient = !reduced.matches && M && (liveVisible || (S.sel && S.rel && M.draw.some(edgeRel)));
  // 纯氛围动画压到约 30fps 省电；交互仍按屏幕刷新率
  if (busy || dirty || (ambient && now - lastDraw >= 30)) {
    dirty = false; lastDraw = now;
    drawScene(now);
    drawMini();
  }
  if (busy || dirty || ambient) kick();
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) invalidate(); });

function stepView(now, dt) {
  let busy = false;
  if (viewAnim) {
    const a = viewAnim, p = ease(clamp((now - a.t0) / a.dur, 0, 1));
    const k = a.k0 * Math.pow(a.k1 / a.k0, p); // 缩放按指数插值，中心点按世界坐标插值
    const wx = lerp(a.c0[0], a.c1[0], p), wy = lerp(a.c0[1], a.c1[1], p);
    const sx = lerp(a.s0[0], a.s1[0], p), sy = lerp(a.s0[1], a.s1[1], p);
    view.k = k; view.x = sx - wx * k; view.y = sy - wy * k;
    if (p >= 1) { viewAnim = null; checkSemantic(a.s1[1]); }
    busy = true;
  }
  if (zoom) {
    const f = reduced.matches ? 1 : 1 - Math.exp(-dt / 55);
    let k = view.k * Math.pow(zoom.k / view.k, f);
    if (Math.abs(zoom.k / k - 1) < 0.002) k = zoom.k;
    view.x = zoom.x - ((zoom.x - view.x) * k) / view.k;
    view.y = zoom.y - ((zoom.y - view.y) * k) / view.k;
    view.k = k;
    checkSemantic(zoom.y);
    if (k === zoom.k) zoom = null;
    clampView(); busy = true;
  }
  if (inertia) {
    view.x += inertia.x * dt; view.y += inertia.y * dt;
    const f = Math.exp(-dt / 180);
    inertia.x *= f; inertia.y *= f;
    if (Math.hypot(inertia.x, inertia.y) < 0.02) inertia = null;
    clampView(); busy = true;
  }
  return busy;
}
function checkSemantic(sy) {
  const auto = S.auto ? view.k > AUTO_OUT : view.k > AUTO_IN;
  if (auto === S.auto) return;
  S.auto = auto;
  if (M && M.lanes.some((L) => L.subs && !S.expanded.has(L.id))) layout({ anim: true, anchorY: sy });
}
function clampView() {
  if (!M) return;
  view.x = clamp(view.x, HEAD_W + 80 - M.width * view.k, W - 80);
  view.y = clamp(view.y, RULER_H + 50 - M.height * view.k, H - 60);
}

const bottomInset = () => (R.on ? 40 : 0) + (S.funnel ? $('funnel').offsetHeight + 12 : 0);
function animateTo(k, wx, wy, sx, sy, dur = 420) {
  zoom = inertia = null;
  if (reduced.matches) { view.k = k; view.x = sx - wx * k; view.y = sy - wy * k; checkSemantic(sy); invalidate(); return; }
  // 起点：取目标世界点当前所在的屏幕位置
  viewAnim = { k0: view.k, k1: k, c0: [wx, wy], c1: [wx, wy], s0: [view.x + wx * view.k, view.y + wy * view.k], s1: [sx, sy], t0: performance.now(), dur };
  kick();
}
function fitView(opts = {}) {
  if (!M || !M.list.length) return;
  const aw = W - HEAD_W - 48, ah = H - RULER_H - 28 - bottomInset();
  let k = clamp(Math.min(aw / Math.max(M.width, 200), ah / Math.max(M.height, 100)), MIN_K, 1.15);
  let wx = M.width / 2, sx = HEAD_W + 24 + aw / 2, wy = M.height / 2, sy = RULER_H + 14 + ah / 2;
  if (opts.initial && k < 0.42) { // 初次打开尽量让五层与最近活跃流全貌可读，仅超大图才裁到最近活动区
    k = Math.max(k, 0.36);
    if (M.width * k > aw) { wx = M.width; sx = W - 26; }
    if (M.height * k > ah) { wy = M.height * 0.5; sy = RULER_H + 14 + ah * 0.5; }
  }
  if (opts.instant) { view.k = k; view.x = sx - wx * k; view.y = sy - wy * k; viewAnim = zoom = inertia = null; invalidate(); }
  else animateTo(k, wx, wy, sx, sy);
}
/** 让节点可见（必要时展开泳道、解除过滤），返回是否成功 */
function reveal(id) {
  const v = M.V.get(id);
  if (!v) return false;
  if (!v.vis) {
    if (M.pruned.has(id)) S.layers.pruned = true;
    for (const x of [v.n.vendor, v.lane.l.vendor]) S.hiddenVendors.delete(x);
    if (v.n.kind === 'subagent') S.expanded.set(v.lane.id, true);
    syncLayerInputs();
    layout();
  } else finishLayout();
  return v.vis;
}
function focusNode(id) {
  if (!M?.V.has(id)) { S.pendingFocus = id; return; }
  if (!reveal(id)) return;
  if (R.on && M.V.get(id).n.at > R.t) setReplayTime(M.V.get(id).n.at);
  const v = M.V.get(id), k = clamp(view.k, 0.8, 1.3);
  const bottom = Math.min(bottomInset(), H * 0.65);
  animateTo(k, v.x + Math.min(v.w, 400) / 2, v.y + v.h / 2, HEAD_W + (W - HEAD_W) / 2, RULER_H + (H - RULER_H - bottom) / 2);
}

// ───────────────────────── 选区与血缘 ─────────────────────────
function walk(adj, id) {
  const seen = new Set([id]), q = [id];
  for (let i = 0; i < q.length; i++) for (const t of adj.get(q[i]) || []) if (!seen.has(t)) { seen.add(t); q.push(t); }
  seen.delete(id);
  return seen;
}
function select(id, post = true) {
  if (id && !M?.V.has(id)) return;
  id = id || null;
  const changed = id !== S.sel;
  S.sel = id;
  if (id) {
    const up = walk(M.in, id), down = walk(M.out, id);
    for (const x of up) down.delete(x); // 派生又返回会成环，归上游
    S.rel = { id, up, down };
    $('pill').textContent = `血缘追踪中（上游 ${up.size} · 下游 ${down.size}） · 按 Esc 退出`;
  }
  $('pill').hidden = !id;
  if (!hasHost) renderInspector();
  if (S.funnel) markFunnelRow();
  if (post && changed) postHost({ type: 'select', nodeId: id });
  invalidate();
}

// ───────────────────────── 指针与键盘 ─────────────────────────
let press = null;
const pointers = new Map();
let pinch = null;
const local = (ev) => { const r = cv.getBoundingClientRect(); return [ev.clientX - r.left, ev.clientY - r.top]; };
const toWorld = (sx, sy) => [(sx - view.x) / view.k, (sy - view.y) / view.k];

function hitNode(sx, sy) {
  if (!M || sx < HEAD_W || sy < RULER_H) return null;
  const [wx, wy] = toWorld(sx, sy), m = 3 / view.k;
  let best = null, area = Infinity;
  for (const v of M.list) {
    if (!shown(v)) continue;
    const w = cutBar(v).w;
    if (wx < v.x - m || wx > v.x + w + m || wy < v.y - m || wy > v.y + v.h + m) continue;
    if (w * v.h <= area) { area = w * v.h; best = v; }
  }
  return best;
}
function hitEdge(sx, sy) {
  if (!M || sx < HEAD_W || sy < RULER_H) return null;
  const [wx, wy] = toWorld(sx, sy), tol = 6 / view.k;
  let best = null, dist = tol;
  for (const d of M.draw) {
    if (!shown(d.A) || !shown(d.B) || (R.on && d.e.at > R.t)) continue;
    const g = curve(d), p = g.p;
    const xs = g.git ? [g.a[0], g.z[0]] : [p[0], p[2], p[4], p[6]], ys = [p[1], p[3], p[5], p[7]];
    if (wx < Math.min(...xs) - tol || wx > Math.max(...xs) + tol || wy < Math.min(...ys) - tol || wy > Math.max(...ys) + tol) continue;
    const pts = g.git ? [g.a] : [];
    for (let i = 0; i <= 18; i++) pts.push(bez(p, i / 18));
    if (g.git) pts.push(g.z);
    for (let i = 1; i < pts.length; i++) {
      const [ax, ay] = pts[i - 1], dx = pts[i][0] - ax, dy = pts[i][1] - ay;
      const t = clamp(((wx - ax) * dx + (wy - ay) * dy) / (dx * dx + dy * dy || 1), 0, 1);
      const q = Math.hypot(wx - ax - t * dx, wy - ay - t * dy);
      if (q < dist) { dist = q; best = d; }
    }
  }
  return best;
}
const laneAt = (sy) => { const wy = (sy - view.y) / view.k; return sy > RULER_H && M ? M.lanes.find((L) => L.vis && wy >= L.y && wy <= L.y + L.h) : null; };
function toggleLane(L, sy) {
  if (!L?.subs) return false;
  S.expanded.set(L.id, !isOpen(L));
  layout({ anim: true, anchorY: sy });
  return true;
}

cv.addEventListener('pointerdown', (ev) => {
  if (ev.button > 1) return;
  const [x, y] = local(ev);
  try { cv.setPointerCapture(ev.pointerId); } catch { /* 合成事件没有可捕获的指针 */ }
  pointers.set(ev.pointerId, [x, y]);
  viewAnim = zoom = inertia = null;
  if (layoutAnim) layoutAnim.anchor = null;
  if (pointers.size === 2) {
    const [a, b] = [...pointers.values()];
    pinch = { d: Math.hypot(a[0] - b[0], a[1] - b[1]) || 1, k: view.k };
    press = null;
    return;
  }
  press = { x, y, lx: x, ly: y, t: performance.now(), vx: 0, vy: 0, moved: false };
  hideTip();
});
let moveRaf = 0, lastMove = null;
cv.addEventListener('pointermove', (ev) => {
  const [x, y] = local(ev);
  if (pointers.has(ev.pointerId)) pointers.set(ev.pointerId, [x, y]);
  if (pinch && pointers.size === 2) {
    const [a, b] = [...pointers.values()], mx = (a[0] + b[0]) / 2, my = (a[1] + b[1]) / 2;
    zoomAt(mx, my, clamp((pinch.k * Math.hypot(a[0] - b[0], a[1] - b[1])) / pinch.d, MIN_K, MAX_K));
    return;
  }
  if (press) {
    if (!press.moved && Math.hypot(x - press.x, y - press.y) > 4) { press.moved = true; cv.classList.add('drag'); }
    if (press.moved) {
      const now = performance.now(), dt = Math.max(1, now - press.t), dx = x - press.lx, dy = y - press.ly;
      press.vx = lerp(press.vx, dx / dt, 0.4); press.vy = lerp(press.vy, dy / dt, 0.4);
      press.t = now;
      view.x += dx; view.y += dy;
      clampView(); invalidate();
    }
    press.lx = x; press.ly = y;
    return;
  }
  lastMove = [x, y];
  if (!moveRaf) moveRaf = requestAnimationFrame(() => { moveRaf = 0; if (lastMove && !press) hover(...lastMove); });
});
function endPress(ev) {
  pointers.delete(ev.pointerId);
  if (pointers.size < 2) pinch = null;
  cv.classList.remove('drag');
  const p = press;
  press = null;
  if (!p || ev.type === 'pointercancel') return;
  if (p.moved) {
    if (performance.now() - p.t < 60 && Math.hypot(p.vx, p.vy) > 0.08 && !reduced.matches) { inertia = { x: p.vx, y: p.vy }; kick(); }
    return;
  }
  const [x, y] = local(ev);
  if (x < HEAD_W) { toggleLane(laneAt(y), y); return; }
  const v = hitNode(x, y);
  select(v ? v.id : null);
  if (v?.n.kind === 'burst_wave') openFunnel(M.waveByNode.get(v.id)?.id);
}
cv.addEventListener('pointerup', endPress);
cv.addEventListener('pointercancel', endPress);
cv.addEventListener('pointerleave', () => { lastMove = null; hideTip(); if (S.hover || S.hoverEdge) { S.hover = S.hoverEdge = null; invalidate(); } });
cv.addEventListener('dblclick', (ev) => {
  const [x, y] = local(ev);
  if (x < HEAD_W || !M) return; // 泳道头单击已经切换过
  const v = hitNode(x, y);
  if (v && v.n.kind !== 'burst_wave' && !(v.n.kind === 'session_turn' && v.lane.subs)) { postHost({ type: 'openNode', nodeId: v.id }); return; }
  if (!v || v.n.kind === 'session_turn') toggleLane(laneAt(y), y);
});

function zoomAt(x, y, k) { viewAnim = inertia = null; zoom = { x, y, k: clamp(k, MIN_K, MAX_K) }; kick(); }
cv.addEventListener('wheel', (ev) => {
  ev.preventDefault();
  hideTip();
  const unit = ev.deltaMode === 1 ? 16 : ev.deltaMode === 2 ? H : 1;
  const dx = ev.deltaX * unit, dy = ev.deltaY * unit;
  if (!ev.ctrlKey && (ev.shiftKey || Math.abs(dx) > Math.abs(dy))) {
    viewAnim = zoom = inertia = null;
    view.x -= dx || dy; clampView(); invalidate();
    return;
  }
  const [x, y] = local(ev);
  zoomAt(x, y, (zoom?.k ?? view.k) * Math.exp(-clamp(dy, -240, 240) * (ev.ctrlKey ? 0.008 : 0.0016)));
}, { passive: false });

function hover(x, y) {
  const v = hitNode(x, y), d = v ? null : hitEdge(x, y);
  const id = v ? v.id : null;
  const L = x < HEAD_W ? laneAt(y) : null;
  if (id !== S.hover || d !== S.hoverEdge) { S.hover = id; S.hoverEdge = d; invalidate(); }
  cv.classList.toggle('point', !!v || !!L?.subs);
  if (v) showTip(nodeTip(v), x, y);
  else if (d) showTip(edgeTip(d), x, y);
  else if (L) showTip(laneTip(L), x, y);
  else hideTip();
}

addEventListener('keydown', (ev) => {
  if (covered() || ev.ctrlKey || ev.metaKey || ev.altKey || ev.defaultPrevented) return;
  const t = ev.target, control = t instanceof Element && t.closest('button, input, summary');
  if (ev.key === ' ') { if (control) return; ev.preventDefault(); togglePlay(); return; }
  if (t instanceof HTMLInputElement && t.type === 'range' && ev.key.startsWith('Arrow')) return;
  switch (ev.key) {
    case 'f': case 'F': fitView(); break;
    case '+': case '=': zoomAt(HEAD_W + (W - HEAD_W) / 2, H / 2, (zoom?.k ?? view.k) * 1.3); break;
    case '-': case '_': zoomAt(HEAD_W + (W - HEAD_W) / 2, H / 2, (zoom?.k ?? view.k) / 1.3); break;
    case '1': case '2': case '3': case '4': setLens(['vendor', 'weight', 'burn', 'health'][ev.key - 1]); break;
    case 'Escape':
      if (document.querySelector('[popover]:popover-open')) return; // 浏览器会自己关
      if (S.funnel) closeFunnel(); else if (S.sel) select(null); else if (R.on) setReplay(false);
      break;
    case 'ArrowLeft': case 'ArrowRight': case 'ArrowUp': case 'ArrowDown': {
      if (control) return;
      viewAnim = inertia = null;
      view.x += { ArrowLeft: 80, ArrowRight: -80 }[ev.key] || 0;
      view.y += { ArrowUp: 80, ArrowDown: -80 }[ev.key] || 0;
      clampView(); invalidate();
      break;
    }
    default: return;
  }
  ev.preventDefault();
});

// ───────────────────────── 提示框 ─────────────────────────
const row = (cls, s) => (s ? el('div', { class: cls }, s) : null);
function nodeFacts(v) {
  const n = v.n, r = cacheRate(n);
  const dur = n.durationMs ?? (n.endAt ? n.endAt - n.at : null);
  return [
    ['时间', `${md(n.at)} ${hms(n.at)}${n.endAt && n.endAt !== n.at ? ` → ${hms(n.endAt)}` : ''}`],
    ['耗时', dur != null && dur > 0 ? fmtDur(dur) : null],
    ['等待吸收', n.absorbAt && n.endAt && n.absorbAt > n.endAt ? fmtDur(n.absorbAt - n.endAt) : null],
    ['Token', n.tokens ? `${fmtNum(n.tokens)}${r != null ? `（缓存 ${r}%）` : ''}` : null],
    ['回传', n.returnChars ? `${fmtNum(n.returnChars)} 字` : null],
    ['派遣', n.dispatchId != null ? `d${n.dispatchId} · ${n.dispatchMode || '—'}` : null],
    ['门禁', typeof n.gatesPassed === 'boolean' ? `${n.gatesPassed ? '✓ 通过' : '✗ 未通过'}${n.gateSummary ? ` · ${clean(n.gateSummary)}` : ''}` : null],
    ['诈尸拦截', n.staleRejections ? `${n.staleRejections} 次` : null],
    ['文件', clean(n.relPath || n.filePath) || null],
    ['改动', n.insertions != null || n.deletions != null ? `+${num(n.insertions)} / -${num(n.deletions)}` : null],
    ['文件状态', ART_STATUS[n.artifactStatus] || null],
    ['提交', n.shortSha || clean(n.commitSha).slice(0, 9) || null],
    ['分支', clean(n.branch) || null],
    ['信任分', n.trustScore != null ? String(n.trustScore) : null],
  ].filter(([, s]) => s);
}
function nodeHead(n) { return [KIND[n.kind] || n.kind, ACTOR[n.vendor || n.actor], clean(n.model), n.effort && clean(n.effort), n.status !== 'ok' && STATUS[n.status]].filter(Boolean).join(' · '); }
function nodeTip(v) {
  const n = v.n;
  const facts = nodeFacts(v).map(([k, s]) => row('m', `${k}  ${s}`));
  // 最强的一条证据：优先进入该节点的边
  const E = M.edges.filter((x) => (x.to === v.id || x.from === v.id) && x.e.evidence).sort((a, b) => ['exact', 'strong', 'inferred'].indexOf(a.conf) - ['exact', 'strong', 'inferred'].indexOf(b.conf))[0];
  return [row('t', n.kind === 'burst_wave' ? v.text : clean(n.label)), row('k', nodeHead(n)), ...facts, row('s', clean(n.summary).slice(0, 160)), E && row('m', `${CONF[E.conf]}：${clean(E.e.evidence)}`)];
}
function edgeTip(d) {
  const e = d.e;
  const w = [e.weightChars && `${fmtNum(e.weightChars)} 字`, e.weightTokens && `${fmtNum(e.weightTokens)} tok`, e.weightLines && `${fmtNum(e.weightLines)} 行`].filter(Boolean).join(' · ');
  return [row('t', `${EDGE[e.kind] || e.kind}${e.label ? ` · ${clean(e.label)}` : ''}`), row('k', `${clean(M.V.get(d.E.from).n.label).slice(0, 40)} → ${clean(M.V.get(d.E.to).n.label).slice(0, 40)}`), row('m', w), row('m', `${CONF[d.E.conf]}：${clean(e.evidence) || '无说明'}`)];
}
function laneTip(L) {
  const l = L.l;
  return [row('t', clean(l.label)), row('k', [clean(l.sublabel), clean(l.model), clean(l.effort)].filter(Boolean).join(' · ')), row('m', l.tokens ? `${fmtNum(l.tokens)} tok` : ''), row('m', clean(l.branch)), row('m', clean(l.worktreePath || l.cwd)), row('s', L.subs ? `单击${isOpen(L) ? '收起' : '展开'} ${L.subs} 个子代理` : '')];
}
function showTip(rows, x, y) {
  const tip = $('tip');
  tip.replaceChildren(...rows.filter(Boolean));
  tip.hidden = false;
  const w = tip.offsetWidth, h = tip.offsetHeight;
  const left = x + 16 + w > W - 8 ? x - w - 12 : x + 16, top = y + 18 + h > H - 8 ? y - h - 10 : y + 18;
  tip.style.transform = `translate(${Math.round(clamp(left, 8, Math.max(8, W - w - 8)))}px,${Math.round(clamp(top, 8, Math.max(8, H - h - 8)))}px)`;
}
function hideTip() { $('tip').hidden = true; }
let toastTimer = 0;
function toast(s) { const t = $('toast'); t.textContent = s; t.classList.add('on'); clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('on'), 2600); }

function renderInspector() {
  const box = $('inspector'), v = S.sel && M?.V.get(S.sel);
  box.hidden = !v;
  if (!v) return;
  const dl = el('dl');
  for (const [k, s] of nodeFacts(v)) dl.append(el('dt', null, k), el('dd', null, s));
  box.replaceChildren(
    el('button', { class: 'tool icon close', type: 'button', 'aria-label': '关闭详情', onclick: () => select(null) }, '✕'),
    el('h2', null, clean(v.n.label)), el('div', { class: 'k' }, nodeHead(v.n)), el('p', null, clean(v.n.summary)), dl);
}

// ───────────────────────── 汇流漏斗 ─────────────────────────
function openFunnel(waveId) {
  if (!waveId || !M.waves.has(waveId)) return;
  S.funnel = waveId;
  renderFunnel();
  const f = $('funnel');
  f.inert = false; f.classList.add('open');
  $('mini').hidden = true;
}
function closeFunnel() {
  if (!S.funnel) return;
  const f = $('funnel');
  const had = f.contains(document.activeElement);
  S.funnel = null;
  f.classList.remove('open'); f.inert = true;
  $('mini').hidden = !M?.list.length;
  if (had) cv.focus({ preventScroll: true });
}
const WEIGHT_FMT = { returnChars: (v) => `${fmtNum(v)} 字`, tokens: (v) => `${fmtNum(v)} tok`, impactScore: (v) => (v >= 10 ? Math.round(v) : num(v).toFixed(2).replace(/\.?0+$/, '') || '0') };

function memberRow(m, w) {
  const cross = m.kind === 'chorus_dispatch' || (M.lane.get(w.laneId)?.l.vendor && m.vendor !== M.lane.get(w.laneId).l.vendor);
  const top = m.isTopContributor || arr(w.topContributors).includes(m.nodeId);
  const bad = BAD.has(m.status);
  return el('button', { type: 'button', class: `member${cross ? ' cross' : ''}`, color: P[m.vendor] || P.sub, 'data-node': m.nodeId, title: clean(m.summary) || clean(m.label), onclick: () => { select(m.nodeId); focusNode(m.nodeId); } },
    el('span', { class: 'name' }, `${top ? '👑 ' : ''}${clean(m.label) || clean(m.role) || m.nodeId}`, el('small', null, [VENDOR[m.vendor], clean(m.model)].filter(Boolean).join(' · '))),
    el('span', { class: `val${bad ? ' bad' : ''}` }, bad ? STATUS[m.status] : WEIGHT_FMT[S.funnelWeight](num(m[S.funnelWeight]))));
}
const ROW_H = 34, ROW_GAP = 4;
function renderFunnel() {
  const w = M.waves.get(S.funnel);
  const all = arr(w.members).slice().sort((a, b) => num(b.impactScore) - num(a.impactScore));
  const isPruned = (m) => m.isPruned || arr(w.prunedIds).includes(m.nodeId) || BAD.has(m.status);
  const kept = all.filter((m) => !isPruned(m)), pruned = all.filter(isPruned);
  $('funnel-title').textContent = `⚡ ${PATTERN[w.pattern] || '波次'} · ${clean(w.label)}`;
  $('funnel-meta').replaceChildren(
    `${num(w.memberCount)} 成员 · ${num(w.crossVendorCount)} 跨厂 · ${fmtNum(w.totalTokens)} tok · 回传 ${fmtNum(w.totalReturnChars)} 字 · ${fmtDur(w.durationMs)}`,
    el('em', null, `压缩比 ${num(w.compressionRatio).toFixed(1)}x`));

  const left = el('div', { class: 'members' }, ...kept.map((m) => memberRow(m, w)));
  const svg = sankey(kept);
  const right = el('div', { class: 'outcome' },
    el('h3', null, `汇聚结论${w.synthesisChars ? `（${fmtNum(w.synthesisChars)} 字）` : ''}`),
    el('p', null, clean(w.synthesisSummary) || (w.runningCount > 0 ? '成员仍在运行，尚未汇聚。' : '后端没有给出结论摘要。')));
  const jump = (id) => { if (M.V.has(id)) { select(id); focusNode(id); } };
  if (w.synthesisNodeId && M.V.has(w.synthesisNodeId)) right.append(el('button', { class: 'chip', type: 'button', onclick: () => jump(w.synthesisNodeId) }, '定位结论节点'));
  const outs = [[arr(w.outputArtifactIds), '产出文件', 'chip'], [arr(w.outputMemoryIds), '沉淀记忆', 'chip mem']];
  for (const [ids, title, cls] of outs) {
    if (!ids.length) continue;
    right.append(el('h3', null, title), ...ids.map((id) => {
      const n = M.V.get(id)?.n;
      return el('button', { class: cls, type: 'button', title: clean(n?.relPath || n?.label || id), onclick: () => jump(id) }, n ? clean(n.relPath ? baseName(n.relPath) : n.label) : clean(id));
    }));
  }
  const body = [el('div', { class: 'sankey' }, left, svg, right)];
  if (pruned.length) body.push(el('details', { class: 'pruned' }, el('summary', null, `未采纳 / 失败 / 超时支流（${pruned.length}）`), el('div', { class: 'members' }, ...pruned.map((m) => memberRow(m, w)))));
  $('funnel-body').replaceChildren(...body);
  for (const b of $('funnel-weight').children) b.setAttribute('aria-pressed', String(b.dataset.v === S.funnelWeight));
  markFunnelRow();
}
/** 中列桑基流带；横向 0..100 拉伸，纵向与左列行高对齐 */
function sankey(members) {
  const h = Math.max(1, members.length) * (ROW_H + ROW_GAP) - ROW_GAP;
  const svg = svgEl('svg', { viewBox: `0 0 100 ${h}`, height: h, preserveAspectRatio: 'none', 'aria-hidden': 'true' });
  const vals = members.map((m) => Math.max(0, num(m[S.funnelWeight])));
  const max = Math.max(...vals, 1e-9), sum = vals.reduce((a, b) => a + b, 0) || 1;
  const total = clamp(h * 0.6, 24, 150), y0 = Math.max(0, Math.min(h / 2, 110) - total / 2);
  const rowY = (i) => i * (ROW_H + ROW_GAP) + ROW_H / 2;
  let acc = y0;
  members.forEach((m, i) => {
    const t = Math.max(1.5, (vals[i] / max) * (ROW_H - 6)), u = Math.max(0.8, (vals[i] / sum) * total), y = rowY(i);
    const d = `M0 ${y - t / 2}C50 ${y - t / 2} 50 ${acc} 96 ${acc}L96 ${acc + u}C50 ${acc + u} 50 ${y + t / 2} 0 ${y + t / 2}Z`;
    svg.append(svgEl('path', { d, fill: P[m.vendor] || P.sub, 'fill-opacity': 0.42 }));
    acc += u;
  });
  svg.append(svgEl('rect', { x: 96, y: y0, width: 2.5, height: Math.max(4, acc - y0), fill: P.human }));
  const idx = new Map(members.map((m, i) => [m.nodeId, i]));
  const done = new Set();
  members.forEach((m, i) => {
    for (const id of arr(m.peerTargets)) {
      const j = idx.get(id);
      if (j === undefined || j === i || done.has(`${Math.min(i, j)}-${Math.max(i, j)}`)) continue;
      done.add(`${Math.min(i, j)}-${Math.max(i, j)}`);
      const bulge = Math.min(34, 12 + Math.abs(i - j) * 5);
      svg.append(svgEl('path', { d: `M1 ${rowY(i)}C${bulge} ${rowY(i)} ${bulge} ${rowY(j)} 1 ${rowY(j)}`, fill: 'none', stroke: P.text, 'stroke-width': 1.2, 'stroke-dasharray': '3 3', 'vector-effect': 'non-scaling-stroke', 'stroke-opacity': 0.75 }));
      for (const q of [i, j]) svg.append(svgEl('path', { d: `M0 ${rowY(q)}l4 -4v8Z`, fill: P.text, 'fill-opacity': 0.8 }));
    }
  });
  return svg;
}
function markFunnelRow() { for (const b of $('funnel-body').querySelectorAll('.member')) b.classList.toggle('on', b.dataset.node === S.sel); }
$('funnel-close').addEventListener('click', closeFunnel);
$('funnel-weight').addEventListener('click', (ev) => { const b = ev.target.closest('button'); if (b && S.funnel) { S.funnelWeight = b.dataset.v; renderFunnel(); } });

// ───────────────────────── 时间机回放 ─────────────────────────
function buildEvents() {
  const ev = [];
  const who = (n) => (n.kind === 'chorus_dispatch' ? `${VENDOR[n.vendor] || 'Chorus'} d${n.dispatchId ?? '?'}` : n.kind === 'subagent' ? clean(n.agentType || n.label).slice(0, 18) : '');
  for (const { n } of M.list) {
    const w = who(n);
    ev.push({ t: n.at, s: w ? `${w} ${n.kind === 'subagent' ? '派生' : '派遣'}` : KIND[n.kind] || n.kind });
    if (w && n.endAt > n.at) ev.push({ t: n.endAt, s: `${w} 返回` });
    if (w && n.absorbAt > n.at) ev.push({ t: n.absorbAt, s: `${w} 被吸收` });
  }
  ev.sort((a, b) => a.t - b.t);
  // 同一秒内的事件合成一步
  const out = [];
  for (const e of ev) {
    const g = out[out.length - 1];
    if (g && e.t - g.t0 < 1000) { g.t = e.t; g.s.add(e.s); } else out.push({ t0: e.t, t: e.t, s: new Set([e.s]) });
  }
  return out;
}
function setReplay(on) {
  if (on && !M?.list.length) return;
  R.on = on; R.playing = false;
  $('btn-replay').setAttribute('aria-pressed', String(on));
  $('replay').classList.toggle('open', on);
  $('replay').inert = !on;
  document.documentElement.style.setProperty('--bottom', on ? '40px' : '0px');
  if (on) { R.t = M.maxAt; R.x = null; syncReplay(); } else cv.focus({ preventScroll: true });
  invalidate();
}
function setReplayTime(t) { R.t = clamp(t, M.minAt, M.maxAt); R.x = null; syncReplay(); invalidate(); }
function syncReplay() {
  const i = lastEvent();
  const names = i >= 0 ? [...R.events[i].s] : [];
  $('rp-caption').value = `${md(R.t)} ${hms(R.t)}${names.length ? ` · ${names.slice(0, 3).join(' / ')}${names.length > 3 ? ` 等 ${names.length} 项` : ''}` : ''}`;
  if (document.activeElement !== $('rp-range') || R.playing) $('rp-range').value = String(scale.max > 0 ? (scale.x(R.t) / scale.max) * 1000 : 1000);
  $('rp-range').setAttribute('aria-valuetext', $('rp-caption').value);
  const b = $('rp-play');
  b.textContent = R.playing ? '⏸' : '▶';
  b.setAttribute('aria-label', R.playing ? '暂停' : '播放');
}
function lastEvent() { let i = R.events.length - 1; while (i >= 0 && R.events[i].t0 > R.t) i--; return i; }
function togglePlay() {
  if (!M?.list.length) return;
  if (!R.on) setReplay(true);
  R.playing = !R.playing;
  if (R.playing && R.t >= M.maxAt - 1) R.t = M.minAt;
  R.x = null;
  syncReplay(); invalidate();
}
function stepEvent(dir) {
  if (!R.on) return;
  R.playing = false;
  const i = lastEvent();
  const j = dir > 0 ? i + 1 : R.events[i] && R.t > R.events[i].t + 1 ? i : i - 1;
  setReplayTime(R.events[clamp(j, 0, R.events.length - 1)].t);
  followCursor(true);
}
/** 按画面距离推进而不是按真实时间，这样静默空档会被一步跨过 */
function stepReplay(dt) {
  if (!R.on || !R.playing) return false;
  R.x = (R.x ?? scale.x(R.t)) + (dt / 1000) * 120 * R.speed;
  R.t = R.x >= scale.max ? M.maxAt : scale.t(R.x);
  if (R.x >= scale.max) R.playing = false;
  followCursor(false);
  syncReplay();
  return true;
}
function followCursor(jump) {
  if (press || viewAnim) return;
  const sx = view.x + scale.x(R.t) * view.k, hi = HEAD_W + (W - HEAD_W) * 0.75;
  if (sx > hi) view.x -= jump ? sx - hi : Math.min(sx - hi, 40);
  else if (sx < HEAD_W + 40) view.x += HEAD_W + 40 - sx;
}
$('rp-play').addEventListener('click', togglePlay);
$('rp-prev').addEventListener('click', () => stepEvent(-1));
$('rp-next').addEventListener('click', () => stepEvent(1));
$('rp-close').addEventListener('click', () => setReplay(false));
$('rp-range').addEventListener('input', (ev) => { if (R.on) { R.playing = false; R.t = clamp(scale.t((ev.target.value / 1000) * scale.max), M.minAt, M.maxAt); if (+ev.target.value >= 1000) R.t = M.maxAt; R.x = null; syncReplay(); invalidate(); } });
$('rp-speed').addEventListener('click', (ev) => { const b = ev.target.closest('button'); if (b) { R.speed = +b.dataset.v; for (const x of $('rp-speed').children) x.setAttribute('aria-pressed', String(x === b)); } });

// ───────────────────────── 缩略图 ─────────────────────────
const mini = $('mini-cv'), mx = mini.getContext('2d');
const miniBuf = document.createElement('canvas');
let miniDirty = true, miniKey = '';
function miniMap() { const w = 190, h = 104, k = Math.min((w - 12) / Math.max(M.width, 1), (h - 12) / Math.max(M.height, 1)); return { w, h, k, x: (w - M.width * k) / 2, y: (h - M.height * k) / 2 }; }
function drawMini() {
  const box = $('mini');
  if (!M?.list.length || box.hidden || box.classList.contains('off') || layoutAnim) return;
  const m = miniMap(), key = `${view.x}|${view.y}|${view.k}|${W}|${H}`;
  if (!miniDirty && key === miniKey) return;
  if (miniDirty) {
    miniBuf.width = mini.width = m.w * dpr; miniBuf.height = mini.height = m.h * dpr;
    const b = miniBuf.getContext('2d');
    b.setTransform(dpr, 0, 0, dpr, 0, 0);
    for (const v of M.list) { if (v.vis) { b.fillStyle = v.n.status !== 'ok' && BAD.has(v.n.status) ? P.critical : ownColor(v.n); b.fillRect(m.x + v.x * m.k, m.y + v.y * m.k, Math.max(1.5, v.w * m.k), Math.max(1.5, v.h * m.k)); } }
    miniDirty = false;
  }
  miniKey = key;
  mx.setTransform(1, 0, 0, 1, 0, 0);
  mx.clearRect(0, 0, mini.width, mini.height);
  mx.drawImage(miniBuf, 0, 0);
  mx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const x0 = clamp(m.x + ((HEAD_W - view.x) / view.k) * m.k, 1, m.w - 5), y0 = clamp(m.y + ((RULER_H - view.y) / view.k) * m.k, 1, m.h - 5);
  const x1 = clamp(m.x + ((W - view.x) / view.k) * m.k, x0 + 4, m.w - 1), y1 = clamp(m.y + ((H - view.y) / view.k) * m.k, y0 + 4, m.h - 1);
  mx.fillStyle = rgba(P.text, 0.08); mx.fillRect(x0, y0, x1 - x0, y1 - y0);
  mx.strokeStyle = P.sub; mx.lineWidth = 1; mx.strokeRect(x0, y0, x1 - x0, y1 - y0);
}
function miniMove(ev) {
  if (!M) return;
  const r = mini.getBoundingClientRect(), m = miniMap();
  viewAnim = zoom = inertia = null;
  view.x = HEAD_W + (W - HEAD_W) / 2 - ((ev.clientX - r.left - m.x) / m.k) * view.k;
  view.y = RULER_H + (H - RULER_H) / 2 - ((ev.clientY - r.top - m.y) / m.k) * view.k;
  clampView(); invalidate();
}
mini.addEventListener('pointerdown', (ev) => { try { mini.setPointerCapture(ev.pointerId); } catch { /* 同上 */ } miniMove(ev); });
mini.addEventListener('pointermove', (ev) => { if (ev.buttons & 1) miniMove(ev); });
$('mini-toggle').addEventListener('click', () => {
  const off = $('mini').classList.toggle('off'), b = $('mini-toggle');
  b.textContent = off ? '▴' : '▾'; b.title = off ? '展开缩略图' : '收起缩略图'; b.setAttribute('aria-expanded', String(!off));
  miniDirty = true; invalidate();
});

// ───────────────────────── 工具栏 ─────────────────────────
function press1(group, value) { for (const b of $(group).children) b.setAttribute('aria-pressed', String(b.dataset.v === value)); }
function setLens(v) { S.lens = v; press1('lens', v); invalidate(); }
function setTimeMode(v) {
  if (v === S.timeMode) return;
  S.timeMode = v; press1('timemode', v);
  if (!M) return;
  // 以画面中央的时刻为锚，切换后它仍在中央
  finishLayout();
  const sx = HEAD_W + (W - HEAD_W) / 2, t = scale.t((sx - view.x) / view.k);
  layout({ anim: true });
  const wy = (H / 2 - view.y) / view.k, x1 = scale.x(t);
  animateTo(view.k, x1, wy, sx, H / 2, 280);
}
$('lens').addEventListener('click', (ev) => { const b = ev.target.closest('button'); if (b) setLens(b.dataset.v); });
$('timemode').addEventListener('click', (ev) => { const b = ev.target.closest('button'); if (b) setTimeMode(b.dataset.v); });
$('btn-fit').addEventListener('click', () => fitView());
$('btn-replay').addEventListener('click', () => { setReplay(!R.on); if (R.on) $('rp-play').focus(); });
$('btn-changes').addEventListener('click', () => postHost({ type: 'changes', action: 'open' }));
$('btn-refresh').addEventListener('click', () => { if (hasHost) postHost({ type: 'refresh' }); else toast('离线快照无法刷新'); });
if (!hasHost) $('btn-refresh').hidden = true;
// 鼠标点完工具栏把焦点还给画布，空格键才会控制回放而不是重复点按钮
$('bar').addEventListener('click', (ev) => { const b = ev.target.closest('button'); if (ev.detail > 0 && b && !b.hasAttribute('popovertarget') && b.id !== 'btn-replay') cv.focus({ preventScroll: true }); });

for (const pop of document.querySelectorAll('.pop')) {
  pop.addEventListener('toggle', (ev) => {
    if (ev.newState !== 'open') return;
    const r = document.querySelector(`[popovertarget="${pop.id}"]`).getBoundingClientRect();
    pop.style.top = `${r.bottom + 6}px`;
    pop.style.left = `${clamp(r.right - pop.offsetWidth, 8, innerWidth - pop.offsetWidth - 8)}px`;
  });
}
function syncLayerInputs() {
  for (const i of $('pop-layers').querySelectorAll('input')) i.checked = i.dataset.layer ? S.layers[i.dataset.layer] : !S.hiddenVendors.has(i.dataset.vendor);
}
$('pop-layers').addEventListener('change', (ev) => {
  const i = ev.target;
  if (i.dataset.layer) S.layers[i.dataset.layer] = i.checked;
  else if (i.checked) S.hiddenVendors.delete(i.dataset.vendor); else S.hiddenVendors.add(i.dataset.vendor);
  layout({ anim: true });
});
$('pop-export').addEventListener('click', (ev) => {
  const f = ev.target.closest('button')?.dataset.format;
  if (!f) return;
  $('pop-export').hidePopover();
  if (!M) return toast('还没有可导出的图谱');
  if (hasHost) postHost({ type: 'export', format: f }); else exportLocal(f);
});
function renderStats() {
  const s = M.g.stats || {}, box = $('stats');
  box.replaceChildren();
  for (const [k, v] of [['会话', s.sessions], ['子代理', s.subagents], ['波次', s.burstWaves], ['跨厂', s.crossVendorDispatches], ['文件', s.filesOutput], ['Commit', s.commitsTotal]]) if (Number.isFinite(v)) box.append(k, el('b', null, fmtNum(v)));
  box.title = `${fmtNum(s.totalTokens)} tok · 待审批 ${num(s.approvalsPending)} · 未合入分支 ${num(s.unmergedBranches)} · 诈尸拦截 ${num(s.staleFenced)}`;
  const uncommitted = num(M.g.workingChanges?.total);
  $('btn-changes').hidden = !uncommitted;
  $('btn-changes').textContent = '未提交 ' + fmtNum(uncommitted);
  const warns = arr(M.g.warnings).map(clean).filter(Boolean);
  if (M.g.schemaVersion !== 1) warns.unshift(`图谱版本 ${clean(M.g.schemaVersion)} 与本界面（1）不一致，可能显示不全`);
  $('btn-warn').hidden = !warns.length;
  $('btn-warn').textContent = `⚠ ${warns.length}`;
  $('warn-list').replaceChildren(...warns.map((x) => el('li', null, x)));
}
function showEmpty(title, body) {
  $('empty').hidden = !title;
  $('empty-title').textContent = title || '';
  $('empty-text').textContent = body || '';
  $('mini').hidden = !!title || !!S.funnel;
}

// ───────────────────────── 本地导出（仅离线单文件模式） ─────────────────────────
const XML = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };
const xml = (s) => String(s).replace(/[&<>"]/g, (ch) => XML[ch]);

/** 最小的 Canvas 2D 替身：只实现本文件用到的方法，把绘制指令记成 SVG */
class SvgCtx {
  constructor(w, h) {
    Object.assign(this, { w, h, parts: [], defs: [], path: '', globalAlpha: 1, fillStyle: '', strokeStyle: '', lineWidth: 1, lineCap: 'butt', font: '', textAlign: 'left', dash: [], k: 1, ox: 0, oy: 0 });
  }
  setTransform(a, _b, _c, _d, e, f) { this.k = a; this.ox = e; this.oy = f; }
  X(x) { return +(x * this.k + this.ox).toFixed(2); }
  Y(y) { return +(y * this.k + this.oy).toFixed(2); }
  setLineDash(d) { this.dash = d; }
  beginPath() { this.path = ''; }
  moveTo(x, y) { this.path += `M${this.X(x)} ${this.Y(y)}`; }
  lineTo(x, y) { this.path += `L${this.X(x)} ${this.Y(y)}`; }
  bezierCurveTo(a, b, e, f, x, y) { this.path += `C${this.X(a)} ${this.Y(b)} ${this.X(e)} ${this.Y(f)} ${this.X(x)} ${this.Y(y)}`; }
  closePath() { this.path += 'Z'; }
  arc(x, y, r) { const q = +(r * this.k).toFixed(2), l = this.X(x - r), m = this.X(x + r), v = this.Y(y); this.path += `M${l} ${v}A${q} ${q} 0 1 1 ${m} ${v}A${q} ${q} 0 1 1 ${l} ${v}Z`; } // 本文件只画整圆
  roundRect(x, y, w, h, r) { const q = +(r * this.k).toFixed(2), l = this.X(x), t = this.Y(y), m = this.X(x + w), b = this.Y(y + h), A = `A${q} ${q} 0 0 1 `; this.path += `M${l + q} ${t}L${m - q} ${t}${A}${m} ${t + q}L${m} ${b - q}${A}${m - q} ${b}L${l + q} ${b}${A}${l} ${b - q}L${l} ${t + q}${A}${l + q} ${t}Z`; }
  paint(s) { return typeof s === 'string' ? s : `url(#${s.id})`; }
  get op() { return this.globalAlpha < 1 ? ` opacity="${this.globalAlpha.toFixed(3)}"` : ''; }
  fill() { this.parts.push(`<path d="${this.path}" fill="${this.paint(this.fillStyle)}"${this.op}/>`); }
  stroke() { this.parts.push(`<path d="${this.path}" fill="none" stroke="${this.paint(this.strokeStyle)}" stroke-width="${(this.lineWidth * this.k).toFixed(2)}" stroke-linecap="${this.lineCap}"${this.dash.length ? ` stroke-dasharray="${this.dash.map((d) => d * this.k).join(' ')}"` : ''}${this.op}/>`); }
  fillRect(x, y, w, h) { this.parts.push(`<rect x="${this.X(x)}" y="${this.Y(y)}" width="${Math.max(0, w * this.k)}" height="${Math.max(0, h * this.k)}" fill="${this.paint(this.fillStyle)}"${this.op}/>`); }
  fillText(s, x, y) {
    const [, weight, size, family] = /^(\S+) ([\d.]+)px (.+)$/.exec(this.font);
    const anchor = { left: 'start', center: 'middle', right: 'end' }[this.textAlign];
    this.parts.push(`<text x="${this.X(x)}" y="${this.Y(y)}" font-family="${xml(family)}" font-size="${size * this.k}" font-weight="${weight}" text-anchor="${anchor}" dominant-baseline="central" fill="${this.fillStyle}"${this.op}>${xml(s)}</text>`);
  }
  createLinearGradient(x0, y0, x1, y1) {
    const g = { id: `g${this.defs.length}`, stops: '', addColorStop(o, col) { this.stops += `<stop offset="${o}" stop-color="${col}"/>`; } };
    this.defs.push([g, this.X(x0), this.Y(y0), this.X(x1), this.Y(y1)]);
    return g;
  }
  toString() {
    const defs = this.defs.map(([g, a, b, d, e]) => `<linearGradient id="${g.id}" gradientUnits="userSpaceOnUse" x1="${a}" y1="${b}" x2="${d}" y2="${e}">${g.stops}</linearGradient>`).join('');
    return `<svg xmlns="${SVG_NS}" width="${this.w}" height="${this.h}" viewBox="0 0 ${this.w} ${this.h}"><defs>${defs}</defs>${this.parts.join('')}</svg>`;
  }
}
function exportSvg() {
  finishLayout();
  const keep = { W, H, dpr, hover: S.hover, ...view };
  const w = Math.ceil(M.width + HEAD_W + 120), h = Math.ceil(M.height + RULER_H + 40);
  const sc = new SvgCtx(w, h);
  try {
    c = sc; W = w; H = h; dpr = 1; S.hover = null;
    Object.assign(view, { x: HEAD_W + 30, y: RULER_H + 16, k: 1 });
    drawScene(0);
  } finally {
    c = cx; ({ W, H, dpr } = keep); S.hover = keep.hover;
    Object.assign(view, { x: keep.x, y: keep.y, k: keep.k });
    invalidate();
  }
  return sc.toString();
}
function exportMermaid() {
  const id = new Map(M.list.map((v, i) => [v.id, `n${i}`]));
  const lab = (s) => clean(s).replace(/["<>&#;`|{}[\]()]/g, ' ').slice(0, 60) || '—';
  const out = ['flowchart LR'];
  M.lanes.forEach((L, i) => {
    if (!L.vs.length) return;
    out.push(`  subgraph L${i}["${lab(L.l.label)}"]`);
    for (const v of L.vs) out.push(`    ${id.get(v.id)}["${lab(v.n.label)}"]`);
    out.push('  end');
  });
  for (const E of M.edges) out.push(`  ${id.get(E.from)} ${E.conf === 'exact' ? '-->' : '-.->'}|${EDGE[E.e.kind] || lab(E.e.kind)}| ${id.get(E.to)}`);
  return out.join('\n');
}
/** 把当前单文件页面重新写成字符串；样式与脚本必须已内联 */
function exportHtml() {
  if (document.querySelector('script[src], link[rel="stylesheet"]')) return null;
  const VOID = new Set(['meta', 'link', 'input', 'br', 'hr', 'img']);
  const ser = (node) => {
    if (node.nodeType === 3) return xml(node.data);
    if (node.nodeType !== 1) return '';
    const tag = node.localName;
    if (tag === 'script' && node.id === 'chorus-flow-data') return '';
    const attrs = [...node.attributes].map((a) => ` ${a.name}="${xml(a.value)}"`).join('');
    if (VOID.has(tag)) return `<${tag}${attrs}>`;
    const live = ['funnel-body', 'inspector', 'warn-list', 'stats'].includes(node.id); // 运行时内容，打开时会重画
    const kids = live ? '' : tag === 'script' || tag === 'style' ? node.textContent : [...node.childNodes].map(ser).join('');
    const data = tag === 'body' ? `<script id="chorus-flow-data" type="application/json">${JSON.stringify(raw).replace(/</g, '\\u003c')}</` + 'script>' : '';
    return `<${tag}${attrs}>${data}${kids}</${tag}>`;
  };
  return `<!doctype html>\n${ser(document.documentElement)}`;
}
function exportLocal(format) {
  const [content, mime, ext] = {
    svg: () => [exportSvg(), 'image/svg+xml', 'svg'],
    html: () => [exportHtml(), 'text/html', 'html'],
    mermaid: () => [exportMermaid(), 'text/plain', 'mmd'],
    json: () => [JSON.stringify(raw, null, 2), 'application/json', 'json'],
  }[format]();
  if (content == null) return toast('当前页面不是单文件版本，请在 Chorus 桌面端导出 HTML');
  const url = URL.createObjectURL(new Blob([content], { type: `${mime};charset=utf-8` }));
  const name = clean(M.g.project?.name).replace(/[\\/:*?"<>|]+/g, '_') || 'chorus';
  el('a', { href: url, download: `${name}-flow.${ext}` }).click();
  setTimeout(() => URL.revokeObjectURL(url), 10e3);
}

// ───────────────────────── 装载数据与消息 ─────────────────────────
let needFit = false; // 宿主可能在页面还没显示（尺寸为 0）时就推来图谱，等有尺寸再适配
function setGraph(g) {
  if (!g || typeof g !== 'object' || !Array.isArray(g.nodes)) {
    if (!M) showEmpty('图谱数据无法识别', '收到的内容不是 Chorus Flow 图谱。请刷新，或检查 Chorus 版本是否一致。');
    else toast('收到的图谱无法识别，已保留当前画面');
    return;
  }
  const same = M && M.g.project?.projectId === g.project?.projectId;
  // 刷新同一项目：记住离画面中心最近的节点，重排后让它留在原处
  let anchor = null;
  if (same && M.list.length) {
    finishLayout();
    const [wx, wy] = toWorld(HEAD_W + (W - HEAD_W) / 2, H / 2);
    const ids = new Set(g.nodes.map((n) => n?.id));
    let best = Infinity;
    for (const v of M.list) {
      if (!v.vis || !ids.has(v.id)) continue;
      const d = Math.hypot(v.x - wx, v.y - wy);
      if (d < best) { best = d; anchor = { id: v.id, sx: view.x + v.x * view.k, sy: view.y + v.y * view.k }; }
    }
  }
  const wasEmpty = !M || !M.list.length;
  const atEnd = R.on && M && R.t >= M.maxAt;
  raw = g;
  M = buildModel(g);
  layoutAnim = null;
  if (!same) {
    S.expanded.clear(); S.hiddenVendors.clear(); S.auto = view.k > AUTO_IN;
    S.sel = S.rel = null; S.mix = 0; S.hover = S.hoverEdge = null;
    $('pill').hidden = true; $('inspector').hidden = true;
    closeFunnel();
    if (R.on) setReplay(false);
    defaultLayers();
  }
  S.hover = S.hoverEdge = null;
  hideTip();
  R.events = buildEvents();
  if (R.on) { if (!M.list.length) setReplay(false); else R.t = atEnd ? M.maxAt : clamp(R.t, M.minAt, M.maxAt); R.x = null; }
  layout();
  renderStats();
  showEmpty(M.list.length ? '' : '暂时没有会话或提交记录', g.workingChanges?.total
    ? '点击上方「未提交」查看当前文件变化。' : '在常用 Agent 中开始工作后，回到这里刷新。');
  if (!M.list.length) { miniDirty = true; invalidate(); return; }
  if (!same || wasEmpty) { needFit = W < 50; if (!needFit) fitView({ initial: true, instant: true }); }
  else if (anchor && M.V.get(anchor.id)?.vis) { const v = M.V.get(anchor.id); viewAnim = zoom = null; view.x = anchor.sx - v.x * view.k; view.y = anchor.sy - v.y * view.k; }
  if (S.sel) { if (M.V.has(S.sel)) select(S.sel, false); else select(null); }
  if (S.funnel) { if (M.waves.has(S.funnel)) renderFunnel(); else closeFunnel(); }
  if (S.pendingFocus && M.V.has(S.pendingFocus)) { const id = S.pendingFocus; S.pendingFocus = null; select(id, false); focusNode(id); }
}
function setTheme(mode) {
  if (mode !== 'dark' && mode !== 'light') return;
  document.documentElement.dataset.theme = mode;
  readPalette();
  miniDirty = true;
  if (S.funnel) renderFunnel();
  invalidate();
}
function onMessage(data) {
  if (typeof data === 'string') { try { data = JSON.parse(data); } catch { return; } }
  if (!data || typeof data !== 'object') return;
  switch (data.type) {
    case 'graph': setGraph(data.data); break;
    case 'theme': setTheme(data.mode); break;
    case 'view': setView(data.view); break;
    case 'focus': if (typeof data.nodeId === 'string') { select(data.nodeId, false); focusNode(data.nodeId); } break;
    case 'select': select(typeof data.nodeId === 'string' ? data.nodeId : null, false); break;
  }
}
host?.addEventListener?.('message', (ev) => onMessage(ev.data));
// 调试入口只认本窗口自己发的消息，防止被嵌入时外层页面塞数据
addEventListener('message', (ev) => { if (ev.source === window) onMessage(ev.data); });

function resize() {
  const r = $('stage').getBoundingClientRect();
  const nd = devicePixelRatio || 1;
  if (nd !== dpr) miniDirty = true;
  W = Math.max(1, r.width); H = Math.max(1, r.height); dpr = nd;
  cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr);
  dirty = true;
  if (M && needFit && W >= 50) { needFit = false; fitView({ initial: true, instant: true }); }
  else if (M) clampView();
  drawScene(performance.now()); // 改尺寸会清空画布，立刻补画避免闪一下
  kick();
}
function bootstrapData() {
  if (window.__CHORUS_FLOW_BOOTSTRAP__) return window.__CHORUS_FLOW_BOOTSTRAP__;
  for (const s of document.querySelectorAll('script[id="chorus-flow-data"]')) {
    if (!s.textContent.trim()) continue;
    try { return JSON.parse(s.textContent); } catch { return {}; }
  }
  return null;
}
function init() {
  if (!hasHost) {
    const mq = matchMedia('(prefers-color-scheme: light)');
    setTheme(mq.matches ? 'light' : 'dark');
    mq.addEventListener('change', () => setTheme(mq.matches ? 'light' : 'dark'));
  }
  readPalette();
  // 从另存的 HTML 打开时，页面可能带着保存瞬间的开合状态
  for (const id of ['funnel', 'replay']) { $(id).classList.remove('open'); $(id).inert = true; }
  document.documentElement.style.removeProperty('--bottom');
  for (const id of ['inspector', 'pill', 'tip']) $(id).hidden = true;
  press1('lens', S.lens); press1('timemode', S.timeMode); press1('rp-speed', '1');
  $('btn-replay').setAttribute('aria-pressed', 'false');
  syncLayerInputs();
  resize();
  new ResizeObserver(resize).observe($('stage'));
  let data = bootstrapData();
  if (data && data.type === 'graph' && data.data) data = data.data;
  if (data) setGraph(data);
  else if (hasHost) showEmpty('正在读取项目信息流…', '');
  else showEmpty('没有图谱数据', '这个页面需要由 Chorus 桌面端打开，或使用桌面端「导出 → 交互 HTML」得到的文件。');
  postHost({ type: 'ready' });
}
// 内联导出时数据块可能排在本脚本之后，等整页解析完再启动
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
