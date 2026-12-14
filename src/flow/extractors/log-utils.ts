import { createReadStream } from 'node:fs';
import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { parseObject } from '../../adapters/process.js';
import type { Vendor } from '../../core/types.js';
import type { FlowCacheDb } from '../cache-db.js';
import { localPath, pathKey } from '../project-resolver.js';
import type { FlowNodeStatus } from '../types.js';
import type { ChorusAnchor, FileEdit, NativeSession } from './types.js';

export type Obj = Record<string, unknown>;

export function obj(value: unknown): Obj {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Obj : {};
}

export function records(value: unknown): Obj[] {
  return Array.isArray(value) ? value.map(obj) : [];
}

export function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

export function strs(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && !!item.trim()) : [];
}

export function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function json(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value) as unknown; } catch { return null; }
}

export function time(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value < 1e11 ? value * 1000 : value;
  if (typeof value === 'string') {
    const at = /^\d+(?:\.\d+)?$/.test(value) ? time(Number(value)) : Date.parse(value);
    if (at !== undefined && Number.isFinite(at)) return at;
  }
  const stamp = obj(value);
  const seconds = typeof stamp.seconds === 'string' ? Number(stamp.seconds) : num(stamp.seconds);
  return seconds !== undefined && Number.isFinite(seconds) ? seconds * 1000 + (num(stamp.nanos) ?? 0) / 1e6 : undefined;
}

export function textOf(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(textOf).filter(Boolean).join('\n');
  const record = obj(value);
  return textOf(record.text ?? record.content ?? record.message ?? record.prompt ?? record.userInput ?? '');
}

export function clipText(value: string, limit = 64_000): string {
  return value.length <= limit ? value : value.slice(0, limit) + '…';
}

export function statusOf(value: unknown): FlowNodeStatus | undefined {
  if (typeof value !== 'string') return undefined;
  if (/(failed|error|timeout|denied)/i.test(value)) return 'failed';
  if (/(abandoned|interrupt|cancel|pruned)/i.test(value)) return 'abandoned';
  if (/(succeed|complete|finish|done|return|approved|success|^ok$)/i.test(value)) return 'ok';
  if (/(unknown|waiting|idle)/i.test(value)) return 'waiting';
  if (/(running|started|active)/i.test(value)) return 'running';
  if (/(pending|queued)/i.test(value)) return 'pending';
  return undefined;
}

export function emptySession(vendor: Vendor, id: string, sourcePath: string): NativeSession {
  return { vendor, id, sourcePath, workspacePaths: [], startedAt: 0, lastAt: 0, usage: null,
    turns: [], edits: [], spawns: [], messages: [], anchors: [] };
}

export function touch(session: NativeSession, at: number): void {
  if (!at) return;
  if (!session.startedAt || at < session.startedAt) session.startedAt = at;
  session.lastAt = Math.max(session.lastAt, at);
}

// Within one session a call can write several files and replay its receipts.
// Prefer the first confirmed timestamp, regardless of transcript order.
export function uniqueEdits(edits: FileEdit[], cwd: string): FileEdit[] {
  if (edits.length < 2) return edits;
  const selected = new Map<string, FileEdit>();
  for (const edit of edits) {
    const key = JSON.stringify([edit.callId ?? [edit.turnId, edit.at], pathKey(path.resolve(cwd, edit.path))]);
    const prior = selected.get(key);
    if (prior) {
      const sameStatus = Boolean(prior.unconfirmed) === Boolean(edit.unconfirmed);
      if (sameStatus ? edit.at >= prior.at : edit.unconfirmed) continue;
    }
    selected.set(key, edit);
  }
  return [...selected.values()];
}

export function pathsOf(value: unknown): string[] {
  return strs(value).flatMap(item => localPath(item) ?? []);
}

export function anchor(tool: string, args: Obj, at: number, turnId?: string): ChorusAnchor {
  const dispatch = args.dispatch_id ?? args.dispatchId ?? args.dispatch;
  const dispatchId = typeof dispatch === 'string' && /^d?\d+$/.test(dispatch) ? Number(dispatch.replace(/^d/, '')) : num(dispatch);
  const memoryId = str(args.memory_id ?? args.memoryId) ?? (/memory/.test(tool) ? str(args.id) : undefined);
  return { at, tool, turnId, taskId: str(args.task_id ?? args.taskId ?? args.task), dispatchId,
    memoryIds: [...new Set([...(memoryId ? [memoryId] : []), ...strs(args.memory_ids ?? args.memoryIds ?? args.softMemoryIds)])] };
}

export async function directories(root: string): Promise<string[]> {
  return entries(root, true);
}

export async function entries(root: string, dirs = false): Promise<string[]> {
  try {
    return (await readdir(root, { withFileTypes: true }))
      .filter(item => dirs ? item.isDirectory() : item.isFile())
      .map(item => path.join(root, item.name)).sort();
  } catch { return []; }
}

export async function recursiveFiles(root: string, accept: (file: string) => boolean): Promise<string[]> {
  const result: string[] = [];
  const pending = [root];
  while (pending.length) {
    const directory = pending.pop()!;
    const [files, children] = await Promise.all([entries(directory), directories(directory)]);
    result.push(...files.filter(accept));
    pending.push(...children);
  }
  return result.sort();
}

export async function readJson(file: string): Promise<Obj> {
  try { return parseObject(await readFile(file, 'utf8')) ?? {}; } catch { return {}; }
}

export async function exists(file: string): Promise<boolean> {
  try { return (await stat(file)).isFile(); } catch { return false; }
}

export async function parseLog<T>(file: string, cache: FlowCacheDb | undefined, consume: (row: Obj) => void, finish: () => T): Promise<T> {
  const parse = (line: string) => {
    const row = parseObject(line.replace(/^\uFEFF/, ''));
    if (row) consume(row);
  };
  const extract = async () => {
    try {
      if (file.endsWith('.zst')) {
        const decoded = zstdDecompressSync(await readFile(file)).toString('utf8');
        for (let start = 0; start < decoded.length;) {
          const end = decoded.indexOf('\n', start);
          parse(decoded.slice(start, end === -1 ? undefined : end));
          if (end === -1) break;
          start = end + 1;
        }
      } else {
        let tail = '';
        for await (const chunk of createReadStream(file, { encoding: 'utf8' })) {
          const lines = (tail + chunk).split('\n');
          tail = lines.pop()!;
          for (const line of lines) parse(line);
        }
        if (tail) parse(tail);
      }
    } catch (error) {
      // A rotated log or incomplete compressed archive can be retried on the next scan.
      if (cache) throw error;
    }
    return finish();
  };
  try { return cache ? await cache.load(file, extract) : await extract(); } catch { return finish(); }
}
