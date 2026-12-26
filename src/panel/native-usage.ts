import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { readActivities } from '../core/activity.js';
import type { ReadOnlyDb } from './readonly.js';
import { VENDORS, type Vendor } from '../core/types.js';
import { ACTIVE_WINDOW_MS } from '../flow/types.js';
import { UsageFileEvents, workspace, type UsageFile } from './native-usage-events.js';
import type { NativeSessionSummary, NativeTokenCounts, NativeUsagePeriod, NativeUsageReport, QuotaWindow, UsageEvent } from './types.js';

const DAY_MS = 86_400_000;
const WINDOW_DAYS = 90;
const MAX_LINE_BYTES = 8 * 1024 * 1024;

async function entries(dir: string) {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return [];
    throw error;
  }
}

async function batches<T, U>(items: readonly T[], fn: (item: T) => Promise<U[]>): Promise<U[]> {
  const result: U[] = [];
  for (let i = 0; i < items.length; i += 24) {
    const part = await Promise.all(items.slice(i, i + 24).map(fn));
    for (const rows of part) result.push(...rows);
  }
  return result;
}

async function jsonlFiles(dir: string, depth: number): Promise<string[]> {
  return batches(await entries(dir), async (entry) => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory() && depth > 0) return jsonlFiles(file, depth - 1);
    return entry.isFile() && entry.name.endsWith('.jsonl') ? [file] : [];
  });
}

async function codexFiles(dir: string, cutoff: number): Promise<RecentFile[]> {
  // 旧会话仍可能续聊，让文件 mtime 决定是否读入。
  const folders = await jsonlFiles(dir, 3);
  return recentFiles(folders.map((file) => ({
    vendor: 'codex', file,
    session: path.basename(file).match(/[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}(?=\.jsonl$)/i)?.[0] ?? path.basename(file, '.jsonl'),
  })), cutoff);
}

async function agyFiles(dir: string): Promise<UsageFile[]> {
  return batches(await entries(dir), async (entry) => {
    if (!entry.isDirectory()) return [];
    const logs = path.join(dir, entry.name, '.system_generated', 'logs');
    const chunks = path.join(logs, 'chunks', 'transcript');
    // 扁平 transcript 和分块有重叠，用同一会话的 step_index 去重。
    const paths = (await entries(chunks)).filter((e) => e.isFile() && e.name.endsWith('.jsonl')).map((e) => path.join(chunks, e.name));
    paths.push(path.join(logs, 'transcript.jsonl'));
    return paths.map((file) => ({ vendor: 'agy', file, session: entry.name }));
  });
}

interface RecentFile extends UsageFile {
  size: number;
  changed: number;
  identity: number;
}

async function recentFiles(files: UsageFile[], cutoff: number): Promise<RecentFile[]> {
  return batches(files, async (file) => {
    const info = await stat(file.file).catch(() => null);
    if (!info?.isFile() || info.mtimeMs < cutoff) return [];
    return [{ ...file, size: info.size, changed: info.mtimeMs, identity: info.ino }];
  });
}

interface IndexedFile {
  info: RecentFile;
  offset: number;
  rows: UsageFileEvents;
}

function bucket(): NativeTokenCounts {
  return { requests: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
}

function add(b: NativeTokenCounts, e: UsageEvent): void {
  b.requests++;
  b.inputTokens += e.inputTokens;
  b.cachedInputTokens += e.cachedInputTokens;
  b.outputTokens += e.outputTokens;
}

function dailyBucket(date: string): NativeUsagePeriod {
  return { date, ...bucket(), byVendor: { codex: 0, claude: 0, agy: 0 } };
}

function day(at: number): string {
  const date = new Date(at);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function sourceDirs(userHome: string): Record<Vendor, string[]> {
  const configured = (override: string | undefined, fallback: string, leaf: string) =>
    [...new Set([override, fallback].filter((dir): dir is string => !!dir).map((dir) => path.resolve(dir, leaf)))];
  return {
    codex: configured(process.env.CODEX_HOME, path.join(userHome, '.codex'), 'sessions'),
    claude: configured(process.env.CLAUDE_CONFIG_DIR, path.join(userHome, '.claude'), 'projects'),
    agy: ['antigravity', 'antigravity-cli'].map((agent) => path.join(userHome, '.gemini', agent, 'brain')),
  };
}

export class NativeUsage {
  private readonly files = new Map<string, IndexedFile>();
  private readonly sources: Record<Vendor, string[]>;
  private readonly errors = new Set<Vendor>();
  private refreshTask: Promise<void> | null = null;
  private nextScan = 0;
  private initialized = false;

  constructor(sources = sourceDirs(homedir()), private readonly refreshInterval = 2000) {
    this.sources = sources;
  }

  get indexing(): boolean { return !this.initialized; }

  refresh(nowMs = Date.now()): Promise<void> {
    if (this.refreshTask) return this.refreshTask;
    if (Date.now() < this.nextScan) return Promise.resolve();
    this.refreshTask = this.scan(nowMs - (WINDOW_DAYS + 1) * DAY_MS).finally(() => {
      this.nextScan = Date.now() + this.refreshInterval;
      this.initialized = true;
      this.refreshTask = null;
    });
    return this.refreshTask;
  }

  private async scan(cutoff: number): Promise<void> {
    const remaining = new Set<string>();
    const lists = await Promise.all(VENDORS.map(async (vendor) => {
      try {
        const fileLists = await Promise.all(this.sources[vendor].map(async (dir) => {
          if (vendor === 'codex') return codexFiles(dir, cutoff);
          if (vendor === 'agy') return recentFiles(await agyFiles(dir), cutoff);
          const files = await jsonlFiles(dir, 4);
          return recentFiles(files.map((file) => ({ vendor, file, session: path.basename(file, '.jsonl') })), cutoff);
        }));
        this.errors.delete(vendor);
        return fileLists.flat();
      } catch {
        this.errors.add(vendor);
        return [];
      }
    }));
    const files = lists.flat().sort((a, b) => b.changed - a.changed);
    await batches(files, async (info) => {
      remaining.add(info.file);
      try {
        await this.index(info, cutoff);
      } catch {
        this.errors.add(info.vendor);
      }
      return [];
    });
    for (const [file, data] of this.files) {
      if (!remaining.has(file) && !this.errors.has(data.info.vendor)) this.files.delete(file);
    }
  }

  private async index(info: RecentFile, cutoff: number): Promise<void> {
    const previous = this.files.get(info.file);
    if (previous && previous.info.identity === info.identity && previous.info.size === info.size && previous.info.changed === info.changed) return;
    const append = previous && info.vendor !== 'agy' && previous.info.identity === info.identity && info.size > previous.info.size;
    const rows = append ? previous.rows : new UsageFileEvents(info);
    let offset = append ? previous.offset : 0;
    if (offset < info.size) {
      const stream = createReadStream(info.file, { start: offset, end: info.size - 1 });
      let pos = offset;
      let pieces: Buffer[] = [];
      let length = 0;
      for await (const incoming of stream) {
        const chunk = incoming as Buffer;
        let start = 0;
        while (start < chunk.length) {
          const end = chunk.indexOf(10, start);
          const part = chunk.subarray(start, end === -1 ? chunk.length : end);
          length += part.length;
          if (length <= MAX_LINE_BYTES) pieces.push(part);
          if (end === -1) break;
          if (length > 0 && length <= MAX_LINE_BYTES) rows.read(Buffer.concat(pieces, length).toString('utf8'), cutoff);
          pieces = [];
          length = 0;
          start = end + 1;
          offset = pos + start;
        }
        pos += chunk.length;
      }
      // Antigravity 写的是快照，最后一行有时没有换行。另两家追加写，只消费完整行。
      if (info.vendor === 'agy' && length > 0 && length <= MAX_LINE_BYTES) rows.read(Buffer.concat(pieces, length).toString('utf8'), cutoff);
    }
    for (const [id, e] of rows.events) if (e.at < cutoff) rows.events.delete(id);
    this.files.set(info.file, { info, offset, rows });
  }

  getQuotas(at: number): QuotaWindow[] {
    const quotas = new Map<string, QuotaWindow>();
    for (const { rows } of this.files.values()) {
      for (const [key, value] of rows.quotas) {
        if (Date.parse(value.resetsAt) > at && (quotas.get(key)?.reportedAt ?? 0) < value.reportedAt) quotas.set(key, value);
      }
    }
    return [...quotas.values()].sort((a, b) => a.minutes - b.minutes).slice(0, 6);
  }

  report(now: Date, days: number, vendor?: Vendor, db?: ReadOnlyDb): NativeUsageReport {
    const at = now.getTime();
    const fromDate = new Date(at);
    fromDate.setHours(0, 0, 0, 0);
    fromDate.setDate(fromDate.getDate() - days + 1);
    const since = days === 1 ? at - DAY_MS : fromDate.getTime();
    const total = bucket();
    const daily = new Map<string, NativeUsagePeriod>();
    const count = days === 1 ? 24 : days;
    for (let i = 0; i < count; i++) {
      const date = days === 1 ? new Date(at - (23 - i) * 3_600_000) : new Date(fromDate);
      if (days > 1) date.setDate(date.getDate() + i);
      const label = days === 1 ? `${day(date.getTime())} ${String(date.getHours()).padStart(2, '0')}:00` : day(date.getTime());
      daily.set(label, dailyBucket(label));
    }
    const models = new Map<string, NativeUsageReport['models'][number]>();
    const observed: Record<Vendor, Set<string>> = { codex: new Set(), agy: new Set(), claude: new Set() };
    const events = new Map<string, UsageEvent>();
    const seen = new Set<Vendor>();
    const sessions = new Map<string, { summary: NativeSessionSummary; cwdAt: number; titleAt: number; modelAt: number }>();
    for (const { info, rows } of this.files.values()) {
      if (!vendor || vendor === info.vendor) {
        for (const [session, metadata] of rows.sessions) {
          const id = `${info.vendor}:${session}`;
          const entry = sessions.get(id) ?? {
            summary: {
              ...bucket(), id, vendor: info.vendor, session, cwd: null, workspace: null,
              title: null, model: null, effort: null, startedAt: Infinity, lastAt: -Infinity, active: false,
            },
            cwdAt: -Infinity, titleAt: Infinity, modelAt: -Infinity,
          };
          sessions.set(id, entry);
          const s = entry.summary;
          if (metadata.startedAt <= at) s.startedAt = Math.min(s.startedAt, metadata.startedAt);
          const lastAt = metadata.lastAt <= at ? metadata.lastAt : metadata.startedAt <= at ? metadata.startedAt : -Infinity;
          s.lastAt = Math.max(s.lastAt, lastAt);
          const cwdAt = metadata.cwdAt ?? lastAt;
          if (metadata.cwd && cwdAt <= at && cwdAt >= entry.cwdAt) {
            s.cwd = metadata.cwd;
            entry.cwdAt = cwdAt;
          }
          const titleAt = metadata.titleAt ?? (Number.isFinite(metadata.startedAt) ? metadata.startedAt : -Infinity);
          if (metadata.title && titleAt <= at && titleAt < entry.titleAt) {
            s.title = metadata.title;
            entry.titleAt = titleAt;
          }
          const modelAt = metadata.modelAt ?? lastAt;
          if ((metadata.model || metadata.effort) && modelAt <= at && modelAt >= entry.modelAt) {
            s.model = metadata.model;
            s.effort = metadata.effort;
            entry.modelAt = modelAt;
          }
        }
      }
      for (const e of rows.events.values()) {
        seen.add(e.vendor);
        if (e.model) observed[e.vendor].add(e.model);
        if (e.at < since || e.at > at || (vendor && e.vendor !== vendor)) continue;
        const prev = events.get(e.id);
        if (!prev || prev.inputTokens + prev.outputTokens < e.inputTokens + e.outputTokens) events.set(e.id, e);
      }
    }
    const reported: NativeSessionSummary[] = [];
    if (db) for (const activity of readActivities(db, since, at)) {
      if (vendor && vendor !== activity.vendor) continue;
      reported.push({ ...bucket(), id: activity.vendor + ':' + activity.id, vendor: activity.vendor,
        session: activity.id, client: activity.client, cwd: activity.cwd, workspace: workspace(activity.cwd),
        title: activity.entries[0].summary, model: null, effort: null,
        startedAt: activity.startedAt, lastAt: activity.lastAt, active: false });
    }
    const ordered = [...events.values()].sort((a, b) => b.at - a.at);
    for (const e of ordered) {
      add(total, e);
      const s = sessions.get(`${e.vendor}:${e.session}`)!.summary;
      add(s, e);
      s.lastAt = Math.max(s.lastAt, e.at);
      const date = new Date(e.at);
      const label = days === 1 ? `${day(e.at)} ${String(date.getHours()).padStart(2, '0')}:00` : day(e.at);
      // 24 小时窗口通常覆盖 25 个整点。最早的部分小时也显示。
      const period = daily.get(label) ?? dailyBucket(label);
      daily.set(label, period);
      add(period, e);
      period.byVendor[e.vendor] += e.inputTokens + e.outputTokens;
      const key = JSON.stringify([e.vendor, e.model, e.effort]);
      const model = models.get(key) ?? { ...bucket(), vendor: e.vendor, model: e.model, effort: e.effort };
      models.set(key, model);
      add(model, e);
    }
    return {
      indexing: this.indexing,
      errors: [...this.errors],
      sources: [...seen],
      total,
      recent: ordered.slice(0, 40),
      models: [...models.values()].sort((a, b) => b.inputTokens + b.outputTokens - a.inputTokens - a.outputTokens),
      daily: [...daily.values()].sort((a, b) => a.date.localeCompare(b.date)),
      observed: { codex: [...observed.codex].sort(), claude: [...observed.claude].sort(), agy: [...observed.agy].sort() },
      quotas: this.getQuotas(at),
      sessions: [...sessions.values()].map(({ summary }) => summary).concat(reported)
        .filter(s => s.lastAt >= since)
        .sort((a, b) => b.lastAt - a.lastAt || a.id.localeCompare(b.id)).slice(0, 40)
        .map(s => ({ ...s, workspace: workspace(s.cwd), active: at - s.lastAt <= ACTIVE_WINDOW_MS })),
    };
  }
}
