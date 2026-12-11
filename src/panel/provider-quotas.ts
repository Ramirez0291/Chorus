import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { parseObject, resolveBin, runProcess } from '../adapters/process.js';
import type { Vendor } from '../core/types.js';
import type { ProviderQuotaStatus, QuotaWindow } from './types.js';

const TTL_MS = 3 * 60_000;
const CLAUDE_UNAVAILABLE = '暂时无法获取 Claude 额度';
const AGY_UNAVAILABLE = 'Antigravity quota is temporarily unavailable';

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function label(value: unknown): string | null {
  return typeof value === 'string' ? value.slice(0, 160).trim() || null : null;
}

function isoReset(value: unknown): string {
  const epoch = typeof value === 'string' && /^\d{1,16}$/.test(value) ? Number(value) : value;
  const ms = typeof epoch === 'number' ? epoch * (epoch < 100_000_000_000 ? 1000 : 1) :
    typeof epoch === 'string' && epoch.length <= 64 ? Date.parse(epoch) : NaN;
  const date = new Date(ms);
  return date.getTime() > 0 ? date.toISOString() : '';
}

export function parseAgyUsageEnvelope(raw: unknown, nowMs: number): QuotaWindow[] {
  const envelope = object(raw);
  const groups = object(object(envelope.command).data).groups;
  if (envelope.status !== 'SUCCESS' || !Array.isArray(groups)) return [];
  const windows: QuotaWindow[] = [];
  for (const entry of groups) {
    const group = object(entry);
    const groupLabel = label(group.name) ?? 'Antigravity';
    if (!Array.isArray(group.buckets)) continue;
    for (const item of group.buckets) {
      const bucket = object(item);
      const id = label(bucket.id);
      const remaining = bucket.remaining_fraction;
      if (bucket.disabled === true || !id || typeof remaining !== 'number' || !Number.isFinite(remaining)) continue;
      windows.push({
        vendor: 'agy', key: `agy:${id}`, label: groupLabel,
        minutes: bucket.window === '5h' ? 300 : bucket.window === 'weekly' ? 10080 : 0,
        usedPercent: Math.min(100, Math.max(0, Math.round((1 - remaining) * 1000) / 10)),
        resetsAt: isoReset(bucket.reset_time), reportedAt: nowMs,
      });
    }
  }
  return windows.sort((a, b) => b.usedPercent - a.usedPercent || a.minutes - b.minutes);
}

const CLAUDE_WINDOWS = [
  ['five_hour', 'Five-hour limit', 300],
  ['seven_day', 'Weekly limit', 10080],
  ['seven_day_sonnet', 'Sonnet weekly limit', 10080],
  ['seven_day_opus', 'Opus weekly limit', 10080],
  ['fable_weekly', 'Fable weekly limit', 10080],
] as const;

function percentage(value: unknown): value is number {
  return typeof value === 'number' && value >= 0 && value <= 100;
}

export function parseClaudeOAuthUsage(raw: unknown, nowMs: number): QuotaWindow[] {
  const usage = object(raw);
  const windows: QuotaWindow[] = [];
  for (const [id, name, minutes] of CLAUDE_WINDOWS) {
    const window = object(usage[id]);
    const usedPercent = percentage(window.utilization) ? window.utilization : window.used_percentage;
    if (!percentage(usedPercent)) continue;
    windows.push({ vendor: 'claude', key: `claude:${id}`, label: name, minutes, usedPercent, resetsAt: isoReset(window.resets_at), reportedAt: nowMs });
  }
  return windows;
}

function empty(vendor: Vendor, status: ProviderQuotaStatus['status'], note: string | null = null): ProviderQuotaStatus {
  return { vendor, status, plan: null, note, updatedAt: null, windows: [] };
}

function snapshot(vendor: Vendor, windows: QuotaWindow[], note: string, plan: string | null = null): ProviderQuotaStatus {
  if (windows.length === 0) return { ...empty(vendor, 'unavailable', note), plan };
  const updatedAt = windows.reduce((latest, w) => Math.max(latest, w.reportedAt), windows[0].reportedAt);
  return { vendor, status: 'ok', plan, note: null, updatedAt, windows };
}

export interface ProviderQuotasOptions {
  /** Defaults to true under Vitest. */
  disableLiveProbes?: boolean;
  /** Cancels live probes when their owner shuts down. */
  signal?: AbortSignal;
}

export class ProviderQuotas {
  private readonly disabled: boolean;
  private readonly signal?: AbortSignal;
  private claude: ProviderQuotaStatus;
  private agy: ProviderQuotaStatus;
  private nextRefresh = 0;
  private refreshTask: Promise<void> | null = null;

  constructor(options: ProviderQuotasOptions = {}) {
    this.disabled = options.disableLiveProbes ?? Boolean(process.env.VITEST);
    this.signal = options.signal;
    const status = this.disabled ? 'unavailable' : 'loading';
    this.claude = empty('claude', status);
    this.agy = empty('agy', status);
  }

  get loading(): boolean { return this.claude.status === 'loading' || this.agy.status === 'loading'; }

  refresh(force = false): Promise<void> {
    if (this.refreshTask) return this.refreshTask;
    if (this.disabled || this.signal?.aborted || (!force && Date.now() < this.nextRefresh)) return Promise.resolve();
    this.refreshTask = Promise.all([
      this.probeClaude().then(status => { this.claude = status; }),
      this.probeAgy().then(status => { this.agy = status; }),
    ]).then(() => {
      this.nextRefresh = Date.now() + TTL_MS;
    }).finally(() => { this.refreshTask = null; });
    return this.refreshTask;
  }

  getSummary(codexQuotas: QuotaWindow[]): ProviderQuotaStatus[] {
    return [snapshot('codex', codexQuotas, '等待 Codex 会话上报'), this.claude, this.agy];
  }

  private async probeClaude(): Promise<ProviderQuotaStatus> {
    const file = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(homedir(), '.claude'), '.credentials.json');
    const credentials = await readFile(file, { encoding: 'utf8', signal: this.signal }).catch(() => '');
    const oauth = object(parseObject(credentials.replace(/^\uFEFF/, ''))?.claudeAiOauth);
    const token = typeof oauth.accessToken === 'string' ? oauth.accessToken.trim() : '';
    if (!token) return empty('claude', 'unavailable', '未检测到 Claude Code 登录');
    const plan = label(oauth.subscriptionType) ?? label(oauth.rateLimitTier);
    try {
      const timeout = AbortSignal.timeout(8000);
      const response = await fetch('https://api.anthropic.com/api/oauth/usage', {
        headers: { Authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20', 'User-Agent': 'claude-code/2.1.0' },
        signal: this.signal ? AbortSignal.any([timeout, this.signal]) : timeout,
      });
      const windows = response.ok ? parseClaudeOAuthUsage(await response.json(), Date.now()) : [];
      return snapshot('claude', windows, CLAUDE_UNAVAILABLE, plan);
    } catch {
      return snapshot('claude', [], CLAUDE_UNAVAILABLE, plan);
    }
  }

  private async probeAgy(): Promise<ProviderQuotaStatus> {
    try {
      const env = { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' };
      const bin = resolveBin('agy', env, true);
      if (!bin) return empty('agy', 'unavailable', 'Antigravity CLI was not found');
      const result = await runProcess({
        bin, args: ['-p', '/usage', '--output-format', 'json', '--print-timeout', '20s'],
        env, timeoutMs: 25_000, signal: this.signal, allowWindowsCmd: true,
      });
      const windows = result.exitCode === 0 && !result.timedOut && !result.interrupted
        ? parseAgyUsageEnvelope(parseObject(result.stdout), Date.now()) : [];
      return snapshot('agy', windows, AGY_UNAVAILABLE);
    } catch {
      return empty('agy', 'unavailable', AGY_UNAVAILABLE);
    }
  }
}
