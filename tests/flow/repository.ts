import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Vendor } from '../../src/core/types.js';
import { emptySession } from '../../src/flow/extractors/log-utils.js';
import type { NativeSession } from '../../src/flow/extractors/types.js';

const roots: string[] = [];
export function cleanUp() {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}

export const MIN = 60_000;
export const DAY = 86_400_000;
export const body = (tag: string) => Array.from({ length: 30 }, (_, i) => `${tag} ${i + 1}`);

export function git(cwd: string, args: string[], at?: number, author = 'Demo') {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_AUTHOR_NAME: author, GIT_AUTHOR_EMAIL: 'demo@example.com',
    GIT_COMMITTER_NAME: 'Demo', GIT_COMMITTER_EMAIL: 'demo@example.com', GIT_OPTIONAL_LOCKS: '0' };
  if (at) env.GIT_AUTHOR_DATE = env.GIT_COMMITTER_DATE = `@${Math.floor(at / 1000)} +0000`;
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE']) delete env[key];
  return execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

/** 一个带初始提交的仓库。files 里每个名字都有 30 行，改哪一行由测试决定 */
export function repository(files: string[]) {
  const root = mkdtempSync(path.join(tmpdir(), 'chorus-changes-test-'));
  roots.push(root);
  const repo = path.join(root, 'shop');
  mkdirSync(repo);
  git(repo, ['init', '-q', '-b', 'main']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  const put = (dir: string, file: string, edits: Record<number, string> = {}, base = body(file)) => {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), base.map((line, i) => edits[i + 1] ?? line).join('\n') + '\n');
  };
  const commit = (dir: string, message: string, at = Date.now() - 60 * MIN, author?: string) => {
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', message], at, author);
    return git(dir, ['rev-parse', 'HEAD']);
  };
  for (const file of files) put(repo, file);
  commit(repo, 'init', Date.now() - 3 * DAY);
  return { root, repo, put, commit };
}

export function session(vendor: Vendor, id: string, cwd: string, ask: string | null, edits: [file: string, minutesAgo: number][], extra: Partial<NativeSession> = {}) {
  const now = Date.now();
  const result = emptySession(vendor, id, 'log');
  result.cwd = cwd;
  if (ask) result.turns.push({ id: 't', at: now - 30 * MIN, kind: 'human', text: ask });
  result.edits = edits.map(([file, minutes]) => ({ path: file, at: now - minutes * MIN, kind: 'code_file', insertions: 1, deletions: 1 }));
  result.lastAt = Math.max(0, ...result.edits.map(edit => edit.at));
  return Object.assign(result, extra);
}
