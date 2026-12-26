import { closeSync, existsSync, fstatSync, openSync, readSync, statSync } from 'node:fs';
import path from 'node:path';
import { hasColumn } from '../core/db.js';
import { CIRCUIT_THRESHOLD, ChorusError } from '../core/types.js';
import { cdCommand, quoteArg, type CommandBuilder } from './commands.js';
import { auditLabel } from './labels.js';
import type { ReadOnlyDb, Row } from './readonly.js';
import { stalledPlans } from './stalled.js';
import type {
  ActivityPage,
  ApprovalView,
  AttentionItem,
  AuditView,
  BoardEntryView,
  CommandAction,
  DispatchDetailView,
  DispatchPage,
  DispatchView,
  GateView,
  HandoffView,
  OverviewView,
  PanelDispatchStatus,
  PanelVendor,
  SessionCursorView,
  TaskDetailView,
  TaskSummaryView,
  TokenUsage,
  UsageBucket,
  UsageReport,
} from './types.js';

// 把数据库里的行拼成 src/panel/types.ts 规定的视图。全部只读。

const FINAL_MAX = 64 * 1024;
const DIFF_MAX = 200 * 1024;
const RECENT_LIMIT = 12;
const QUESTION_LIMIT = 50;
const ENRICH_BATCH = 500;
const PATCH_SCAN_MAX = 1024 * 1024;
// 任务详情最多带这么多：派遣取最新的，布告板取全部硬约束加最新的其他条目
const TASK_DISPATCH_LIMIT = 200;
const TASK_BOARD_LIMIT = 300;
const TASK_APPROVAL_LIMIT = 100;
const STAT_FILES_MAX = 200;
const STAT_NAME_MAX = 80;

export interface ViewContext {
  home: string;
  isDefaultHome: boolean;
  now: () => Date;
  commands: () => CommandBuilder;
}

interface Enrich {
  run: Record<string, unknown> | null;
  write: Record<string, unknown> | null;
  stale: number;
  questions: number;
  artifactCommit: string | null;
}

const str = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));
const num = (v: unknown): number | null => (v === null || v === undefined || v === '' ? null : Number(v));

function json(v: unknown, fallback: unknown = null): unknown {
  if (typeof v !== 'string') return fallback;
  try {
    return JSON.parse(v);
  } catch {
    return fallback;
  }
}

function obj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function firstLine(text: string, max = 140): string {
  const line = text.trim().split(/\r?\n/)[0] ?? '';
  return line.length > max ? line.slice(0, max - 1) + '…' : line;
}

// 只读需要的那一段：日志再大也只按偏移读 max 字节，不把整个文件读进内存
function readText(file: string, max: number, keep: 'head' | 'tail'): { text: string | null; truncated: boolean } {
  let fd: number;
  try {
    fd = openSync(file, 'r');
  } catch {
    return { text: null, truncated: false };
  }
  let size: number;
  let part: Buffer;
  try {
    size = fstatSync(fd).size;
    const len = Math.min(size, max);
    part = Buffer.alloc(len);
    readSync(fd, part, 0, len, keep === 'head' ? 0 : size - len);
  } finally {
    closeSync(fd);
  }
  if (size <= max) return { text: part.toString('utf8'), truncated: false };
  // 切在多字节字符中间时丢掉残缺的那一点
  return { text: part.toString('utf8').replace(/^�+|�+$/g, ''), truncated: true };
}

// 旧版本没记 write_checked 时，从留档的补丁里粗算改动统计
export function statFromPatch(patch: string): { stat: string; files: number } {
  const files: { name: string; add: number; del: number }[] = [];
  let cur: { name: string; add: number; del: number } | null = null;
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) {
      const m = / b\/(.+)$/.exec(line);
      cur = { name: m?.[1] ?? '?', add: 0, del: 0 };
      files.push(cur);
      continue;
    }
    if (!cur || line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('+')) cur.add++;
    else if (line.startsWith('-')) cur.del++;
  }
  if (!files.length) return { stat: '', files: 0 };
  // 输出也有预算：最多列 STAT_FILES_MAX 个文件，文件名最多占 STAT_NAME_MAX 列
  const shown = files.slice(0, STAT_FILES_MAX);
  const width = Math.min(STAT_NAME_MAX, Math.max(...shown.map((f) => f.name.length)));
  const name = (n: string) => (n.length > width ? '…' + n.slice(n.length - width + 1) : n.padEnd(width));
  const lines = shown.map((f) => ` ${name(f.name)} | ${f.add + f.del} ${'+'.repeat(Math.min(f.add, 40))}${'-'.repeat(Math.min(f.del, 40))}`);
  if (files.length > shown.length) lines.push(` … 还有 ${files.length - shown.length} 个文件`);
  const add = files.reduce((a, f) => a + f.add, 0);
  const del = files.reduce((a, f) => a + f.del, 0);
  lines.push(` ${files.length} file${files.length > 1 ? 's' : ''} changed, ${add} insertion${add === 1 ? '' : 's'}(+), ${del} deletion${del === 1 ? '' : 's'}(-)`);
  return { stat: lines.join('\n'), files: files.length };
}

function localDate(ts: string): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function emptyBucket(): UsageBucket {
  return { dispatches: 0, succeeded: 0, failed: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, costUsd: null, durationMs: 0, withoutUsage: 0 };
}

function toUsage(v: unknown): TokenUsage | null {
  const u = obj(v);
  if (!u || typeof u.inputTokens !== 'number' || typeof u.outputTokens !== 'number') return null;
  return {
    inputTokens: u.inputTokens,
    cachedInputTokens: typeof u.cachedInputTokens === 'number' ? u.cachedInputTokens : 0,
    outputTokens: u.outputTokens,
    costUsd: typeof u.costUsd === 'number' ? u.costUsd : null,
  };
}

export class PanelViews {
  constructor(
    private readonly db: ReadOnlyDb,
    private readonly ctx: ViewContext,
  ) {}

  // 写给某个 worker 的留言不是在问用户。老库可能还没有收件人这一列，只读连接也不能替它加
  private hasRecipient = false;
  private notMail(alias = ''): string {
    const db = this.db.open();
    this.hasRecipient ||= db !== null && hasColumn(db, 'board_entries', 'recipient');
    return this.hasRecipient ? ` AND ${alias}recipient IS NULL` : '';
  }

  private get logDir(): string {
    return path.join(this.ctx.home, 'logs');
  }

  private nowMs(): number {
    return this.ctx.now().getTime();
  }

  private nowIso(): string {
    return this.ctx.now().toISOString();
  }

  private titles(): Map<string, string> {
    return new Map(this.db.all('SELECT task_id, title FROM tasks').map((r) => [String(r.task_id), String(r.title)]));
  }

  // ---------------- 派遣 ----------------

  private enrich(ids: number[]): Map<number, Enrich> {
    const m = new Map<number, Enrich>();
    const at = (id: number) => {
      let e = m.get(id);
      if (!e) m.set(id, (e = { run: null, write: null, stale: 0, questions: 0, artifactCommit: null }));
      return e;
    };
    // 分批查：一个任务的派遣再多，IN 列表也不会超过 SQLite 的绑定参数上限
    for (let i = 0; i < ids.length; i += ENRICH_BATCH) {
      const batch = ids.slice(i, i + ENRICH_BATCH);
      const ph = batch.map(() => '?').join(',');
      for (const r of this.db.all(
        `SELECT dispatch_id, event, detail_json FROM audit_log WHERE dispatch_id IN (${ph}) AND event IN ('run_finished','write_checked','stale_dispatch') ORDER BY id ASC`,
        ...batch,
      )) {
        const e = at(Number(r.dispatch_id));
        if (r.event === 'run_finished') e.run = obj(json(r.detail_json));
        else if (r.event === 'write_checked') e.write = obj(json(r.detail_json));
        else e.stale++;
      }
      for (const r of this.db.all(
        `SELECT dispatch_id, kind, refs_json, author FROM board_entries WHERE dispatch_id IN (${ph}) AND kind IN ('question','artifact_ref')`,
        ...batch,
      )) {
        const e = at(Number(r.dispatch_id));
        if (r.kind === 'question') e.questions++;
        else if (r.author === 'chorus') {
          const refs = json(r.refs_json, []);
          if (Array.isArray(refs) && typeof refs[1] === 'string') e.artifactCommit = refs[1];
        }
      }
    }
    return m;
  }

  // 旧版本没记 run_finished 时，从后台 runner 的日志开头找交接包那一行（只读前 64 KB）
  private handoffFromRunnerLog(dispatchId: number): HandoffView | null {
    const text = readText(path.join(this.logDir, `d${dispatchId}.runner.log`), 64 * 1024, 'head').text;
    if (text === null) return null;
    let last: RegExpExecArray | null = null;
    const re = /handoff (fresh|resume)，约 (\d+) tokens，含 (\d+) 条，省略 (\d+) 条/g;
    for (let m = re.exec(text); m; m = re.exec(text)) last = m;
    if (!last) return null;
    return { mode: last[1] as 'fresh' | 'resume', estimatedTokens: Number(last[2]), includedEntries: Number(last[3]), droppedEntries: Number(last[4]) };
  }

  private dispatchView(r: Row, titles: Map<string, string>, enrich: Map<number, Enrich>, activeIds: Set<number>): DispatchView {
    const id = Number(r.dispatch_id);
    const taskId = String(r.task_id);
    const status = String(r.status) as PanelDispatchStatus;
    const mode = r.mode === 'write' ? 'write' : 'read';
    const e = enrich.get(id) ?? { run: null, write: null, stale: 0, questions: 0, artifactCommit: null };
    const startedAt = str(r.started_at);
    const endedAt = str(r.ended_at);
    let durationMs: number | null = null;
    if (startedAt) {
      const end = endedAt ? Date.parse(endedAt) : status === 'running' || status === 'pending' ? this.nowMs() : null;
      if (end !== null) durationMs = Math.max(0, end - Date.parse(startedAt));
    }
    const run = e.run;
    const write = e.write;
    const h = obj(run?.handoff);
    const handoff: HandoffView | null = h
      ? {
          mode: h.mode === 'resume' ? 'resume' : 'fresh',
          estimatedTokens: Number(h.estimatedTokens ?? 0),
          includedEntries: Number(h.includedEntries ?? 0),
          droppedEntries: Number(h.droppedEntries ?? 0),
        }
      : this.handoffFromRunnerLog(id);
    const worktreePath = str(r.worktree_path);
    const branch = str(write?.branch) ?? (mode === 'write' && worktreePath ? `chorus/${taskId}/d${id}` : null);
    let diffStat = str(write?.diffStat);
    let filesChanged = num(write?.filesChanged);
    if (mode === 'write' && diffStat === null) {
      // 旧记录的兜底：补丁不超过 1 MB 才现算，再大就不显示统计
      const patch = readText(path.join(this.logDir, `d${id}.diff`), PATCH_SCAN_MAX, 'head');
      if (patch.text !== null && !patch.truncated) {
        const s = statFromPatch(patch.text);
        diffStat = s.stat || null;
        filesChanged = s.files;
      }
    }
    const gates: GateView[] = Array.isArray(write?.gates)
      ? (write!.gates as unknown[]).map((g) => {
          const x = obj(g) ?? {};
          return { command: String(x.command ?? ''), passed: x.passed === true, exitCode: num(x.exitCode), timedOut: x.timedOut === true, durationMs: num(x.durationMs), output: str(x.output) };
        })
      : [];
    const summary = str(r.summary);
    return {
      dispatchId: id,
      taskId,
      taskTitle: titles.get(taskId) ?? taskId,
      vendor: String(r.vendor) as PanelVendor,
      profile: String(r.profile ?? 'default'),
      mode,
      status,
      isActive: activeIds.has(id),
      createdAt: String(r.created_at),
      startedAt,
      endedAt,
      durationMs,
      summary: summary && summary.trim() ? summary : null,
      error: str(r.error),
      hasQuestion: e.questions > 0 || (summary?.startsWith('（有问题待回答）') ?? false),
      worktreePath,
      branch,
      commit: str(write?.commit) ?? e.artifactCommit,
      diffStat,
      filesChanged,
      gates,
      handoff,
      resumed: run ? run.resumed === true : null,
      model: str(run?.model),
      effort: str(run?.effort),
      usage: toUsage(run?.usage),
      staleRejections: e.stale,
    };
  }

  private dispatchViews(rows: Row[]): DispatchView[] {
    const titles = this.titles();
    const enrich = this.enrich(rows.map((r) => Number(r.dispatch_id)));
    const active = new Set(this.db.all('SELECT active_dispatch_id FROM tasks WHERE active_dispatch_id IS NOT NULL').map((r) => Number(r.active_dispatch_id)));
    return rows.map((r) => this.dispatchView(r, titles, enrich, active));
  }

  // ---------------- 任务 ----------------

  // 连续失败次数，和 ChorusStore.isCircuitOpen 同一语义：熔断重置基线和最近一次成功之后的失败次数；
  // 被放弃、结果未知的派遣既不计数也不打断。一条 SQL 算完，不再在 JS 里限量扫描（限量会少算，2026-12-09 Codex 复查指出）
  private failureCounts(taskId?: string): Map<string, number> {
    const rows = this.db.all(
      `SELECT t.task_id AS task_id, (
         SELECT COUNT(*) FROM dispatches d
         WHERE d.task_id = t.task_id AND d.status = 'failed'
           AND d.dispatch_id > MAX(t.circuit_reset_after,
                 COALESCE((SELECT MAX(s.dispatch_id) FROM dispatches s WHERE s.task_id = t.task_id AND s.status = 'succeeded'), 0))
       ) AS failures
       FROM tasks t ${taskId ? 'WHERE t.task_id = ?' : ''}`,
      ...(taskId ? [taskId] : []),
    );
    return new Map(rows.map((r) => [String(r.task_id), Number(r.failures ?? 0)]));
  }

  // 每个进行中任务的最后一次派遣状态
  private lastStatusOfOpenTasks(): Map<string, Row> {
    return new Map(
      this.db
        .all(
          `SELECT d.* FROM dispatches d
           JOIN (SELECT task_id, MAX(dispatch_id) AS m FROM dispatches GROUP BY task_id) x ON x.m = d.dispatch_id
           JOIN tasks t ON t.task_id = d.task_id
           WHERE t.status = 'open'`,
        )
        .map((r) => [String(r.task_id), r]),
    );
  }

  private taskSummary(
    t: Row,
    ctx: { counts: Map<string, Row>; approvals: Map<string, number>; questions: Map<string, number>; last: Map<string, DispatchView>; failures: Map<string, number> },
  ): TaskSummaryView {
    const taskId = String(t.task_id);
    const c = ctx.counts.get(taskId);
    const failures = ctx.failures.get(taskId) ?? 0;
    const gates = json(t.gates_json, []);
    return {
      taskId,
      title: String(t.title),
      goal: String(t.goal),
      status: String(t.status) as TaskSummaryView['status'],
      coordinator: String(t.coordinator),
      repoPath: str(t.repo_path),
      baseRef: str(t.base_ref),
      gates: Array.isArray(gates) ? gates.map(String) : [],
      createdAt: String(t.created_at),
      updatedAt: String(t.updated_at),
      activeDispatchId: num(t.active_dispatch_id),
      circuitOpen: failures >= CIRCUIT_THRESHOLD,
      recentFailures: failures,
      counts: {
        dispatches: Number(c?.total ?? 0),
        running: Number(c?.running ?? 0),
        succeeded: Number(c?.succeeded ?? 0),
        failed: Number(c?.failed ?? 0),
        unknown: Number(c?.unknown ?? 0),
        pendingApprovals: ctx.approvals.get(taskId) ?? 0,
        openQuestions: ctx.questions.get(taskId) ?? 0,
      },
      lastDispatch: ctx.last.get(taskId) ?? null,
    };
  }

  // 任务摘要要的统计；给了 taskId 就只算这一个任务（详情页不必为一个任务扫全库）
  private summaryContext(taskId?: string): {
    counts: Map<string, Row>;
    approvals: Map<string, number>;
    questions: Map<string, number>;
    last: Map<string, DispatchView>;
    failures: Map<string, number>;
  } {
    const where = taskId ? 'AND task_id = ?' : '';
    const p = taskId ? [taskId] : [];
    const counts = new Map(
      this.db
        .all(
          `SELECT task_id, COUNT(*) AS total,
                  SUM(status IN ('pending','running')) AS running,
                  SUM(status = 'succeeded') AS succeeded,
                  SUM(status = 'failed') AS failed,
                  SUM(status = 'unknown') AS unknown
           FROM dispatches WHERE 1 = 1 ${where} GROUP BY task_id`,
          ...p,
        )
        .map((r) => [String(r.task_id), r]),
    );
    const approvals = new Map(
      this.db
        .all(`SELECT task_id, COUNT(*) AS n FROM approvals WHERE status = 'pending' AND expires_at >= ? ${where} GROUP BY task_id`, this.nowIso(), ...p)
        .map((r) => [String(r.task_id), Number(r.n)]),
    );
    const questions = new Map(
      this.db
        .all(`SELECT task_id, COUNT(*) AS n FROM board_entries WHERE kind = 'question' AND status = 'open'${this.notMail()} ${where} GROUP BY task_id`, ...p)
        .map((r) => [String(r.task_id), Number(r.n)]),
    );
    const lastRows = this.db.all(`SELECT * FROM dispatches WHERE dispatch_id IN (SELECT MAX(dispatch_id) FROM dispatches WHERE 1 = 1 ${where} GROUP BY task_id)`, ...p);
    const last = new Map(this.dispatchViews(lastRows).map((d) => [d.taskId, d]));
    return { counts, approvals, questions, last, failures: this.failureCounts(taskId) };
  }

  tasks(status: 'open' | 'done' | 'cancelled' | 'all' = 'open'): TaskSummaryView[] {
    const rows =
      status === 'all'
        ? this.db.all('SELECT * FROM tasks ORDER BY updated_at DESC')
        : this.db.all('SELECT * FROM tasks WHERE status = ? ORDER BY updated_at DESC', status);
    const ctx = this.summaryContext();
    return rows.map((t) => this.taskSummary(t, ctx));
  }

  private boardView(r: Row): BoardEntryView {
    const refs = json(r.refs_json, []);
    return {
      seq: Number(r.seq),
      entryId: String(r.entry_id),
      kind: String(r.kind) as BoardEntryView['kind'],
      body: String(r.body),
      refs: Array.isArray(refs) ? refs.map(String) : [],
      status: String(r.status) as BoardEntryView['status'],
      author: String(r.author),
      to: str(r.recipient),
      dispatchId: num(r.dispatch_id),
      createdAt: String(r.created_at),
    };
  }

  private approvalView(r: Row, titles: Map<string, string>): ApprovalView {
    const pending = r.status === 'pending';
    const expired = pending && String(r.expires_at) < this.nowIso();
    const id = String(r.approval_id);
    const c = this.ctx.commands();
    const hint = r.kind === 'ambiguity' ? '也可以由协调者 Agent 经 MCP 回答' : '要在你自己打开的终端里运行，会请你再输入一遍审批 id 确认';
    return {
      approvalId: id,
      taskId: String(r.task_id),
      taskTitle: titles.get(String(r.task_id)) ?? String(r.task_id),
      dispatchId: num(r.dispatch_id),
      kind: r.kind === 'ambiguity' ? 'ambiguity' : 'human_permission',
      action: String(r.action),
      scope: String(r.scope),
      status: expired ? 'expired' : (String(r.status) as ApprovalView['status']),
      decidedBy: str(r.decided_by),
      decidedVia: str(r.decided_via),
      createdAt: String(r.created_at),
      expiresAt: String(r.expires_at),
      decidedAt: str(r.decided_at),
      actions: pending && !expired ? [c.build('批准', ['approve', id], hint), c.build('拒绝', ['deny', id], hint)] : [],
    };
  }

  task(taskId: string): TaskDetailView {
    const t = this.db.get('SELECT * FROM tasks WHERE task_id = ?', taskId);
    if (!t) throw new ChorusError('not_found', `没有任务 ${taskId}`);
    const summary = this.taskSummary(t, this.summaryContext(taskId));
    const titles = this.titles();
    // 硬约束永远全带；其余条目只带最新的 TASK_BOARD_LIMIT 条，按 seq 正序
    const board = this.db
      .all(
        `SELECT * FROM board_entries WHERE task_id = ? AND (kind = 'contract' OR seq IN (
           SELECT seq FROM board_entries WHERE task_id = ? AND kind != 'contract' ORDER BY seq DESC LIMIT ?))
         ORDER BY seq ASC`,
        taskId,
        taskId,
        TASK_BOARD_LIMIT,
      )
      .map((r) => this.boardView(r));
    const dispatches = this.dispatchViews(this.db.all('SELECT * FROM dispatches WHERE task_id = ? ORDER BY dispatch_id DESC LIMIT ?', taskId, TASK_DISPATCH_LIMIT));
    const approvals = this.db
      .all('SELECT * FROM approvals WHERE task_id = ? ORDER BY created_at DESC LIMIT ?', taskId, TASK_APPROVAL_LIMIT)
      .map((r) => this.approvalView(r, titles));
    // 限量没带上的条数，前端据此提示「还有 N 条更早的」
    const totalOf = (sql: string) => Number(this.db.get(sql, taskId)?.n ?? 0);
    const omitted = {
      dispatches: Math.max(0, summary.counts.dispatches - dispatches.length),
      boardEntries: Math.max(0, totalOf("SELECT COUNT(*) AS n FROM board_entries WHERE task_id = ? AND kind != 'contract'") - board.filter((b) => b.kind !== 'contract').length),
      approvals: Math.max(0, totalOf('SELECT COUNT(*) AS n FROM approvals WHERE task_id = ?') - approvals.length),
    };
    const sessions: SessionCursorView[] = this.db.all('SELECT * FROM provider_sessions WHERE task_id = ? ORDER BY updated_at DESC', taskId).map((r) => {
      const synced = Number(r.last_synced_board_seq ?? 0);
      return {
        vendor: String(r.vendor) as PanelVendor,
        profile: String(r.profile),
        nativeSessionId: String(r.native_session_id),
        workdir: String(r.workdir),
        lastSyncedBoardSeq: synced,
        // 用库里的真实条数，不受上面布告板截断的影响
        behindBy: Number(this.db.get('SELECT COUNT(*) AS n FROM board_entries WHERE task_id = ? AND seq > ?', taskId, synced)?.n ?? 0),
        updatedAt: String(r.updated_at),
      };
    });
    const c = this.ctx.commands();
    const actions: CommandAction[] = [c.build('看简报', ['task', 'brief', taskId], '换窗口接管时看：硬约束、最新进展、未决问题、产物')];
    if (summary.status === 'open') {
      const last = dispatches[0];
      if (last) {
        actions.push(c.build(`再派一次 ${last.vendor}（${last.mode === 'write' ? '写' : '读'}）`, ['dispatch', taskId, '--vendor', last.vendor, '--mode', last.mode, '--detach'], "加 --instruction '…' 说明这次要做什么"));
      } else {
        actions.push(c.build('派遣只读审查', ['dispatch', taskId, '--vendor', 'codex', '--mode', 'read', '--detach'], '--vendor 可换成 agy 或 claude'));
      }
      actions.push(c.build('认领协调权', ['task', 'claim', taskId, '--window', '<窗口名>'], '把 <窗口名> 换成你现在用的主窗口，如 claude-code、codex、agy'));
      if (summary.circuitOpen) actions.push(c.build('重置熔断', ['reset-circuit', taskId], '连续失败 3 次后熔断；确认问题解决了再重置'));
      actions.push(c.build('关闭任务', ['task', 'close', taskId, '--status', 'done'], '不再继续就关掉，它会从「需要你」里消失'));
    }
    return { ...summary, board, dispatches, omitted, approvals, sessions, actions };
  }

  // ---------------- 需要你 ----------------

  attention(): AttentionItem[] {
    const nowIso = this.nowIso();
    const c = this.ctx.commands();
    const titles = this.titles();
    const open = new Map(this.db.all("SELECT * FROM tasks WHERE status = 'open'").map((t) => [String(t.task_id), t]));
    const title = (taskId: string) => titles.get(taskId) ?? taskId;
    const approvals: AttentionItem[] = [];
    const unknown: AttentionItem[] = [];
    const broken: AttentionItem[] = [];
    const questions: AttentionItem[] = [];

    for (const r of this.db.all("SELECT * FROM approvals WHERE status = 'pending' AND expires_at >= ? ORDER BY expires_at ASC", nowIso)) {
      const taskId = String(r.task_id);
      if (!open.has(taskId)) continue;
      const a = this.approvalView(r, titles);
      approvals.push({
        key: `approval:${a.approvalId}`,
        kind: 'approval',
        tone: 'caution',
        taskId,
        taskTitle: title(taskId),
        dispatchId: a.dispatchId,
        vendor: null,
        title: a.action,
        detail: `范围：${a.scope}`,
        createdAt: a.createdAt,
        expiresAt: a.expiresAt,
        actions: a.actions,
      });
    }

    for (const r of this.db.all("SELECT * FROM dispatches WHERE status = 'unknown' ORDER BY dispatch_id DESC")) {
      const taskId = String(r.task_id);
      if (!open.has(taskId)) continue;
      const id = Number(r.dispatch_id);
      unknown.push({
        key: `unknown:d${id}`,
        kind: 'unknown',
        tone: 'caution',
        taskId,
        taskTitle: title(taskId),
        dispatchId: id,
        vendor: String(r.vendor) as PanelVendor,
        title: `d${id} 结果未知，等你对账`,
        detail: str(r.error),
        createdAt: String(r.ended_at ?? r.started_at ?? r.created_at),
        expiresAt: null,
        actions: [
          c.build('对账为成功', ['reconcile', taskId, String(id), '--outcome', 'succeeded'], '先去 worktree 里确认它确实做完了'),
          c.build('对账为失败', ['reconcile', taskId, String(id), '--outcome', 'failed'], '算一次失败，计入熔断'),
        ],
      });
    }

    const failureMap = this.failureCounts();
    const lastMap = this.lastStatusOfOpenTasks();
    for (const [taskId, t] of open) {
      const failures = failureMap.get(taskId) ?? 0;
      const last = lastMap.get(taskId);
      if (failures >= CIRCUIT_THRESHOLD) {
        broken.push({
          key: `circuit:${taskId}`,
          kind: 'circuit_open',
          tone: 'critical',
          taskId,
          taskTitle: title(taskId),
          dispatchId: last ? Number(last.dispatch_id) : null,
          vendor: last ? (String(last.vendor) as PanelVendor) : null,
          title: `连续失败 ${failures} 次，已熔断`,
          detail: last ? str(last.error) : null,
          createdAt: String(last?.ended_at ?? t.updated_at),
          expiresAt: null,
          actions: [c.build('重置熔断', ['reset-circuit', taskId], '确认问题解决了再重置；之后才能继续派遣')],
        });
      } else if (last && last.status === 'failed') {
        const id = Number(last.dispatch_id);
        broken.push({
          key: `failed:d${id}`,
          kind: 'failed',
          tone: 'critical',
          taskId,
          taskTitle: title(taskId),
          dispatchId: id,
          vendor: String(last.vendor) as PanelVendor,
          title: `d${id} ${String(last.vendor)} 失败`,
          detail: str(last.error),
          createdAt: String(last.ended_at ?? last.created_at),
          expiresAt: null,
          actions: [
            c.build('再派一次', ['dispatch', taskId, '--vendor', String(last.vendor), '--mode', String(last.mode), '--detach'], "加 --instruction '…' 说明这次怎么改"),
            c.build('关闭任务', ['task', 'close', taskId, '--status', 'cancelled'], '不打算继续就关掉'),
          ],
        });
      }
    }

    for (const r of this.db.all(
      `SELECT b.*, d.vendor AS dispatch_vendor FROM board_entries b
       JOIN tasks t ON t.task_id = b.task_id
       LEFT JOIN dispatches d ON d.dispatch_id = b.dispatch_id
       WHERE b.kind = 'question' AND b.status = 'open' AND t.status = 'open'${this.notMail('b.')}
       ORDER BY b.seq DESC LIMIT ?`,
      QUESTION_LIMIT,
    )) {
      const taskId = String(r.task_id);
      const body = String(r.body);
      const entryId = String(r.entry_id);
      const dispatchId = num(r.dispatch_id);
      questions.push({
        key: `question:${entryId}`,
        kind: 'question',
        tone: 'caution',
        taskId,
        taskTitle: title(taskId),
        dispatchId,
        vendor: r.dispatch_vendor ? (String(r.dispatch_vendor) as PanelVendor) : null,
        title: firstLine(body),
        detail: body.trim().includes('\n') || body.trim().length > 140 ? body : null,
        createdAt: String(r.created_at),
        expiresAt: null,
        actions: [
          c.build('回答', ['post', taskId, '--kind', 'contract', '--body', '<你的回答>'], '回答会作为硬约束进下一次交接包'),
          c.build('标记已解决', ['mark', entryId, '--status', 'resolved'], null),
        ],
      });
    }

    const byNewest = (a: AttentionItem, b: AttentionItem) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0);
    return [...approvals, ...unknown, ...broken.sort(byNewest), ...questions, ...this.stalled()];
  }

  private stalled(): AttentionItem[] {
    const db = this.db.open();
    if (!db) return [];
    const c = this.ctx.commands();
    return stalledPlans(db, this.ctx.home, this.ctx.now()).map((p) => ({
      key: p.key,
      kind: 'stalled',
      tone: 'caution',
      taskId: p.taskId,
      taskTitle: p.title,
      dispatchId: null,
      vendor: null,
      title: `停了 ${p.minutes} 分钟以上：${p.steps.map((s) => `${s.id} ${s.state}`).join('；')}`,
      detail: `没人在跑，也没人接着往下走。回主窗口说一声，或者自己启动下一步。${p.limited ? `自动接力已经到上限（派了 ${p.limited.used} 次，上限 ${p.limited.max}）。` : ''}`,
      createdAt: p.since,
      expiresAt: null,
      actions: [
        c.build('看进度', ['workflow', 'status', p.workflowId], null),
        ...p.steps
          .filter((s) => s.canRun)
          .map((s) =>
            s.mode === 'write'
              ? c.build(`启动 ${s.id}`, ['workflow', 'run', p.workflowId, s.id, '--allow-write'], '在独立的 worktree 里改，不会自动合并')
              : c.build(`启动 ${s.id}`, ['workflow', 'run', p.workflowId, s.id], null),
          ),
        c.build('收尾', ['workflow', 'close', p.workflowId], '不打算继续就收掉：做完的步骤留着，没做的取消，它会从「需要你」里消失'),
      ],
    }));
  }

  // ---------------- 总览 ----------------

  starterActions(): CommandAction[] {
    const c = this.ctx.commands();
    return [
      c.build('建第一个任务', ['task', 'create', '--title', '<标题>', '--goal', '<一句话目标>', '--repo', '<git 仓库目录>', '--gate', 'npm test'], '--repo 和 --gate 可选；写任务需要绑定 git 仓库，门禁命令退出码非 0 就打回'),
      c.build('看全部命令', ['help'], null),
    ];
  }

  // 给 bridge 的 rev 方法和 changed 事件用的计数：几条聚合查询，不构造整份「需要你」列表；口径和 attention() 一致
  counts(): { attention: number; running: number } {
    const n = (sql: string, ...p: string[]) => Number(this.db.get(sql, ...p)?.n ?? 0);
    const approvals = n(
      "SELECT COUNT(*) AS n FROM approvals a JOIN tasks t ON t.task_id = a.task_id WHERE a.status = 'pending' AND a.expires_at >= ? AND t.status = 'open'",
      this.nowIso(),
    );
    const unknown = n("SELECT COUNT(*) AS n FROM dispatches d JOIN tasks t ON t.task_id = d.task_id WHERE d.status = 'unknown' AND t.status = 'open'");
    const questions = Math.min(
      QUESTION_LIMIT,
      n(`SELECT COUNT(*) AS n FROM board_entries b JOIN tasks t ON t.task_id = b.task_id WHERE b.kind = 'question' AND b.status = 'open' AND t.status = 'open'${this.notMail('b.')}`),
    );
    const failures = this.failureCounts();
    const last = this.lastStatusOfOpenTasks();
    let broken = 0;
    for (const t of this.db.all("SELECT task_id FROM tasks WHERE status = 'open'")) {
      const id = String(t.task_id);
      if ((failures.get(id) ?? 0) >= CIRCUIT_THRESHOLD || last.get(id)?.status === 'failed') broken++;
    }
    return { attention: approvals + unknown + broken + questions + this.stalled().length, running: n("SELECT COUNT(*) AS n FROM dispatches WHERE status IN ('pending','running')") };
  }

  overview(): OverviewView {
    const since = new Date(this.nowMs() - 24 * 3_600_000).toISOString();
    const attention = this.attention();
    const running = this.dispatchViews(this.db.all("SELECT * FROM dispatches WHERE status IN ('pending','running') ORDER BY dispatch_id DESC"));
    const recent = this.dispatchViews(
      this.db.all(`SELECT * FROM dispatches WHERE status NOT IN ('pending','running') ORDER BY COALESCE(ended_at, created_at) DESC, dispatch_id DESC LIMIT ${RECENT_LIMIT}`),
    );
    const tasks = this.tasks('open');
    const d24 = this.db.get("SELECT COUNT(*) AS n, SUM(status = 'failed') AS f FROM dispatches WHERE created_at >= ?", since);
    let tokens24h = 0;
    let cost24h: number | null = null;
    for (const r of this.db.all("SELECT detail_json FROM audit_log WHERE event = 'run_finished' AND ts >= ?", since)) {
      const u = toUsage(obj(json(r.detail_json))?.usage);
      if (!u) continue;
      tokens24h += u.inputTokens + u.outputTokens;
      if (u.costUsd !== null) cost24h = (cost24h ?? 0) + u.costUsd;
    }
    return {
      generatedAt: this.nowIso(),
      home: this.ctx.home,
      isDefaultHome: this.ctx.isDefaultHome,
      attention,
      running,
      recent,
      tasks,
      totals: {
        openTasks: tasks.length,
        running: running.length,
        attention: attention.length,
        dispatches24h: Number(d24?.n ?? 0),
        failed24h: Number(d24?.f ?? 0),
        tokens24h,
        costUsd24h: cost24h === null ? null : Math.round(cost24h * 10_000) / 10_000,
      },
      starterActions: this.starterActions(),
    };
  }

  // ---------------- 历史 ----------------

  dispatches(q: { limit?: number; before?: number; vendor?: string; status?: string; task?: string } = {}): DispatchPage {
    const limit = Math.max(1, Math.min(200, q.limit ?? 50));
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (q.before) {
      where.push('dispatch_id < ?');
      params.push(q.before);
    }
    if (q.vendor) {
      where.push('vendor = ?');
      params.push(q.vendor);
    }
    if (q.status) {
      where.push('status = ?');
      params.push(q.status);
    }
    if (q.task) {
      where.push('task_id = ?');
      params.push(q.task);
    }
    const rows = this.db.all(`SELECT * FROM dispatches ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY dispatch_id DESC LIMIT ?`, ...params, limit + 1);
    const more = rows.length > limit;
    const items = this.dispatchViews(rows.slice(0, limit));
    return { items, nextBefore: more ? items[items.length - 1]!.dispatchId : null };
  }

  private auditView(r: Row): AuditView {
    const detail = json(r.detail_json);
    const dispatchId = num(r.dispatch_id);
    const { label, tone } = auditLabel(String(r.event), detail, dispatchId);
    return { id: Number(r.id), ts: String(r.ts), taskId: str(r.task_id), dispatchId, event: String(r.event), label, tone, detail };
  }

  dispatch(dispatchId: number): DispatchDetailView {
    const r = this.db.get('SELECT * FROM dispatches WHERE dispatch_id = ?', dispatchId);
    if (!r) throw new ChorusError('not_found', `没有派遣 d${dispatchId}`);
    const [d] = this.dispatchViews([r]);
    const view = d!;
    const run = this.enrich([dispatchId]).get(dispatchId)?.run ?? null;
    let instruction = str(run?.instruction);
    let timeoutMs = num(run?.timeoutMs);
    const specFile = path.join(this.ctx.home, 'runs', `d${dispatchId}.json`);
    if (!run && existsSync(specFile)) {
      const spec = obj(json(readText(specFile, 64 * 1024, 'head').text));
      instruction = str(spec?.instruction);
      timeoutMs = num(spec?.timeoutMs);
    }
    const final = readText(path.join(this.logDir, `d${dispatchId}.final.md`), FINAL_MAX, 'tail');
    const diff = view.mode === 'write' ? readText(path.join(this.logDir, `d${dispatchId}.diff`), DIFF_MAX, 'head') : { text: null, truncated: false };
    const board = this.db.all('SELECT * FROM board_entries WHERE dispatch_id = ? ORDER BY seq ASC', dispatchId).map((x) => this.boardView(x));
    const titles = this.titles();
    const approvals = this.db.all('SELECT * FROM approvals WHERE dispatch_id = ? ORDER BY created_at DESC', dispatchId).map((x) => this.approvalView(x, titles));
    const events = this.db.all('SELECT * FROM audit_log WHERE dispatch_id = ? ORDER BY id ASC LIMIT 200', dispatchId).map((x) => this.auditView(x));
    const c = this.ctx.commands();
    const actions: CommandAction[] = [];
    const task = this.db.get('SELECT repo_path FROM tasks WHERE task_id = ?', view.taskId);
    if (view.status === 'running' || view.status === 'pending') {
      actions.push(c.build('放弃这次派遣', ['abandon', view.taskId, String(dispatchId), '--reason', '<原因>'], '围栏立即生效，后台 worker 会被终止；之后它的回报都不算数'));
    }
    if (view.status === 'unknown') {
      actions.push(c.build('对账为成功', ['reconcile', view.taskId, String(dispatchId), '--outcome', 'succeeded'], null));
      actions.push(c.build('对账为失败', ['reconcile', view.taskId, String(dispatchId), '--outcome', 'failed'], null));
    }
    if (view.worktreePath && existsSync(view.worktreePath)) {
      actions.push(c.raw('进入 worktree', cdCommand(view.worktreePath), '这次派遣的现场，改动都在这里'));
    }
    if (view.mode === 'write' && view.status === 'succeeded' && view.branch && view.commit && task?.repo_path) {
      actions.push(
        c.raw('合并到当前分支', `git -C ${quoteArg(String(task.repo_path))} merge --no-ff ${quoteArg(view.branch)}`, '合并权在你：确认门禁通过、看过 diff 再合并'),
      );
    }
    return {
      dispatch: view,
      instruction,
      timeoutMs,
      finalText: final.text,
      finalTruncated: final.truncated,
      diff: diff.text,
      diffTruncated: diff.truncated,
      board,
      approvals,
      events,
      actions,
    };
  }

  activity(q: { limit?: number; before?: number; task?: string; dispatch?: number; event?: string } = {}): ActivityPage {
    const limit = Math.max(1, Math.min(500, q.limit ?? 100));
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (q.before) {
      where.push('id < ?');
      params.push(q.before);
    }
    if (q.task) {
      where.push('task_id = ?');
      params.push(q.task);
    }
    if (q.dispatch) {
      where.push('dispatch_id = ?');
      params.push(q.dispatch);
    }
    if (q.event) {
      where.push('event = ?');
      params.push(q.event);
    }
    const rows = this.db.all(`SELECT * FROM audit_log ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ?`, ...params, limit + 1);
    const more = rows.length > limit;
    const items = rows.slice(0, limit).map((r) => this.auditView(r));
    return { items, nextBefore: more ? items[items.length - 1]!.id : null };
  }


  usage(days = 14): UsageReport {
    const span = Math.max(1, Math.min(90, Math.floor(days)));
    const today = new Date(this.nowMs());
    const start = new Date(today.getFullYear(), today.getMonth(), today.getDate() - (span - 1));
    const runs = new Map<number, Record<string, unknown>>();
    for (const r of this.db.all("SELECT dispatch_id, detail_json FROM audit_log WHERE event = 'run_finished' AND ts >= ? ORDER BY id ASC", start.toISOString())) {
      const d = obj(json(r.detail_json));
      if (d && r.dispatch_id !== null) runs.set(Number(r.dispatch_id), d);
    }
    const byDay = new Map<string, Partial<Record<PanelVendor, UsageBucket>>>();
    for (let i = 0; i < span; i++) {
      const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
      byDay.set(localDate(d.toISOString()), {});
    }
    const byVendor: Partial<Record<PanelVendor, UsageBucket>> = {};
    const total = emptyBucket();
    const add = (b: UsageBucket, r: Row, u: TokenUsage | null) => {
      b.dispatches++;
      if (r.status === 'succeeded') b.succeeded++;
      if (r.status === 'failed') b.failed++;
      if (r.started_at && r.ended_at) b.durationMs += Math.max(0, Date.parse(String(r.ended_at)) - Date.parse(String(r.started_at)));
      if (u) {
        b.inputTokens += u.inputTokens;
        b.cachedInputTokens += u.cachedInputTokens;
        b.outputTokens += u.outputTokens;
        if (u.costUsd !== null) b.costUsd = Math.round(((b.costUsd ?? 0) + u.costUsd) * 10_000) / 10_000;
      } else {
        b.withoutUsage++;
      }
    };
    for (const r of this.db.all('SELECT * FROM dispatches WHERE created_at >= ? ORDER BY dispatch_id ASC', start.toISOString())) {
      const vendor = String(r.vendor) as PanelVendor;
      const u = toUsage(runs.get(Number(r.dispatch_id))?.usage);
      const day = byDay.get(localDate(String(r.created_at)));
      if (day) add((day[vendor] ??= emptyBucket()), r, u);
      add((byVendor[vendor] ??= emptyBucket()), r, u);
      add(total, r, u);
    }
    const dates = [...byDay.keys()];
    return {
      days: span,
      from: dates[0]!,
      to: dates[dates.length - 1]!,
      byDay: dates.map((date) => ({ date, byVendor: byDay.get(date)! })),
      byVendor,
      total,
    };
  }

  // bridge 轮询用：库有新提交、设置文件或记忆快照被改、或者过了半分钟（审批倒计时会自己过期），rev 都会变
  rev(configFile: string): string {
    const mtimeOf = (f: string) => (existsSync(f) ? Math.floor(statSync(f).mtimeMs) : 0);
    const mtime = mtimeOf(configFile);
    const memMtime =
      mtimeOf(path.join(this.ctx.home, 'memory', 'shallow.md')) ^
      mtimeOf(path.join(this.ctx.home, 'memory', 'memory-config.json'));
    const dbFile = this.db.dbPath;
    const exists = existsSync(dbFile) ? 1 : 0;
    return `${exists}.${this.db.dataVersion()}.${mtime}.${memMtime}.${Math.floor(this.nowMs() / 30_000)}`;
  }
}
