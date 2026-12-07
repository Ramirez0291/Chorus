import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { runProcess } from '../adapters/process.js';

function runGit(cwd: string, args: string[], indexFile?: string) {
  // Git hook 也可能调用 Chorus。路径和暂存区一律属于本次指定的 worktree。
  const env = { ...process.env };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE']) delete env[key];
  if (indexFile) env.GIT_INDEX_FILE = indexFile;
  return runProcess({ bin: 'git', args, cwd, env });
}

async function git(cwd: string, args: string[], indexFile?: string) {
  const proc = await runGit(cwd, args, indexFile);
  if (proc.spawnError) throw proc.spawnError;
  if (proc.exitCode !== 0) throw new Error(proc.stderr.trim() || `git ${args[0]} exited with ${proc.exitCode}`);
  return proc.stdout;
}

export async function isGitRepo(dir: string): Promise<boolean> {
  const proc = await runGit(dir, ['rev-parse', '--is-inside-work-tree']);
  return proc.exitCode === 0 && proc.stdout.trim() === 'true';
}

export async function resolveRef(repoPath: string, ref: string): Promise<string> {
  return (await git(repoPath, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`])).trim();
}

interface WorktreeInput {
  repoPath: string;
  baseRef: string;
  branch: string;
  path: string;
}

export async function createWorktree(input: WorktreeInput) {
  const path = resolve(input.path);
  const baseCommit = await resolveRef(input.repoPath, input.baseRef);
  await git(input.repoPath, ['worktree', 'add', '-b', input.branch, '--', path, baseCommit]);
  return { path, branch: input.branch, baseCommit };
}

export async function worktreeDiff(worktreePath: string, baseCommit: string) {
  const base = await resolveRef(worktreePath, baseCommit);
  const index = (await git(worktreePath, ['rev-parse', '--path-format=absolute', '--git-path', 'index'])).trimEnd();
  // 在独立 index 中加入未跟踪文件。三份 diff 读同一快照，用户的暂存区保持原样。
  const temp = await mkdtemp(join(dirname(index), 'chorus-diff-'));
  const snapshot = join(temp, 'index');
  try {
    try {
      await copyFile(index, snapshot);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    await git(worktreePath, ['add', '-A', '--', ':/'], snapshot);
    const diff = ['diff', '--cached', '--no-color', '--no-ext-diff', '--no-textconv'];
    const stat = await git(worktreePath, [...diff, '--stat', base, '--'], snapshot);
    const patch = await git(worktreePath, [...diff, '--binary', base, '--'], snapshot);
    const names = await git(worktreePath, [...diff, '--name-only', '-z', base, '--'], snapshot);
    return { stat, patch, filesChanged: names.split('\0').filter(Boolean).length };
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

export async function commitAll(worktreePath: string, message: string): Promise<string | null> {
  const dirs = await git(worktreePath, ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir']);
  const [gitDir, commonDir] = dirs.trimEnd().split(/\r?\n/);
  if (resolve(gitDir) === resolve(commonDir)) throw new Error('commitAll requires a linked worktree');
  await git(worktreePath, ['symbolic-ref', '--quiet', 'HEAD']);
  await git(worktreePath, ['add', '-A', '--', ':/']);
  if (!(await git(worktreePath, ['diff', '--cached', '--name-only', '-z']))) return null;
  await git(worktreePath, ['commit', '-m', message]);
  return resolveRef(worktreePath, 'HEAD');
}

export async function removeWorktree(repoPath: string, worktreePath: string, opts: { force?: boolean } = {}): Promise<void> {
  const args = ['worktree', 'remove'];
  if (opts.force) args.push('--force');
  await git(repoPath, [...args, '--', resolve(worktreePath)]);
}
