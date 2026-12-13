import { open, readFile } from 'node:fs/promises';
import path from 'node:path';
import { VENDORS } from '../../core/types.js';
import type { BoardKind, DispatchMode, DispatchStatus, EntryStatus, TokenUsage, Vendor } from '../../core/types.js';
import { ReadOnlyDb } from '../../panel/readonly.js';
import { readActivities } from '../../core/activity.js';
import type { GateView, HandoffView } from '../../panel/types.js';
import { emptySession, json, num, obj, records, str, strs, time } from './log-utils.js';
import type { Obj } from './log-utils.js';
import { patchEntries } from './patch.js';
import type { FileEdit } from './types.js';

export interface ChorusTask {
  id: string;
  title: string;
  goal: string;
  repoPath?: string;
  baseRef?: string;
  coordinator?: string;
  at: number;
  updatedAt: number;
  activeDispatchId?: number;
}

export interface ChorusAudit {
  id: number;
  event: string;
  at: number;
  taskId?: string;
  dispatchId?: number;
  detail: Obj;
}

export interface ChorusDispatch {
  id: number;
  taskId: string;
  vendor: Vendor;
  profile: string;
  mode: DispatchMode;
  status: DispatchStatus;
  at: number;
  startedAt?: number;
  finishedAt?: number;
  absorbedAt?: number;
  nativeSessionId?: string;
  worktreePath?: string;
  cwd?: string;
  summary?: string;
  error?: string;
  branch?: string;
  commit?: string;
  filesChanged?: number;
  diffStat?: string;
  edits: FileEdit[];
  gates: GateView[];
  handoff: HandoffView | null;
  softMemoryIds: string[];
  model?: string;
  effort?: string;
  usage: TokenUsage | null;
  resumed?: boolean;
  instruction?: string;
  audit: ChorusAudit[];
}

export interface ChorusBoard {
  id: string;
  seq: number;
  taskId: string;
  dispatchId?: number;
  kind: BoardKind;
  status: EntryStatus;
  body: string;
  author?: string;
  refs: string[];
  at: number;
}

export interface ChorusApproval {
  id: string;
  taskId: string;
  dispatchId?: number;
  action: string;
  scope: string;
  status: string;
  at: number;
  decidedAt?: number;
  decidedVia?: string;
  expiresAt?: number;
}

export interface ChorusData {
  tasks: ChorusTask[];
  dispatches: ChorusDispatch[];
  board: ChorusBoard[];
  approvals: ChorusApproval[];
  audit: ChorusAudit[];
  warnings: string[];
}

const EVENTS = ['run_finished', 'write_checked', 'stale_dispatch', 'abandoned', 'reconciled', 'worker_spawned', 'resume_failed', 'approval_decided'];

function usageOf(value: unknown): TokenUsage | null {
  const usage = obj(value);
  const inputTokens = num(usage.inputTokens);
  const outputTokens = num(usage.outputTokens);
  return inputTokens === undefined || outputTokens === undefined ? null
    : { inputTokens, outputTokens, cachedInputTokens: num(usage.cachedInputTokens) ?? 0, costUsd: num(usage.costUsd) ?? null };
}

export class ChorusExtractor {
  private readonly db: ReadOnlyDb;
  constructor(private readonly home: string, db?: ReadOnlyDb) {
    this.db = db ?? new ReadOnlyDb(path.join(home, 'chorus.db'));
  }

  activities(since: number, until: number) {
    return readActivities(this.db, since, until).map(report => {
      const session = emptySession(report.vendor, report.id, this.db.dbPath);
      session.cwd = report.cwd;
      session.startedAt = report.startedAt;
      session.lastAt = report.lastAt;
      session.client = report.client;
      for (const [i, entry] of report.entries.entries()) {
        const turnId = 'activity-' + i;
        session.turns.push({ id: turnId, kind: 'agent', text: entry.summary, at: entry.at });
        for (const file of entry.files) session.edits.push({ path: file, kind: 'code_file', at: entry.at,
          turnId, insertions: 0, deletions: 0 });
        session.finalText = entry.summary;
      }
      return session;
    });
  }

  async extract(since = 0, focusTaskId?: string, focusSessionId?: string): Promise<ChorusData> {
    const warnings: string[] = [];
    const all = (table: string, suffix = '', ...params: string[]) => {
      try { return this.db.all('SELECT * FROM ' + table + ' ' + suffix, ...params); }
      catch { warnings.push(`Chorus ${table} is unavailable.`); return []; }
    };
    const cutoff = new Date(since).toISOString();
    const tasks = all('tasks').map(row => ({
      id: String(row.task_id), title: String(row.title), goal: String(row.goal), repoPath: str(row.repo_path), baseRef: str(row.base_ref),
      coordinator: str(row.coordinator), at: time(row.created_at) ?? 0, updatedAt: time(row.updated_at) ?? 0, activeDispatchId: num(row.active_dispatch_id),
    }));
    const audit = all('audit_log', `WHERE event IN (${EVENTS.map(() => '?').join(',')}) ORDER BY id`, ...EVENTS).map(row => ({
      id: Number(row.id), event: String(row.event), at: time(row.ts) ?? 0, taskId: str(row.task_id), dispatchId: num(row.dispatch_id), detail: obj(json(row.detail_json)),
    }));
    const audits = new Map<number, ChorusAudit[]>();
    for (const entry of audit) {
      if (entry.dispatchId === undefined) continue;
      const history = audits.get(entry.dispatchId) ?? [];
      history.push(entry);
      audits.set(entry.dispatchId, history);
    }
    const provider = new Map(all('provider_sessions').map(row => [JSON.stringify([row.task_id, row.vendor, row.profile]), row]));
    const delivered = new Map<number, number>();
    for (const row of all('notifications', "WHERE delivered_at IS NOT NULL AND kind IN ('completed','failed') ORDER BY delivered_at DESC")) {
      const id = num(row.dispatch_id);
      const at = time(row.delivered_at);
      if (id !== undefined && at !== undefined) delivered.set(id, at);
    }
    const dispatches: ChorusDispatch[] = [];
    for (const row of all('dispatches', `WHERE created_at >= ? OR ended_at >= ? OR status IN ('running','pending','unknown')
      OR task_id = ? OR native_session_id = ?
      OR dispatch_id IN (SELECT dispatch_id FROM audit_log WHERE ts >= ? AND event = 'stale_dispatch')
      OR dispatch_id IN (SELECT dispatch_id FROM notifications WHERE delivered_at >= ?) ORDER BY dispatch_id`,
    cutoff, cutoff, focusTaskId ?? '', focusSessionId ?? '', cutoff, cutoff)) {
      const vendor = str(row.vendor) as Vendor;
      const id = num(row.dispatch_id);
      if (id === undefined || !VENDORS.includes(vendor)) continue;
      const taskId = String(row.task_id);
      const profile = str(row.profile) ?? 'default';
      const history = audits.get(id) ?? [];
      const finish = history.findLast(entry => entry.event === 'run_finished');
      const run = finish?.detail;
      const check = history.findLast(entry => entry.event === 'write_checked');
      const write = check?.detail;
      const h = obj(run?.handoff);
      const handoff: HandoffView | null = h.mode === 'fresh' || h.mode === 'resume'
        ? { mode: h.mode, estimatedTokens: num(h.estimatedTokens) ?? 0, includedEntries: num(h.includedEntries) ?? 0, droppedEntries: num(h.droppedEntries) ?? 0 }
        : null;
      const gates = records(write?.gates).map(gate => ({
        command: str(gate.command) ?? '', passed: gate.passed === true, exitCode: num(gate.exitCode) ?? null,
        timedOut: gate.timedOut === true, durationMs: num(gate.durationMs) ?? null, output: str(gate.output) ?? null,
      }));
      const at = time(row.created_at) ?? 0;
      const startedAt = time(row.started_at) ?? history.find(entry => entry.event === 'worker_spawned')?.at;
      const finishedAt = finish?.at ?? time(row.ended_at);
      const absorbedAt = delivered.get(id);
      const cursor = handoff?.mode === 'resume' && run?.resumed === true ? provider.get(JSON.stringify([taskId, vendor, profile])) : undefined;
      const worktreePath = str(row.worktree_path);
      const mode = row.mode === 'write' ? 'write' : 'read';
      let edits: FileEdit[] = [];
      if (mode === 'write') {
        try {
          const patch = await readFile(path.join(this.home, 'logs', `d${id}.diff`), 'utf8');
          edits = patchEntries(patch).map(edit => ({ ...edit, at: check?.at ?? finishedAt ?? at, kind: 'code_file' }));
        } catch { /* A dispatch can end before a diff is written. */ }
      }
      dispatches.push({
        id, taskId, profile, vendor, mode, status: row.status as DispatchStatus, at, startedAt, finishedAt,
        absorbedAt: absorbedAt !== undefined && absorbedAt >= (finishedAt ?? at) ? absorbedAt : undefined,
        nativeSessionId: str(row.native_session_id) ?? (time(cursor?.updated_at) === time(row.ended_at) ? str(cursor?.native_session_id) : undefined),
        worktreePath, cwd: str(run?.cwd) ?? worktreePath ?? str(cursor?.workdir), summary: str(row.summary), error: str(row.error),
        branch: str(write?.branch) ?? (worktreePath && mode === 'write' ? `chorus/${taskId}/d${id}` : undefined),
        commit: str(write?.commit), filesChanged: num(write?.filesChanged) ?? (edits.length || undefined), diffStat: str(write?.diffStat),
        edits, gates, handoff, softMemoryIds: strs(h.softMemoryIds), model: str(run?.model), effort: str(run?.effort),
        usage: usageOf(run?.usage), resumed: typeof run?.resumed === 'boolean' ? run.resumed : undefined,
        instruction: str(run?.instruction), audit: history,
      });
    }
    const board = all('board_entries', 'ORDER BY seq').map(row => ({
      id: str(row.entry_id) ?? 'E' + row.seq, seq: Number(row.seq), taskId: String(row.task_id), dispatchId: num(row.dispatch_id),
      kind: row.kind as BoardKind, status: row.status as EntryStatus, author: str(row.author), body: String(row.body),
      refs: strs(json(row.refs_json)), at: time(row.created_at) ?? 0,
    }));
    const approvals = all('approvals').map(row => {
      const id = String(row.approval_id);
      const decision = audit.findLast(entry => entry.event === 'approval_decided' && entry.detail.approvalId === id);
      return { id, taskId: String(row.task_id), dispatchId: num(row.dispatch_id), action: String(row.action), scope: String(row.scope), status: String(row.status),
        at: time(row.created_at) ?? 0, decidedAt: time(row.decided_at) ?? decision?.at, decidedVia: str(row.decided_via ?? obj(decision?.detail.by).via),
        expiresAt: time(row.expires_at) };
    });
    return { tasks, dispatches, board, approvals, audit, warnings };
  }

  async detail(id: number) {
    if (!Number.isSafeInteger(id) || id <= 0) return null;
    const [final, diff] = await Promise.all([this.preview(`d${id}.final.md`), this.preview(`d${id}.diff`)]);
    return { final, diff };
  }

  private async preview(name: string) {
    try {
      const file = await open(path.join(this.home, 'logs', name), 'r');
      try {
        const bytes = Buffer.alloc(64_001);
        const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
        return { text: bytes.subarray(0, Math.min(64_000, bytesRead)).toString('utf8'), truncated: bytesRead > 64_000 };
      } finally { await file.close(); }
    } catch { return { text: null, truncated: false }; }
  }

  close(): void { this.db.close(); }
}
