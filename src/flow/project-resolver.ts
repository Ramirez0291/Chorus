import { statSync } from 'node:fs';
import path from 'node:path';
import { runProcess } from '../adapters/process.js';
import type { FlowProjectSummary } from './types.js';

export type ResolvedProject = Pick<FlowProjectSummary, 'projectId' | 'name' | 'repoRoot' | 'gitCommonDir' | 'isGitRepo'>;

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
  const canonical = path.resolve(value);
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

export function relativeTo(root: string, file: string): string | null {
  const rel = path.relative(root, file);
  return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel) ? null : rel.split(path.sep).join('/');
}

export async function readGit(cwd: string, args: string[]): Promise<string | null> {
  if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) return null;
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' };
  for (const name of Object.keys(env)) {
    if (/^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES)$/i.test(name)) {
      delete (env as NodeJS.ProcessEnv)[name];
    }
  }
  const result = await runProcess({ bin: 'git', args, cwd, env });
  return result.exitCode === 0 ? result.stdout : null;
}

export class ProjectResolver {
  private readonly projects = new Map<string, Promise<ResolvedProject>>();

  resolve(input: string): Promise<ResolvedProject> {
    let directory = path.resolve(localPath(input) ?? input);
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
    const gitCommonDir = path.resolve(directory, common);
    const worktree = path.resolve(directory, top);
    const repoRoot = path.basename(gitCommonDir).toLowerCase() === '.git' ? path.dirname(gitCommonDir) : worktree;
    return { projectId: pathKey(repoRoot), name: path.basename(repoRoot) || repoRoot, repoRoot, gitCommonDir, isGitRepo: true };
  }
}
