import { randomBytes } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { openDatabase, resolveDbPath } from './db.js';
import { isAlive } from './proc.js';
import {
  BOARD_BODY_MAX,
  BOARD_KINDS,
  BOARD_REFS_MAX,
  BOARD_SEARCH_MAX,
  BOARD_VISIT_MAX,
  CIRCUIT_THRESHOLD,
  ChorusError,
  NON_TERMINAL_DISPATCH,
  NOTIFICATION_KINDS,
  VENDORS,
  type Approval,
  type ApprovalStatus,
  type AuditEvent,
  type BoardEntry,
  type BoardHit,
  type BoardKind,
  type ChorusWindow,
  type ConfirmDeliveryInput,
  type CreateDispatchInput,
  type CreateTaskInput,
  type Decider,
  type Dispatch,
  type DispatchReport,
  type DispatchStatus,
  type EntryStatus,
  type Notification,
  type NotifyInput,
  type OpenWindowInput,
  type PostEntryInput,
  type ProviderSession,
  type Reader,
  type RequestApprovalInput,
  type StoreOptions,
  type Task,
  type TaskBrief,
  type TaskStatus,
  type Vendor,
} from './types.js';

type Row = Record<string, SQLInputValue>;

const BASE36 = '0123456789abcdefghijklmnopqrstuvwxyz';

/** 没人认领的任务，coordinator 就是它：命令行建任务又没写 --coordinator */
export const UNCLAIMED = 'unknown';

// 被同事提问叫醒的派遣只是答话，不算这一步自己的结果；收到回复后接着干的（reply）才算。靠幂等键区分，不加列。
const WAKE_PREFIX = 'chorus:wake:';
const REPLY_PREFIX = 'chorus:reply:';
export const wakeKey = (entryId: string): string => WAKE_PREFIX + entryId;
export const replyKey = (entryId: string): string => REPLY_PREFIX + entryId;
export const isChat = (d: Dispatch): boolean => d.idemKey?.startsWith(WAKE_PREFIX) ?? false;
export const isContinuation = (d: Dispatch): boolean => d.idemKey?.startsWith(REPLY_PREFIX) ?? false;

function randomId(prefix: string): string {
  const bytes = randomBytes(8);
  let out = '';
  for (const b of bytes) out += BASE36[b % 36];
  return prefix + out;
}

function isNonTerminal(status: DispatchStatus): boolean {
  return NON_TERMINAL_DISPATCH.includes(status);
}

function str(v: SQLInputValue): string {
  return v === null || v === undefined ? '' : String(v);
}
function strOrNull(v: SQLInputValue): string | null {
  return v === null || v === undefined ? null : String(v);
}
function numOrNull(v: SQLInputValue): number | null {
  return v === null || v === undefined ? null : Number(v);
}

function toTask(r: Row): Task {
  return {
    taskId: str(r.task_id),
    title: str(r.title),
    goal: str(r.goal),
    repoPath: strOrNull(r.repo_path),
    baseRef: strOrNull(r.base_ref),
    gates: JSON.parse(str(r.gates_json) || '[]') as string[],
    coordinator: str(r.coordinator),
    windowId: strOrNull(r.window_id ?? null),
    status: str(r.status) as TaskStatus,
    activeDispatchId: numOrNull(r.active_dispatch_id),
    circuitResetAfter: Number(r.circuit_reset_after ?? 0),
    createdAt: str(r.created_at),
    updatedAt: str(r.updated_at),
  };
}

function toDispatch(r: Row): Dispatch {
  return {
    dispatchId: Number(r.dispatch_id),
    taskId: str(r.task_id),
    vendor: str(r.vendor) as Vendor,
    profile: str(r.profile),
    mode: str(r.mode) as Dispatch['mode'],
    idemKey: strOrNull(r.idem_key),
    status: str(r.status) as DispatchStatus,
    pid: numOrNull(r.pid),
    worktreePath: strOrNull(r.worktree_path),
    nativeSessionId: strOrNull(r.native_session_id),
    summary: strOrNull(r.summary),
    error: strOrNull(r.error),
    createdAt: str(r.created_at),
    startedAt: strOrNull(r.started_at),
    endedAt: strOrNull(r.ended_at),
  };
}

function toEntry(r: Row): BoardEntry {
  return {
    seq: Number(r.seq),
    entryId: str(r.entry_id),
    taskId: str(r.task_id),
    dispatchId: numOrNull(r.dispatch_id),
    kind: str(r.kind) as BoardKind,
    body: str(r.body),
    refs: JSON.parse(str(r.refs_json) || '[]') as string[],
    status: str(r.status) as EntryStatus,
    author: str(r.author),
    createdAt: str(r.created_at),
    to: strOrNull(r.recipient ?? null),
  };
}

function toWindow(r: Row): ChorusWindow {
  return {
    windowId: str(r.window_id),
    agent: str(r.agent),
    sessionId: strOrNull(r.session_id),
    pid: Number(r.pid),
    hostPid: numOrNull(r.host_pid),
    project: strOrNull(r.project),
    openedAt: str(r.opened_at),
    closedAt: strOrNull(r.closed_at),
  };
}

const sessionWindow = (agent: string, sessionId: string): string => `${agent}:${sessionId}`;

function samePath(a: string, b: string): boolean {
  const norm = (p: string) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  return norm(a) === norm(b);
}

function toSession(r: Row): ProviderSession {
  return {
    taskId: str(r.task_id),
    vendor: str(r.vendor) as Vendor,
    profile: str(r.profile),
    workdir: str(r.workdir),
    nativeSessionId: str(r.native_session_id),
    lastSyncedBoardSeq: Number(r.last_synced_board_seq ?? 0),
    updatedAt: str(r.updated_at),
  };
}

function toApproval(r: Row): Approval {
  return {
    approvalId: str(r.approval_id),
    taskId: str(r.task_id),
    dispatchId: numOrNull(r.dispatch_id),
    kind: str(r.kind) as Approval['kind'],
    action: str(r.action),
    scope: str(r.scope),
    status: str(r.status) as ApprovalStatus,
    decidedBy: strOrNull(r.decided_by),
    decidedVia: strOrNull(r.decided_via),
    expiresAt: str(r.expires_at),
    createdAt: str(r.created_at),
    decidedAt: strOrNull(r.decided_at),
  };
}

function toNotification(r: Row): Notification {
  return {
    notifId: Number(r.notif_id),
    taskId: str(r.task_id),
    dispatchId: numOrNull(r.dispatch_id),
    kind: str(r.kind) as Notification['kind'],
    message: str(r.message),
    createdAt: str(r.created_at),
    deliveredAt: strOrNull(r.delivered_at),
  };
}

// 中日韩字符：汉字、假名、谚文
const CJK_RE = /[぀-ヿ㐀-䶿一-鿿豈-﫿가-힯]/;

// 搜索切词：按空白切；连续 CJK 切相邻双字（单字按单字），其余部分小写整体当一个词
export function searchTokens(query: string): string[] {
  const tokens = new Set<string>();
  for (const word of query.trim().split(/\s+/)) {
    if (!word) continue;
    let run = '';
    let runIsCjk = false;
    const flush = () => {
      if (!run) return;
      if (runIsCjk) {
        const chars = Array.from(run);
        if (chars.length === 1) tokens.add(chars[0]!);
        for (let i = 0; i + 1 < chars.length; i++) tokens.add(chars[i]! + chars[i + 1]!);
      } else {
        tokens.add(run.toLowerCase());
      }
      run = '';
    };
    for (const ch of Array.from(word)) {
      const cjk = CJK_RE.test(ch);
      if (run && cjk !== runIsCjk) flush();
      runIsCjk = cjk;
      run += ch;
    }
    flush();
  }
  return [...tokens];
}

export class ChorusStore {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  private readonly clock: () => Date;

  private constructor(db: DatabaseSync, dbPath: string, clock: () => Date) {
    this.db = db;
    this.dbPath = dbPath;
    this.clock = clock;
  }

  static open(opts?: StoreOptions): ChorusStore {
    const dbPath = resolveDbPath(opts);
    return new ChorusStore(openDatabase(dbPath), dbPath, opts?.now ?? (() => new Date()));
  }

  /** 套在别人已经打开的连接上（桌面桥的只读连接）：不建表、不升级，只拿来查 */
  static view(db: DatabaseSync, now?: () => Date): ChorusStore {
    return new ChorusStore(db, 'view', now ?? (() => new Date()));
  }

  close(): void {
    this.db.close();
  }

  now(): string {
    return this.clock().toISOString();
  }

  private inTx = false;
  // 事务里产生、但无论提交还是回滚都必须留档的审计（比如 stale_dispatch）
  private durableAudits: Array<() => void> = [];

  // BEGIN IMMEDIATE：多个进程（CLI、MCP、后台 runner）同时写时先拿写锁，避免围栏检查和写入之间被插队
  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    this.inTx = true;
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    } finally {
      this.inTx = false;
      const pending = this.durableAudits;
      this.durableAudits = [];
      for (const write of pending) {
        // 回滚后补写审计时库可能正被别的进程锁着：写不进就落到旁边的 jsonl，绝不掩盖原来的错误
        try {
          write();
        } catch (auditErr) {
          this.auditFallback(auditErr);
        }
      }
    }
  }

  private lastDurable: { event: string; input: unknown } | null = null;

  private auditFallback(auditErr: unknown): void {
    const line = JSON.stringify({ ts: this.now(), ...(this.lastDurable ?? {}), error: String(auditErr) }) + '\n';
    if (this.dbPath === ':memory:') {
      process.stderr.write(`[chorus] audit fallback ${line}`);
      return;
    }
    try {
      appendFileSync(path.join(path.dirname(this.dbPath), 'audit-fallback.jsonl'), line, 'utf8');
    } catch {
      process.stderr.write(`[chorus] audit fallback ${line}`);
    }
  }

  private auditDurable(event: string, input: { taskId?: string | null; dispatchId?: number | null; detail?: unknown }): void {
    if (this.inTx)
      this.durableAudits.push(() => {
        this.lastDurable = { event, input };
        this.audit(event, input);
      });
    else this.audit(event, input);
  }

  private get(sql: string, ...params: SQLInputValue[]): Row | undefined {
    return this.db.prepare(sql).get(...params) as Row | undefined;
  }
  private all(sql: string, ...params: SQLInputValue[]): Row[] {
    return this.db.prepare(sql).all(...params) as Row[];
  }
  private run(sql: string, ...params: SQLInputValue[]) {
    return this.db.prepare(sql).run(...params);
  }

  // ---------------- 审计 ----------------

  audit(event: string, input: { taskId?: string | null; dispatchId?: number | null; detail?: unknown } = {}): void {
    this.run(
      'INSERT INTO audit_log (ts, task_id, dispatch_id, event, detail_json) VALUES (?, ?, ?, ?, ?)',
      this.now(),
      input.taskId ?? null,
      input.dispatchId ?? null,
      event,
      JSON.stringify(input.detail ?? null),
    );
  }

  auditLog(filter: { taskId?: string; event?: string } = {}): AuditEvent[] {
    const where: string[] = [];
    const params: SQLInputValue[] = [];
    if (filter.taskId) {
      where.push('task_id = ?');
      params.push(filter.taskId);
    }
    if (filter.event) {
      where.push('event = ?');
      params.push(filter.event);
    }
    const sql = `SELECT * FROM audit_log ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id ASC`;
    return this.all(sql, ...params).map((r) => ({
      id: Number(r.id),
      ts: str(r.ts),
      taskId: strOrNull(r.task_id),
      dispatchId: numOrNull(r.dispatch_id),
      event: str(r.event),
      detail: JSON.parse(str(r.detail_json) || 'null') as unknown,
    }));
  }

  /** worker 自己在回报块里写的状态：done / question / failed / missing */
  reportStatus(dispatchId: number): string | null {
    const r = this.get("SELECT detail_json FROM audit_log WHERE dispatch_id = ? AND event = 'workflow_report' ORDER BY id DESC LIMIT 1", dispatchId);
    return r ? ((JSON.parse(str(r.detail_json)) as { status?: string }).status ?? null) : null;
  }

  // ---------------- 任务 ----------------
  saveWorkflow<T>(id: string, build: (existing?: string) => T): T {
    return this.tx(() => {
      const key = 'workflow:' + id;
      const row = this.get('SELECT value FROM meta WHERE key=?', key);
      const plan = build(row ? String(row.value) : undefined);
      if (!row) this.run('INSERT INTO meta (key,value) VALUES (?,?)', key, JSON.stringify(plan));
      return plan;
    });
  }

  createTask(input: CreateTaskInput): Task {
    const title = (input.title ?? '').trim();
    const goal = (input.goal ?? '').trim();
    if (!title || !goal) throw new ChorusError('invalid_input', 'title 和 goal 都必须非空');
    const gates = input.gates ?? [];
    if (!Array.isArray(gates) || gates.some((g) => typeof g !== 'string' || !g.trim())) {
      throw new ChorusError('invalid_input', 'gates 必须是非空字符串数组');
    }
    const taskId = randomId('t_');
    const ts = this.now();
    this.run(
      `INSERT INTO tasks (task_id, title, goal, repo_path, base_ref, gates_json, coordinator, window_id, status, active_dispatch_id, circuit_reset_after, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', NULL, 0, ?, ?)`,
      taskId,
      title,
      goal,
      input.repoPath ?? null,
      input.baseRef ?? null,
      JSON.stringify(gates),
      input.coordinator?.trim() || UNCLAIMED,
      input.windowId ?? null,
      ts,
      ts,
    );
    this.audit('task_created', { taskId, detail: { title } });
    return this.getTask(taskId);
  }

  getTask(taskId: string): Task {
    const r = this.get('SELECT * FROM tasks WHERE task_id = ?', taskId);
    if (!r) throw new ChorusError('not_found', `任务 ${taskId} 不存在`);
    return toTask(r);
  }

  listTasks(filter: { status?: TaskStatus } = {}): Task[] {
    const rows = filter.status
      ? this.all('SELECT * FROM tasks WHERE status = ? ORDER BY created_at DESC, rowid DESC', filter.status)
      : this.all('SELECT * FROM tasks ORDER BY created_at DESC, rowid DESC');
    return rows.map(toTask);
  }

  // 通知跟着协调权走：认领之后，还没取走的通知也归新窗口
  claimCoordination(taskId: string, window: string, windowId: string | null = null): Task {
    const w = (window ?? '').trim();
    if (!w) throw new ChorusError('invalid_input', 'window 不能为空');
    const before = this.getTask(taskId);
    this.run('UPDATE tasks SET coordinator = ?, window_id = ?, updated_at = ? WHERE task_id = ?', w, windowId, this.now(), taskId);
    this.audit('coordination_claimed', { taskId, detail: { from: before.coordinator, to: w } });
    return this.getTask(taskId);
  }

  // 谁派的谁收：窗口亲手启动一件不归自己协调的事，协调权就转过来
  adopt(taskIds: string[], reader: Reader): void {
    for (const id of taskIds) {
      const t = this.getTask(id);
      if (t.coordinator === reader.agent && t.windowId === (reader.windowId ?? null)) continue;
      this.claimCoordination(id, reader.agent, reader.windowId ?? null);
    }
  }

  setTaskStatus(taskId: string, status: TaskStatus): Task {
    if (!['open', 'done', 'cancelled'].includes(status)) throw new ChorusError('invalid_input', `非法任务状态 ${status}`);
    this.getTask(taskId);
    this.run('UPDATE tasks SET status = ?, updated_at = ? WHERE task_id = ?', status, this.now(), taskId);
    this.audit('task_status', { taskId, detail: { status } });
    return this.getTask(taskId);
  }

  // ---------------- 派遣与围栏 ----------------

  getDispatch(dispatchId: number): Dispatch {
    const r = this.get('SELECT * FROM dispatches WHERE dispatch_id = ?', dispatchId);
    if (!r) throw new ChorusError('not_found', `派遣 ${dispatchId} 不存在`);
    return toDispatch(r);
  }

  listDispatches(taskId: string): Dispatch[] {
    return this.all('SELECT * FROM dispatches WHERE task_id = ? ORDER BY dispatch_id ASC', taskId).map(toDispatch);
  }

  /** 这件任务自己的派遣：跳过中间被同事提问叫醒的那几次 */
  workDispatch(taskId: string): Dispatch | null {
    const { activeDispatchId } = this.getTask(taskId);
    if (activeDispatchId === null) return null;
    const active = this.getDispatch(activeDispatchId);
    if (!isChat(active)) return active;
    return this.listDispatches(taskId).filter((d) => !isChat(d)).pop() ?? null;
  }

  createDispatch(input: CreateDispatchInput): { dispatch: Dispatch; reused: boolean } {
    if (!VENDORS.includes(input.vendor)) throw new ChorusError('invalid_input', `未知 vendor ${String(input.vendor)}`);
    if (input.mode !== 'read' && input.mode !== 'write') throw new ChorusError('invalid_input', `mode 只能是 read 或 write`);
    return this.tx(() => {
      // 1. 幂等键优先：同一个请求重发，直接还原来那条
      if (input.idemKey) {
        const existing = this.get('SELECT * FROM dispatches WHERE idem_key = ?', input.idemKey);
        if (existing) {
          const d = toDispatch(existing);
          // 同一个键被别的任务拿去用，说明调用方把键搞混了，不能把别人的派遣还回去
          if (d.taskId !== input.taskId) throw new ChorusError('invalid_input', `idemKey ${input.idemKey} 已属于任务 ${d.taskId}`);
          return { dispatch: d, reused: true };
        }
      }
      const task = this.getTask(input.taskId);
      if (task.status !== 'open') throw new ChorusError('invalid_state', `任务 ${task.taskId} 状态是 ${task.status}`);
      if (this.isCircuitOpen(task.taskId)) {
        throw new ChorusError('circuit_open', `任务 ${task.taskId} 连续失败 ${CIRCUIT_THRESHOLD} 次，已熔断；人工确认后用 resetCircuit 解除`);
      }
      if (task.activeDispatchId !== null) {
        const active = this.getDispatch(task.activeDispatchId);
        if (isNonTerminal(active.status)) {
          if (input.replace !== true) {
            throw new ChorusError('dispatch_active', `派遣 ${active.dispatchId} 仍在 ${active.status}`, { activeDispatchId: active.dispatchId });
          }
          this.run(
            "UPDATE dispatches SET status = 'abandoned', ended_at = ?, error = COALESCE(error, 'replaced') WHERE dispatch_id = ?",
            this.now(),
            active.dispatchId,
          );
          this.audit('abandoned', { taskId: task.taskId, dispatchId: active.dispatchId, detail: { reason: 'replaced' } });
        }
      }
      // 上限在事务里数：两个 runner 同时收尾，也不会各自以为还剩一次
      if (input.limit) {
        const used = this.countDispatches(input.limit.taskIds);
        if (used >= input.limit.max) throw new ChorusError('limit_exceeded', `已派 ${used} 次，到了上限 ${input.limit.max}`, { used, max: input.limit.max });
      }
      const res = this.run(
        `INSERT INTO dispatches (task_id, vendor, profile, mode, idem_key, status, created_at)
         VALUES (?, ?, ?, ?, ?, 'pending', ?)`,
        task.taskId,
        input.vendor,
        input.profile?.trim() || 'default',
        input.mode,
        input.idemKey ?? null,
        this.now(),
      );
      const dispatchId = Number(res.lastInsertRowid);
      this.run('UPDATE tasks SET active_dispatch_id = ?, updated_at = ? WHERE task_id = ?', dispatchId, this.now(), task.taskId);
      this.audit('dispatch_created', {
        taskId: task.taskId,
        dispatchId,
        detail: { vendor: input.vendor, mode: input.mode, ...(input.trigger ? { trigger: input.trigger } : {}) },
      });
      return { dispatch: this.getDispatch(dispatchId), reused: false };
    });
  }

  countDispatches(taskIds: string[]): number {
    return Number(this.get('SELECT COUNT(*) AS n FROM dispatches WHERE task_id IN (SELECT value FROM json_each(?))', JSON.stringify(taskIds))?.n ?? 0);
  }

  // 围栏：只有任务当前指向、且还没结束的那次派遣能写
  assertFence(taskId: string, dispatchId: number): void {
    const task = this.getTask(taskId);
    const row = this.get('SELECT status FROM dispatches WHERE dispatch_id = ? AND task_id = ?', dispatchId, taskId);
    const ok = row !== undefined && task.activeDispatchId === dispatchId && isNonTerminal(str(row.status) as DispatchStatus);
    if (!ok) {
      const detail = { activeDispatchId: task.activeDispatchId, dispatchId, status: row ? str(row.status) : null };
      this.auditDurable('stale_dispatch', { taskId, dispatchId, detail });
      throw new ChorusError('stale_dispatch', `派遣 ${dispatchId} 已不是任务 ${taskId} 的当前派遣`, detail);
    }
  }

  // unknown 的派遣只能经 reconcileDispatch 由人对账，迟到的回报和心跳都不能把它洗白
  private assertLive(dispatchId: number, allowed: DispatchStatus[]): void {
    const d = this.getDispatch(dispatchId);
    if (!allowed.includes(d.status)) {
      throw new ChorusError('invalid_state', `派遣 ${dispatchId} 是 ${d.status}${d.status === 'unknown' ? '，请先用 reconcileDispatch 对账' : ''}`);
    }
  }

  // 检查和写入放在同一个 IMMEDIATE 事务里：否则检查通过后、写入之前被别的进程 replace，旧派遣会被写回 running
  markRunning(taskId: string, dispatchId: number, info: { pid?: number | null; worktreePath?: string | null } = {}): Dispatch {
    return this.tx(() => {
      this.assertFence(taskId, dispatchId);
      this.assertLive(dispatchId, ['pending', 'running']);
      this.setRunning(dispatchId, info);
      return this.getDispatch(dispatchId);
    });
  }

  // 领取派遣：只有 pending 能被领取，同一条派遣不会被两个 runner 同时跑起来
  claimDispatch(taskId: string, dispatchId: number, info: { pid?: number | null; worktreePath?: string | null } = {}): Dispatch {
    return this.tx(() => {
      this.assertFence(taskId, dispatchId);
      this.assertLive(dispatchId, ['pending']);
      this.setRunning(dispatchId, info);
      this.audit('dispatch_claimed', { taskId, dispatchId, detail: { pid: info.pid ?? null } });
      return this.getDispatch(dispatchId);
    });
  }

  private setRunning(dispatchId: number, info: { pid?: number | null; worktreePath?: string | null }): void {
    this.run(
      `UPDATE dispatches SET status = 'running', started_at = COALESCE(started_at, ?), pid = COALESCE(?, pid), worktree_path = COALESCE(?, worktree_path)
       WHERE dispatch_id = ? AND status IN ('pending', 'running')`,
      this.now(),
      info.pid ?? null,
      info.worktreePath ?? null,
      dispatchId,
    );
  }

  reportDispatch(taskId: string, dispatchId: number, report: DispatchReport): Dispatch {
    if (report.outcome !== 'succeeded' && report.outcome !== 'failed') {
      throw new ChorusError('invalid_input', 'outcome 只能是 succeeded 或 failed');
    }
    return this.tx(() => {
      this.assertFence(taskId, dispatchId);
      this.assertLive(dispatchId, ['pending', 'running']);
      this.run(
        `UPDATE dispatches SET status = ?, summary = ?, error = ?, native_session_id = COALESCE(?, native_session_id), ended_at = ?
         WHERE dispatch_id = ?`,
        report.outcome,
        report.summary ?? null,
        report.error ?? null,
        report.nativeSessionId ?? null,
        this.now(),
        dispatchId,
      );
      for (const id of report.resolves ?? []) this.setEntryStatus(id, 'resolved');
      this.audit('dispatch_reported', { taskId, dispatchId, detail: { outcome: report.outcome } });
      const d = this.getDispatch(dispatchId);
      if (!(report.quiet && report.outcome === 'succeeded')) {
        this.notifyDispatchOutcome(d, report.outcome, report.outcome === 'succeeded' ? report.summary : report.error);
      }
      return d;
    });
  }

  private notifyDispatchOutcome(d: Dispatch, outcome: 'succeeded' | 'failed', text: string | null | undefined): void {
    const brief = (text ?? '').replace(/\s+/g, ' ').slice(0, 300);
    this.notify({
      taskId: d.taskId,
      dispatchId: d.dispatchId,
      kind: outcome === 'succeeded' ? 'completed' : 'failed',
      message: `d${d.dispatchId} ${d.vendor} ${outcome}${brief ? ': ' + brief : ''}`,
    });
  }

  markUnknown(taskId: string, dispatchId: number, reason: string): Dispatch {
    return this.tx(() => {
      this.assertFence(taskId, dispatchId);
      this.assertLive(dispatchId, ['pending', 'running']);
      this.run("UPDATE dispatches SET status = 'unknown', error = ? WHERE dispatch_id = ?", reason, dispatchId);
      this.audit('marked_unknown', { taskId, dispatchId, detail: { reason } });
      return this.getDispatch(dispatchId);
    });
  }

  reconcileDispatch(taskId: string, dispatchId: number, outcome: 'succeeded' | 'failed', note?: string): Dispatch {
    return this.tx(() => {
      const d = this.getDispatch(dispatchId);
      if (d.taskId !== taskId) throw new ChorusError('not_found', `派遣 ${dispatchId} 不属于任务 ${taskId}`);
      if (d.status !== 'unknown') throw new ChorusError('invalid_state', `只有 unknown 状态能对账，当前是 ${d.status}`);
      this.run(
        'UPDATE dispatches SET status = ?, ended_at = ?, summary = COALESCE(?, summary) WHERE dispatch_id = ?',
        outcome,
        this.now(),
        note ?? null,
        dispatchId,
      );
      this.audit('reconciled', { taskId, dispatchId, detail: { outcome, note: note ?? null } });
      const after = this.getDispatch(dispatchId);
      this.notifyDispatchOutcome(after, outcome, note);
      return after;
    });
  }

  abandonDispatch(taskId: string, dispatchId: number, reason?: string): Dispatch {
    return this.tx(() => {
      const d = this.getDispatch(dispatchId);
      if (d.taskId !== taskId) throw new ChorusError('not_found', `派遣 ${dispatchId} 不属于任务 ${taskId}`);
      if (!isNonTerminal(d.status)) throw new ChorusError('invalid_state', `派遣 ${dispatchId} 已是 ${d.status}`);
      this.run(
        "UPDATE dispatches SET status = 'abandoned', ended_at = ?, error = COALESCE(?, error) WHERE dispatch_id = ?",
        this.now(),
        reason ?? null,
        dispatchId,
      );
      this.audit('abandoned', { taskId, dispatchId, detail: { reason: reason ?? null } });
      return this.getDispatch(dispatchId);
    });
  }

  // 熔断：从最近往前数连续的 failed；succeeded 打断，abandoned/unknown/pending/running 跳过
  isCircuitOpen(taskId: string): boolean {
    const task = this.getTask(taskId);
    const rows = this.all(
      'SELECT status FROM dispatches WHERE task_id = ? AND dispatch_id > ? ORDER BY dispatch_id DESC',
      taskId,
      task.circuitResetAfter,
    );
    let failures = 0;
    for (const r of rows) {
      const s = str(r.status);
      if (s === 'succeeded') break;
      if (s === 'failed') failures++;
      if (failures >= CIRCUIT_THRESHOLD) return true;
    }
    return false;
  }

  resetCircuit(taskId: string): void {
    this.tx(() => {
      this.getTask(taskId);
      const r = this.get('SELECT COALESCE(MAX(dispatch_id), 0) AS m FROM dispatches WHERE task_id = ?', taskId);
      const m = Number(r?.m ?? 0);
      // 基线只进不退：两个并发的重置不会把更新的基线写回旧值
      this.run('UPDATE tasks SET circuit_reset_after = MAX(circuit_reset_after, ?), updated_at = ? WHERE task_id = ?', m, this.now(), taskId);
      this.audit('circuit_reset', { taskId, detail: { after: m } });
    });
  }

  // ---------------- 布告板 ----------------

  postEntry(input: PostEntryInput): BoardEntry {
    if (!BOARD_KINDS.includes(input.kind)) throw new ChorusError('invalid_input', `kind 只能是 ${BOARD_KINDS.join(' / ')}`);
    const body = (input.body ?? '').trim();
    if (!body) throw new ChorusError('invalid_input', 'body 不能为空');
    if (body.length > BOARD_BODY_MAX) {
      throw new ChorusError('body_too_long', `body 超过 ${BOARD_BODY_MAX} 字符（布告板只收结论，不收日志和草稿）`);
    }
    const refs = input.refs ?? [];
    if (!Array.isArray(refs)) throw new ChorusError('invalid_input', 'refs 必须是数组');
    if (refs.length > BOARD_REFS_MAX) throw new ChorusError('limit_exceeded', `refs 最多 ${BOARD_REFS_MAX} 个`);
    const author = (input.author ?? '').trim();
    if (!author) throw new ChorusError('invalid_input', 'author 不能为空');
    return this.tx(() => {
      this.getTask(input.taskId);
      const dispatchId = input.dispatchId ?? null;
      if (dispatchId !== null) this.assertFence(input.taskId, dispatchId);
      const to = input.to ?? null;
      if (to) this.getTask(to.taskId);
      const res = this.run(
        `INSERT INTO board_entries (task_id, dispatch_id, kind, body, refs_json, status, author, created_at, recipient)
         VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?)`,
        to?.taskId ?? input.taskId,
        dispatchId,
        input.kind,
        body,
        JSON.stringify(refs.map(String)),
        author,
        this.now(),
        to?.name ?? null,
      );
      const seq = Number(res.lastInsertRowid);
      this.run('UPDATE board_entries SET entry_id = ? WHERE seq = ?', `E${seq}`, seq);
      // 写给同事的问题由同事答，不惊动主窗口
      if (input.kind === 'question' && dispatchId !== null && !to) {
        this.notify({ taskId: input.taskId, dispatchId, kind: 'question', message: `E${seq} ${body.slice(0, 300)}` });
      }
      return this.getEntry(`E${seq}`);
    });
  }

  getEntry(entryId: string): BoardEntry {
    const r = this.get('SELECT * FROM board_entries WHERE entry_id = ?', entryId);
    if (!r) throw new ChorusError('not_found', `条目 ${entryId} 不存在`);
    return toEntry(r);
  }

  setEntryStatus(entryId: string, status: EntryStatus): BoardEntry {
    if (!['open', 'resolved', 'superseded'].includes(status)) throw new ChorusError('invalid_input', `非法条目状态 ${status}`);
    this.getEntry(entryId);
    this.run('UPDATE board_entries SET status = ? WHERE entry_id = ?', status, entryId);
    return this.getEntry(entryId);
  }

  boardSearch(taskId: string, query: string, topK = BOARD_SEARCH_MAX): BoardHit[] {
    this.getTask(taskId);
    const n = Number(topK);
    // 夹到 1..5：0 和负数变 1，非数字按默认 5
    const k = Number.isFinite(n) ? Math.max(1, Math.min(BOARD_SEARCH_MAX, Math.floor(n))) : BOARD_SEARCH_MAX;
    const tokens = searchTokens(query ?? '');
    if (tokens.length === 0) return [];
    const hits: BoardHit[] = [];
    for (const e of this.entriesSince(taskId, 0)) {
      const hay = e.body.toLowerCase();
      let score = 0;
      for (const t of tokens) if (hay.includes(t)) score++;
      if (score > 0) {
        hits.push({ entryId: e.entryId, seq: e.seq, kind: e.kind, status: e.status, score, snippet: e.body.slice(0, 200) });
      }
    }
    hits.sort((a, b) => b.score - a.score || b.seq - a.seq);
    return hits.slice(0, k);
  }

  boardVisit(entryIds: string[]): BoardEntry[] {
    if (!Array.isArray(entryIds)) throw new ChorusError('invalid_input', 'entryIds 必须是数组');
    if (entryIds.length > BOARD_VISIT_MAX) throw new ChorusError('limit_exceeded', `一次最多读 ${BOARD_VISIT_MAX} 条`);
    const out: BoardEntry[] = [];
    for (const id of entryIds) {
      const r = this.get('SELECT * FROM board_entries WHERE entry_id = ?', id);
      if (r) out.push(toEntry(r));
    }
    return out;
  }

  entriesSince(taskId: string, afterSeq: number): BoardEntry[] {
    return this.all('SELECT * FROM board_entries WHERE task_id = ? AND seq > ? ORDER BY seq ASC', taskId, afterSeq).map(toEntry);
  }

  /** 这几次派遣写给同事的留言，在对方的布告板上 */
  addressedBy(dispatchIds: number[]): BoardEntry[] {
    return this.all(
      'SELECT * FROM board_entries WHERE recipient IS NOT NULL AND dispatch_id IN (SELECT value FROM json_each(?)) ORDER BY seq ASC',
      JSON.stringify(dispatchIds),
    ).map(toEntry);
  }

  lastSeq(taskId: string): number {
    const r = this.get('SELECT COALESCE(MAX(seq), 0) AS m FROM board_entries WHERE task_id = ?', taskId);
    return Number(r?.m ?? 0);
  }

  taskBrief(taskId: string): TaskBrief {
    const task = this.getTask(taskId);
    // 写给某个 worker 的留言不算任务的进展或待答问题；硬约束除外，写给谁都必达
    const q = (kind: BoardKind, extra: string) =>
      this.all(`SELECT * FROM board_entries WHERE task_id = ? AND kind = ? ${extra}`, taskId, kind).map(toEntry).filter((e) => kind === 'contract' || e.to === null);
    return {
      task,
      contracts: q('contract', "AND status = 'open' ORDER BY seq ASC"),
      milestones: q('milestone', 'ORDER BY seq DESC').slice(0, 5),
      openQuestions: q('question', "AND status = 'open' ORDER BY seq ASC"),
      artifacts: q('artifact_ref', 'ORDER BY seq DESC').slice(0, 10),
      activeDispatch: task.activeDispatchId !== null ? this.getDispatch(task.activeDispatchId) : null,
      pendingApprovals: this.listApprovals({ taskId, status: 'pending' }),
      lastSeq: this.lastSeq(taskId),
    };
  }

  // ---------------- 双层会话游标 ----------------

  getProviderSession(taskId: string, vendor: Vendor, profile = 'default'): ProviderSession | null {
    const r = this.get('SELECT * FROM provider_sessions WHERE task_id = ? AND vendor = ? AND profile = ?', taskId, vendor, profile);
    return r ? toSession(r) : null;
  }

  sessionsOf(taskId: string): ProviderSession[] {
    return this.all('SELECT * FROM provider_sessions WHERE task_id = ? ORDER BY updated_at ASC', taskId).map(toSession);
  }

  // 带 dispatchId 时的会话归属检查：任务已经有了更新的派遣，旧 runner 就不能再动会话表
  private assertSessionOwner(taskId: string, dispatchId: number, op: string): void {
    const task = this.getTask(taskId);
    if (task.activeDispatchId !== dispatchId) {
      const detail = { op, activeDispatchId: task.activeDispatchId, dispatchId };
      this.auditDurable('stale_dispatch', { taskId, dispatchId, detail });
      throw new ChorusError('stale_dispatch', `派遣 ${dispatchId} 已被更新的派遣取代，不能再${op}`, detail);
    }
  }

  // 只有适配器确认交付后才调用；游标只进不退
  confirmDelivery(input: ConfirmDeliveryInput): ProviderSession {
    const profile = input.profile?.trim() || 'default';
    if (!input.nativeSessionId) throw new ChorusError('invalid_input', 'nativeSessionId 不能为空');
    return this.tx(() => this.upsertSession(input, profile));
  }

  private upsertSession(input: ConfirmDeliveryInput, profile: string): ProviderSession {
    this.getTask(input.taskId);
    if (input.dispatchId !== undefined && input.dispatchId !== null) this.assertSessionOwner(input.taskId, input.dispatchId, '推进会话游标');
    this.run(
      `INSERT INTO provider_sessions (task_id, vendor, profile, workdir, native_session_id, last_synced_board_seq, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (task_id, vendor, profile) DO UPDATE SET
         workdir = excluded.workdir,
         native_session_id = excluded.native_session_id,
         last_synced_board_seq = MAX(provider_sessions.last_synced_board_seq, excluded.last_synced_board_seq),
         updated_at = excluded.updated_at`,
      input.taskId,
      input.vendor,
      profile,
      input.workdir,
      input.nativeSessionId,
      Math.max(0, Math.floor(input.uptoSeq)),
      this.now(),
    );
    return this.getProviderSession(input.taskId, input.vendor, profile)!;
  }

  dropProviderSession(taskId: string, vendor: Vendor, profile = 'default', opts: { dispatchId?: number | null } = {}): void {
    this.tx(() => {
      if (opts.dispatchId !== undefined && opts.dispatchId !== null) this.assertFence(taskId, opts.dispatchId);
      this.run('DELETE FROM provider_sessions WHERE task_id = ? AND vendor = ? AND profile = ?', taskId, vendor, profile);
      this.audit('session_dropped', { taskId, dispatchId: opts.dispatchId ?? null, detail: { vendor, profile } });
    });
  }

  // ---------------- 审批 ----------------

  requestApproval(input: RequestApprovalInput): Approval {
    if (input.kind !== 'human_permission' && input.kind !== 'ambiguity') {
      throw new ChorusError('invalid_input', 'kind 只能是 human_permission 或 ambiguity');
    }
    const action = (input.action ?? '').trim();
    const scope = (input.scope ?? '').trim();
    if (!action || !scope) throw new ChorusError('invalid_input', 'action 和 scope 都必须非空');
    const ttl = input.ttlMinutes ?? 60;
    if (!(ttl > 0)) throw new ChorusError('invalid_input', 'ttlMinutes 必须大于 0');
    return this.tx(() => {
      this.getTask(input.taskId);
      const dispatchId = input.dispatchId ?? null;
      if (dispatchId !== null) this.assertFence(input.taskId, dispatchId);
      const approvalId = randomId('a_');
      const created = this.clock();
      const expiresAt = new Date(created.getTime() + ttl * 60_000).toISOString();
      this.run(
        `INSERT INTO approvals (approval_id, task_id, dispatch_id, kind, action, scope, status, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
        approvalId,
        input.taskId,
        dispatchId,
        input.kind,
        action,
        scope,
        expiresAt,
        created.toISOString(),
      );
      this.audit('approval_requested', { taskId: input.taskId, dispatchId, detail: { approvalId, kind: input.kind, action } });
      this.notify({ taskId: input.taskId, dispatchId, kind: 'approval', message: `${approvalId} [${input.kind}] ${action} @ ${scope}` });
      return this.getApproval(approvalId);
    });
  }

  getApproval(approvalId: string): Approval {
    const r = this.get('SELECT * FROM approvals WHERE approval_id = ?', approvalId);
    if (!r) throw new ChorusError('not_found', `审批 ${approvalId} 不存在`);
    return toApproval(r);
  }

  decideApproval(approvalId: string, decision: 'approved' | 'denied', by: Decider): Approval {
    if (decision !== 'approved' && decision !== 'denied') throw new ChorusError('invalid_input', 'decision 只能是 approved 或 denied');
    // 读、判、写在同一个事务里，UPDATE 还要求仍是 pending：裁决只有一次，过期不会被别的进程改回 approved。
    // 过期要落盘再报错，所以事务里只返回结论，提交之后再抛。
    const verdict = this.tx((): 'forbidden' | 'not_pending' | 'expired' | 'ok' => {
      const a = this.getApproval(approvalId);
      // 人类授权级别的请求，Agent 永远不能替人拍板
      if (a.kind === 'human_permission' && by.actor !== 'human') {
        this.audit('approval_forbidden', { taskId: a.taskId, dispatchId: a.dispatchId, detail: { approvalId, by } });
        return 'forbidden';
      }
      if (a.status !== 'pending') return 'not_pending';
      // 过期永远不是批准
      if (this.clock().getTime() > new Date(a.expiresAt).getTime()) {
        this.run("UPDATE approvals SET status = 'expired' WHERE approval_id = ? AND status = 'pending'", approvalId);
        this.audit('approval_expired', { taskId: a.taskId, dispatchId: a.dispatchId, detail: { approvalId } });
        return 'expired';
      }
      const res = this.run(
        "UPDATE approvals SET status = ?, decided_by = ?, decided_via = ?, decided_at = ? WHERE approval_id = ? AND status = 'pending'",
        decision,
        by.name,
        by.via,
        this.now(),
        approvalId,
      );
      if (Number(res.changes) !== 1) return 'not_pending';
      this.audit('approval_decided', { taskId: a.taskId, dispatchId: a.dispatchId, detail: { approvalId, decision, by } });
      return 'ok';
    });
    const after = this.getApproval(approvalId);
    if (verdict === 'forbidden') throw new ChorusError('approval_forbidden', `${approvalId} 需要人类批准，Agent（${by.name}）不能代批`);
    if (verdict === 'not_pending') throw new ChorusError('invalid_state', `${approvalId} 已是 ${after.status}`);
    if (verdict === 'expired') throw new ChorusError('invalid_state', `${approvalId} 已过期`);
    return after;
  }

  expireApprovals(): number {
    const res = this.run("UPDATE approvals SET status = 'expired' WHERE status = 'pending' AND expires_at < ?", this.now());
    return Number(res.changes);
  }

  listApprovals(filter: { taskId?: string; status?: ApprovalStatus } = {}): Approval[] {
    const where: string[] = [];
    const params: SQLInputValue[] = [];
    if (filter.taskId) {
      where.push('task_id = ?');
      params.push(filter.taskId);
    }
    if (filter.status) {
      where.push('status = ?');
      params.push(filter.status);
    }
    const sql = `SELECT * FROM approvals ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created_at ASC, rowid ASC`;
    return this.all(sql, ...params).map(toApproval);
  }

  // ---------------- 通知 ----------------

  notify(input: NotifyInput): Notification {
    if (!NOTIFICATION_KINDS.includes(input.kind)) {
      throw new ChorusError('invalid_input', `通知只允许 ${NOTIFICATION_KINDS.join(' / ')}（心跳和普通状态变更不通知）`);
    }
    const res = this.run(
      'INSERT INTO notifications (task_id, dispatch_id, kind, message, created_at) VALUES (?, ?, ?, ?, ?)',
      input.taskId,
      input.dispatchId ?? null,
      input.kind,
      input.message,
      this.now(),
    );
    return toNotification(this.get('SELECT * FROM notifications WHERE notif_id = ?', Number(res.lastInsertRowid))!);
  }

  // 不带 reader：谁来都全取走（测试和老调用）。
  // 带 reader：只取走归它的；点名看别人任务的通知，给看但不算已读，正主还能收到。peek 则一条都不取走。
  pullNotifications(opts: { taskId?: string; limit?: number; reader?: Reader; peek?: boolean } = {}): Notification[] {
    const limit = Math.max(1, Math.min(500, opts.limit ?? 50));
    const { reader, taskId, peek } = opts;
    return this.tx(() => {
      let rows: Row[];
      if (reader) {
        const tasks = this.unreadTasks().filter((t) => !taskId || t.taskId === taskId);
        const mine = tasks.filter((t) => this.owns(t, reader));
        rows = this.all(
          'SELECT * FROM notifications WHERE delivered_at IS NULL AND task_id IN (SELECT value FROM json_each(?)) ORDER BY notif_id ASC LIMIT ?',
          JSON.stringify((taskId ? tasks : mine).map((t) => t.taskId)),
          limit,
        );
        if (peek || !mine.length) return rows.map(toNotification);
      } else {
        rows = taskId
          ? this.all('SELECT * FROM notifications WHERE delivered_at IS NULL AND task_id = ? ORDER BY notif_id ASC LIMIT ?', taskId, limit)
          : this.all('SELECT * FROM notifications WHERE delivered_at IS NULL ORDER BY notif_id ASC LIMIT ?', limit);
      }
      const ts = this.now();
      for (const r of rows) this.run('UPDATE notifications SET delivered_at = ? WHERE notif_id = ?', ts, Number(r.notif_id));
      return rows.map((r) => ({ ...toNotification(r), deliveredAt: ts }));
    });
  }

  private unreadTasks(): Task[] {
    return this.all('SELECT * FROM tasks WHERE task_id IN (SELECT task_id FROM notifications WHERE delivered_at IS NULL)').map(toTask);
  }

  unread(taskIds: string[]): Notification[] {
    return this.all(
      'SELECT * FROM notifications WHERE delivered_at IS NULL AND task_id IN (SELECT value FROM json_each(?)) ORDER BY notif_id ASC',
      JSON.stringify(taskIds),
    ).map(toNotification);
  }

  /** 留给别的窗口、这个窗口没取的通知：只告诉它有，不替它取 */
  unreadElsewhere(reader: Reader): { taskId: string; title: string; coordinator: string; unread: number }[] {
    return this.unreadTasks()
      .filter((t) => !this.owns(t, reader))
      .map((t) => ({ taskId: t.taskId, title: t.title, coordinator: t.coordinator, unread: this.unread([t.taskId]).length }));
  }

  // ---------------- 主窗口 ----------------

  // 同一个客户端会话重连 MCP，还算原来那个窗口；拿不到会话号的客户端，每个 MCP 进程算一个
  openWindow(input: OpenWindowInput): ChorusWindow {
    const windowId = input.sessionId ? sessionWindow(input.agent, input.sessionId) : randomId('w_');
    this.run(
      `INSERT INTO windows (window_id, agent, session_id, pid, host_pid, project, opened_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (window_id) DO UPDATE SET pid = excluded.pid, host_pid = excluded.host_pid, project = excluded.project,
         opened_at = excluded.opened_at, closed_at = NULL`,
      windowId,
      input.agent,
      input.sessionId ?? null,
      input.pid,
      input.hostPid ?? null,
      input.project ?? null,
      this.now(),
    );
    return this.getWindow(windowId)!;
  }

  // 只关自己开的：同一个窗口可能已经被重连上来的新进程接走
  closeWindow(windowId: string, pid: number): void {
    this.run('UPDATE windows SET closed_at = ? WHERE window_id = ? AND pid = ? AND closed_at IS NULL', this.now(), windowId, pid);
  }

  getWindow(windowId: string): ChorusWindow | null {
    const r = this.get('SELECT * FROM windows WHERE window_id = ?', windowId);
    return r ? toWindow(r) : null;
  }

  findWindowBySession(agent: string, sessionId: string): ChorusWindow | null {
    return this.getWindow(sessionWindow(agent, sessionId));
  }

  // 钩子进程找自己属于哪个窗口：先按会话号；/clear 之后会话号换了，再按客户端进程号
  findWindow(q: { sessionId?: string | null; hostPid?: number | null }): ChorusWindow | null {
    const rows = [
      ...(q.sessionId ? this.all('SELECT * FROM windows WHERE session_id = ? ORDER BY opened_at DESC', q.sessionId) : []),
      ...(q.hostPid ? this.all('SELECT * FROM windows WHERE host_pid = ? ORDER BY opened_at DESC', q.hostPid) : []),
    ];
    return rows.map(toWindow).find((w) => this.windowOpen(w)) ?? null;
  }

  /** 这个窗口正在协调的任务 */
  tasksOf(windowId: string): string[] {
    return this.all('SELECT task_id FROM tasks WHERE window_id = ? ORDER BY created_at ASC', windowId).map((r) => str(r.task_id));
  }

  windowOpen(w: ChorusWindow): boolean {
    return w.closedAt === null && isAlive(w.pid);
  }

  /** 这件任务的通知归不归它 */
  owns(task: Task, reader: Reader): boolean {
    if (task.coordinator === UNCLAIMED) return true;
    if (task.coordinator !== reader.agent) return false;
    if (!task.windowId || task.windowId === reader.windowId) return true;
    const owner = this.getWindow(task.windowId);
    if (!owner) return true;
    if (this.windowOpen(owner)) return false;
    // 原来的窗口已经关了：同一个项目里新开的窗口接手，别的项目的窗口不替它收
    const mine = reader.windowId ? this.getWindow(reader.windowId) : null;
    return !owner.project || !mine?.project || samePath(owner.project, mine.project);
  }

  // 后来的等待进程顶替先来的：每停一轮客户端就会再起一个，只留最新那个
  setWaiter(windowId: string, token: string): void {
    this.run('UPDATE windows SET waiter = ? WHERE window_id = ?', token, windowId);
  }

  getWaiter(windowId: string): string | null {
    return strOrNull(this.get('SELECT waiter FROM windows WHERE window_id = ?', windowId)?.waiter ?? null);
  }

  hasRung(bellId: string, key: string): boolean {
    return this.get('SELECT 1 FROM rings WHERE window_id = ? AND key = ?', bellId, key) !== undefined;
  }

  /** 记下敲过。全都敲过了返回 false：两个等待进程同时看到同一件事，只有一个能敲 */
  recordRing(bellId: string, keys: string[]): boolean {
    return this.tx(() => {
      let fresh = 0;
      for (const key of keys) {
        fresh += Number(this.run('INSERT OR IGNORE INTO rings (window_id, key, ts) VALUES (?, ?, ?)', bellId, key, this.now()).changes);
      }
      return fresh > 0;
    });
  }
}
