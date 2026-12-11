import path from 'node:path';
import { agyUsage, claudeUsage, codexTurnUsage } from '../adapters/usage.js';
import type { Vendor } from '../core/types.js';
import type { QuotaWindow, UsageEvent } from './types.js';

export type { QuotaWindow, UsageEvent } from './types.js';

export interface UsageFile {
  vendor: Vendor;
  file: string;
  session: string;
}

interface CodexContext {
  model: string | null;
  effort: string | null;
  lastTotal: string | null;
}

interface SessionMetadata {
  startedAt: number;
  lastAt: number;
  cwd: string | null;
  cwdAt: number | null;
  title: string | null;
  titleAt: number | null;
  model: string | null;
  effort: string | null;
  modelAt: number | null;
}

type Json = Record<string, unknown>;

function obj(value: unknown): Json {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {};
}

function str(value: unknown): string | null {
  return typeof value === 'string' ? value.slice(0, 160).trim() || null : null;
}

function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

export function workspace(cwd: string | null): string | null {
  return cwd && path.win32.basename(cwd).slice(0, 120) || null;
}

function directory(value: unknown): string | null {
  return typeof value === 'string' && value.length <= 32_767 && value.trim() ? value : null;
}

function promptTitle(value: unknown): string | null {
  if (Array.isArray(value)) {
    for (const content of value.slice(0, 64)) {
      const block = obj(content);
      if (block.type !== 'text' && block.type !== 'input_text') continue;
      const title = textTitle(block.text);
      if (title) return title;
    }
    return null;
  }
  return textTitle(value);
}

function textTitle(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  let source = value.slice(0, 16_384);
  const req = /<USER_REQUEST>\s*([\s\S]*?)(?:<\/USER_REQUEST>|$)/i.exec(source);
  if (req) source = req[1] ?? '';
  if (/^\s*#\s*AGENTS\.md\s+instructions/i.test(source)) return null;
  const title = source
    .replace(/<(system-reminder|environment_context|INSTRUCTIONS|permissions instructions|collaboration_mode|turn_aborted|command-(?:name|message|args)|local-command-[\w-]+)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/\s+/g, ' ').trim().slice(0, 120).replace(/[\uD800-\uDBFF]$/, '').trimEnd();
  // Copy the snippet so a sliced string cannot keep the full transcript row alive.
  return title ? Buffer.from(title).toString('utf8') : null;
}

function timestamp(value: unknown): number {
  return typeof value === 'string' && value.length <= 64 ? Date.parse(value) : NaN;
}

export class UsageFileEvents {
  readonly events = new Map<string, UsageEvent>();
  readonly quotas = new Map<string, QuotaWindow>();
  readonly sessions = new Map<string, SessionMetadata>();
  private readonly codex: CodexContext = { model: null, effort: null, lastTotal: null };

  constructor(private readonly file: UsageFile) {}

  read(line: string, cutoff: number): void {
    let row: Json;
    try {
      row = obj(JSON.parse(line));
    } catch {
      return;
    }
    if (this.file.vendor === 'codex') this.readCodex(row, cutoff);
    if (this.file.vendor === 'claude') this.readClaude(row, cutoff);
    if (this.file.vendor === 'agy') this.readAgy(row, cutoff);
  }

  private add(event: UsageEvent): void {
    const previous = this.events.get(event.id);
    // Claude 分多条消息保存同一个 API 响应，后面的块可能包含更完整的计数。
    if (!previous || previous.inputTokens + previous.outputTokens <= event.inputTokens + event.outputTokens) {
      this.events.set(event.id, previous ? { ...event, at: Math.min(event.at, previous.at) } : event);
    }
  }

  private session(id: string, at: number, cwd: string | null): SessionMetadata {
    const session = this.sessions.get(id) ?? {
      startedAt: Infinity, lastAt: -Infinity, cwd: null, cwdAt: null,
      title: null, titleAt: null, model: null, effort: null, modelAt: null,
    };
    this.sessions.set(id, session);
    if (Number.isFinite(at)) {
      session.startedAt = Math.min(session.startedAt, at);
      session.lastAt = Math.max(session.lastAt, at);
    }
    if (cwd && (!Number.isFinite(at) || at >= (session.cwdAt ?? -Infinity))) {
      session.cwd = cwd;
      session.cwdAt = Number.isFinite(at) ? at : null;
    }
    return session;
  }

  private title(session: SessionMetadata, at: number, ...contents: unknown[]): void {
    if (session.title) return;
    for (const content of contents) {
      const title = promptTitle(content);
      if (!title) continue;
      session.title = title;
      session.titleAt = Number.isFinite(at) ? at : null;
      return;
    }
  }

  private model(session: SessionMetadata, at: number, model: string | null, effort: string | null): void {
    if ((!model && !effort) || (Number.isFinite(at) && at < (session.modelAt ?? -Infinity))) return;
    session.model = model ?? session.model;
    session.effort = effort;
    session.modelAt = Number.isFinite(at) ? at : null;
  }

  private readCodex(row: Json, cutoff: number): void {
    const p = obj(row.payload);
    const at = timestamp(row.timestamp ?? p.timestamp);
    const cwd = row.type === 'session_meta' || row.type === 'turn_context' ? directory(p.cwd) : null;
    const session = this.session(this.file.session, at, cwd);
    if (row.type === 'turn_context') {
      this.codex.model = str(p.model);
      this.codex.effort = str(p.effort);
      this.model(session, at, this.codex.model, this.codex.effort);
    }
    if (row.type === 'event_msg' && p.type === 'user_message') this.title(session, at, p.message);
    if (row.type === 'response_item' && p.role === 'user') this.title(session, at, p.content);
    if (row.type !== 'event_msg' || p.type !== 'token_count') return;
    if (!Number.isFinite(at)) return;
    this.readQuotas(obj(p.rate_limits), at);
    const info = obj(p.info);
    const total = obj(info.total_token_usage);
    const totalKey = finite(total.total_tokens) === null ? null :
      ['total_tokens', 'input_tokens', 'cached_input_tokens', 'output_tokens', 'reasoning_output_tokens']
        .map(key => finite(total[key])).join(':');
    if (totalKey !== null && totalKey === this.codex.lastTotal) return;
    this.codex.lastTotal = totalKey;
    const last = obj(info.last_token_usage);
    const usage = codexTurnUsage({ usage: last });
    if (!usage || at < cutoff || usage.inputTokens + usage.outputTokens === 0) return;
    if (info.last_usage_includes_reasoning === false) usage.outputTokens += finite(last.reasoning_output_tokens) ?? 0;
    // 分叉会话有时带原会话已持久化的事件。保留原始事件时间和计数作去重依据。
    const id = `codex:${row.timestamp}:${total.total_tokens ?? ''}:${usage.inputTokens}:${usage.outputTokens}:${usage.cachedInputTokens}`;
    this.add({
      ...usage, id, at, vendor: 'codex', session: this.file.session,
      model: this.codex.model, effort: this.codex.effort, workspace: workspace(session.cwd),
    });
  }

  private readQuotas(limits: Json, at: number): void {
    for (const name of ['primary', 'secondary']) {
      const window = obj(limits[name]);
      const percent = finite(window.used_percent);
      const minutes = finite(window.window_minutes);
      const resets = finite(window.resets_at);
      if (percent === null || minutes === null || resets === null) continue;
      const date = new Date(resets * 1000);
      if (!Number.isFinite(date.getTime())) continue;
      const key = `${str(limits.limit_id) ?? 'codex'}:${name}`;
      if ((this.quotas.get(key)?.reportedAt ?? 0) > at) continue;
      this.quotas.set(key, { vendor: 'codex', key, label: str(limits.limit_name) ?? 'Codex', minutes, usedPercent: percent, resetsAt: date.toISOString(), reportedAt: at });
    }
  }

  private readClaude(row: Json, cutoff: number): void {
    const at = timestamp(row.timestamp);
    const sessionId = str(row.sessionId) ?? this.file.session;
    const cwd = directory(row.cwd);
    const session = this.session(sessionId, at, cwd);
    const message = obj(row.message);
    if (row.type === 'user') this.title(session, at, message.content);
    if (row.type !== 'assistant') return;
    const model = str(message.model);
    const effort = str(row.perTurnEffort) ?? str(row.effort);
    this.model(session, at, model, effort);
    const id = str(message.id) ?? str(row.requestId);
    const usage = claudeUsage(message);
    if (!id || !usage || !Number.isFinite(at) || at < cutoff || usage.inputTokens + usage.outputTokens === 0) return;
    this.add({
      ...usage, id: `claude:${id}`, at, vendor: 'claude', session: sessionId,
      model, effort, workspace: workspace(cwd),
    });
  }

  private readAgy(row: Json, cutoff: number): void {
    const at = timestamp(row.created_at ?? row.timestamp);
    const cwd = directory(row.cwd) ?? directory(row.workspace);
    const session = this.session(this.file.session, at, cwd);
    this.title(session, at, row.user_message, row.prompt);
    if (row.role === 'user') this.title(session, at, row.content, obj(row.message).content, row.message, row.text);
    else if (typeof row.content === 'string' && row.content.includes('<USER_REQUEST>')) this.title(session, at, row.content);
    const model = str(row.model);
    const effort = str(row.effort);
    this.model(session, at, model, effort);
    const usage = agyUsage({ usage: row });
    const step = finite(row.step_index);
    if (!usage || step === null || !Number.isFinite(at) || at < cutoff) return;
    this.add({
      ...usage, id: `agy:${this.file.session}:${step}`, at, vendor: 'agy', session: this.file.session,
      model, effort, workspace: workspace(session.cwd),
    });
  }
}
