import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { commitAll, createWorktree, isGitRepo, removeWorktree, resolveRef, worktreeDiff } from '../../src/core/worktree.js';

async function git(cwd: string, ...args: string[]): Promise<string> {
  const child = spawn('git', args, { cwd, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve(stdout.trimEnd()) : reject(new Error(stderr)));
  });
}

const tmp = resolve('.chorus-dev/tmp');
let dir: string;
let repo: string;
let worktree: string;
beforeEach(async () => {
  mkdirSync(tmp, { recursive: true });
  dir = mkdtempSync(join(tmp, 'worktree-'));
  repo = join(dir, 'repo');
  worktree = join(dir, 'worker space');
  mkdirSync(repo);
  await git(repo, 'init', '-b', 'main');
  await git(repo, 'config', 'user.name', 'Chorus Test');
  await git(repo, 'config', 'user.email', 'chorus@example.invalid');
  await git(repo, 'config', 'commit.gpgSign', 'false');
  writeFileSync(join(repo, 'base.txt'), 'base\n');
  await git(repo, 'add', 'base.txt');
  await git(repo, 'commit', '-m', 'base');
});
afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));

it('isolates a branch, previews staged and untracked edits and commits only in that branch', async () => {
  const baseCommit = await git(repo, 'rev-parse', 'HEAD');
  const branch = 'chorus/test/d1';
  expect(await isGitRepo(repo)).toBe(true);
  expect(await isGitRepo(join(dir, 'missing'))).toBe(false);
  expect(await resolveRef(repo, 'main')).toBe(baseCommit);
  await expect(resolveRef(repo, 'missing')).rejects.toThrow();
  expect(await createWorktree({ repoPath: repo, baseRef: 'main', branch, path: worktree })).toEqual({
    path: worktree, branch, baseCommit,
  });
  expect(await isGitRepo(worktree)).toBe(true);
  expect(await commitAll(worktree, 'empty')).toBeNull();
  writeFileSync(join(worktree, 'base.txt'), 'staged\n');
  await git(worktree, 'add', 'base.txt');
  writeFileSync(join(worktree, 'base.txt'), 'worker edit\n');
  writeFileSync(join(worktree, 'new file.txt'), 'new content\n');
  const before = await git(worktree, 'diff', '--cached');
  const diff = await worktreeDiff(worktree, baseCommit);
  expect(diff.filesChanged).toBe(2);
  expect(diff.patch).toContain('+worker edit');
  expect(diff.patch).toContain('+new content');
  expect(diff.stat).toContain('new file.txt');
  expect(await git(worktree, 'diff', '--cached')).toBe(before);
  expect(await git(worktree, 'ls-files', '--others', '--exclude-standard')).toBe('new file.txt');
  await expect(removeWorktree(repo, worktree)).rejects.toThrow();
  const commit = await commitAll(worktree, 'worker edits');
  expect(commit).toBe(await resolveRef(repo, branch));
  expect(commit).not.toBe(baseCommit);
  expect(await resolveRef(repo, 'main')).toBe(baseCommit);
  expect(await commitAll(worktree, 'again')).toBeNull();
  expect(await worktreeDiff(worktree, commit!)).toEqual({ patch: '', stat: '', filesChanged: 0 });
  expect((await worktreeDiff(worktree, baseCommit)).filesChanged).toBe(2);
  await removeWorktree(repo, worktree);
  expect(existsSync(worktree)).toBe(false);
});

it('refuses commits in the primary checkout and a detached worktree, and supports forced removal', async () => {
  await expect(commitAll(repo, 'wrong checkout')).rejects.toThrow();
  await createWorktree({ repoPath: repo, baseRef: 'HEAD', branch: 'worker', path: worktree });
  await git(worktree, 'checkout', '--detach');
  writeFileSync(join(worktree, 'untracked'), 'keep until forced');
  await expect(commitAll(worktree, 'no branch')).rejects.toThrow();
  await removeWorktree(repo, worktree, { force: true });
  expect(existsSync(worktree)).toBe(false);
});
