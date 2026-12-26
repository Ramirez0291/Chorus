import { existsSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { runProcess } from '../adapters/process.js';
import type { ProcessResult } from '../adapters/process.js';
import type { FlowProjectSummary } from './types.js';

export type ResolvedProject = Pick<FlowProjectSummary, 'projectId' | 'name' | 'repoRoot' | 'gitCommonDir' | 'isGitRepo'>;

const realpathCache = new Map<string, string>();

function canonicalPath(value: string): string {
  const resolved = path.resolve(value);
  let cursor = resolved;
  const tail: string[] = [];
  while (true) {
    const cached = realpathCache.get(cursor);
    if (cached) {
      return tail.length ? path.join(cached, ...tail.reverse()) : cached;
    }
    try {
      const real = realpathSync.native(cursor);
      if (realpathCache.size >= 2048) realpathCache.clear();
      realpathCache.set(cursor, real);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) return resolved;
      tail.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

export function localPath(input: string): string | null {
  if (!input.trim() || input.includes('\0')) return null;
  if (!/^file:/i.test(input)) return input;
  try {
    const url = new URL(input);
    const decoded = decodeURIComponent(url.pathname);
    if (decoded.includes('\0')) return null;
    if (url.hostname && url.hostname !== 'localhost') return `//${url.hostname}${decoded}`;
    return /^\/[a-z]:\//i.test(decoded) ? decoded.slice(1) : decoded;
  } catch {
    return null;
  }
}

export function pathKey(value: string): string {
  const canonical = canonicalPath(value);
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

// Cache only for one discovery pass. A .git file also marks a worktree or submodule.
export function nearestCheckout(file: string, cache: Map<string, string | null>): string | null {
  let directory = path.dirname(canonicalPath(file));
  const visited: string[] = [];
  while (!cache.has(directory)) {
    if (existsSync(path.join(directory, '.git'))) {
      cache.set(directory, directory);
      break;
    }
    visited.push(directory);
    const parent = path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  const root = cache.get(directory) ?? null;
  for (const dir of visited) cache.set(dir, root);
  return root;
}

export function relativeTo(root: string, file: string): string | null {
  const rel = path.relative(canonicalPath(root), canonicalPath(file));
  return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel) ? null : rel.split(path.sep).join('/');
}

/** 跑一条 git：不抢锁、不弹密码框、缺对象也不联网去补，不受外面 GIT_* 变量影响。目录不在了返回 null */
export async function runGit(cwd: string, args: string[],
  opts: { env?: NodeJS.ProcessEnv; stdin?: string; timeoutMs?: number } = {}): Promise<ProcessResult | null> {
  if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) return null;
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1' };
  for (const name of Object.keys(env)) {
    if (/^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES)$/i.test(name)) delete env[name];
  }
  return runProcess({ bin: 'git', args, cwd, stdin: opts.stdin, timeoutMs: opts.timeoutMs, env: { ...env, ...opts.env } });
}

export async function readGit(cwd: string, args: string[]): Promise<string | null> {
  const result = await runGit(cwd, args);
  return result?.exitCode === 0 ? result.stdout : null;
}

export class ProjectResolver {
  private readonly projects = new Map<string, Promise<ResolvedProject>>();

  resolve(input: string): Promise<ResolvedProject> {
    let directory = canonicalPath(localPath(input) ?? input);
    if (statSync(directory, { throwIfNoEntry: false })?.isFile()) directory = path.dirname(directory);
    const key = pathKey(directory);
    const cached = this.projects.get(key);
    if (cached) return cached;
    const project = this.lookup(directory);
    this.projects.set(key, project);
    return project;
  }

  private async lookup(directory: string): Promise<ResolvedProject> {
    const result = await readGit(directory, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir']);
    const [top, common] = result?.trimEnd().split(/\r?\n/) ?? [];
    if (!top || !common) {
      return { projectId: pathKey(directory), name: path.basename(directory) || directory, repoRoot: null, gitCommonDir: null, isGitRepo: false };
    }
    const gitCommonDir = canonicalPath(path.resolve(directory, common));
    const worktree = canonicalPath(path.resolve(directory, top));
    const repoRoot = path.basename(gitCommonDir).toLowerCase() === '.git' ? path.dirname(gitCommonDir) : worktree;
    return { projectId: pathKey(repoRoot), name: path.basename(repoRoot) || repoRoot, repoRoot, gitCommonDir, isGitRepo: true };
  }
}
