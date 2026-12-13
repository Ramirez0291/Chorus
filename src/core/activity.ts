import { createHash, randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { assertNoSecrets } from '../memory/secret-guard.js';
import type { ReadOnlyDb } from '../panel/readonly.js';
import type { ChorusStore } from './store.js';

// A report is a short, explicit observation, never a transcript or a dispatch.
export const activitySchema = z.object({
  client: z.enum(['work', 'cowork']),
  session: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/).optional(),
  project: z.string().min(1).max(4096).refine(p => path.isAbsolute(p) && !/^[\\/]{2}|\0/.test(p)),
  summary: z.string().trim().min(1).max(240),
  files: z.array(z.string().min(1).max(4096)).max(100).optional(),
});

const stored = activitySchema.required().extend({ at: z.number().int().positive() });

export function recordActivity(store: ChorusStore, input: z.input<typeof activitySchema>) {
  const data = activitySchema.parse(input);
  const project = path.resolve(data.project);
  if (!statSync(project, { throwIfNoEntry: false })?.isDirectory()) throw Error('请提供本机可访问的项目目录');
  const files = [...new Set((data.files ?? []).map(file => {
    const rel = path.relative(project, path.resolve(project, file));
    if (!rel || rel.includes('\0') || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) {
      throw Error('文件路径必须位于项目内');
    }
    return rel.split(path.sep).join('/');
  }))];
  const at = Date.now();
  const session = data.session ?? randomUUID();
  const report = { ...data, project, files, session, at };
  assertNoSecrets(report);
  store.db.prepare('INSERT INTO meta(key,value) VALUES (?,?)')
    .run('activity:' + at + ':' + randomUUID(), JSON.stringify(report));
  return { session, at, files: files.length };
}

export function readActivities(db: ReadOnlyDb, since: number, until: number) {
  const reports = new Map<string, {
    id: string; vendor: 'codex' | 'claude'; client: string; cwd: string;
    startedAt: number; lastAt: number; entries: { at: number; summary: string; files: string[] }[];
  }>();
  const rows = db.all("SELECT value FROM meta WHERE key GLOB 'activity:*' AND key >= ? ORDER BY rowid",
    'activity:' + Math.max(0, since));
  for (const row of rows) {
    let value: unknown;
    try { value = JSON.parse(String(row.value)); } catch { continue; }
    const parsed = stored.safeParse(value);
    if (!parsed.success) continue;
    const { at, project, session, client, summary, files } = parsed.data;
    if (at < since || at > until) continue;
    const dir = process.platform === 'win32' ? project.toLowerCase() : project;
    const id = client + '-' + createHash('sha256').update(JSON.stringify([dir, session])).digest('hex').slice(0, 24);
    const work = client === 'work';
    if (!reports.has(id)) reports.set(id, { id, vendor: work ? 'codex' : 'claude',
      client: work ? 'ChatGPT Work' : 'Claude Cowork', cwd: project, startedAt: at, lastAt: at, entries: [] });
    const report = reports.get(id)!;
    report.startedAt = Math.min(report.startedAt, at);
    report.lastAt = Math.max(report.lastAt, at);
    report.entries.push({ at, summary, files });
  }
  return [...reports.values()];
}
