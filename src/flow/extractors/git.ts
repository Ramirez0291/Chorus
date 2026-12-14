import path from 'node:path';
import { pathKey, readGit } from '../project-resolver.js';
import type { FlowGitBranch } from '../types.js';
import { gitPath } from './patch.js';
import type { PatchEntry } from './patch.js';

export interface GitCommit {
  sha: string;
  parents: string[];
  at: number;
  refs: string[];
  author: string;
  subject: string;
  edits: PatchEntry[];
}

export interface GitFlow {
  baseBranch: string | null;
  baseSha: string | null;
  headSha: string | null;
  commits: GitCommit[];
  branches: FlowGitBranch[];
  dirty: Map<string, Set<string>>;
  ancestors: Map<string, Set<string>>;
  warnings: string[];
}

export function emptyGit(): GitFlow {
  return { baseBranch: null, baseSha: null, headSha: null, commits: [], branches: [], dirty: new Map(), ancestors: new Map(), warnings: [] };
}

function diffPath(input: string): string {
  return gitPath(input).replace(/\{([^{}]*) => ([^{}]*)\}/g, '$2').replace(/^.* => /, '');
}

export function parseGitLog(input: string): GitCommit[] {
  const commits: GitCommit[] = [];
  for (const record of input.split('\x1e')) {
    const [header, ...lines] = record.split(/\r?\n/);
    if (!header) continue;
    const [sha, parentText, seconds, decorations, author, ...subject] = header.split('\x1f');
    if (!/^[0-9a-f]{40,64}$/.test(sha) || !/^\d+$/.test(seconds)) continue;
    const edits: PatchEntry[] = [];
    for (const line of lines) {
      const change = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line);
      if (change) edits.push({ path: diffPath(change[3]), insertions: Number(change[1]) || 0, deletions: Number(change[2]) || 0 });
    }
    commits.push({ sha, parents: parentText.split(' ').filter(Boolean), at: Number(seconds) * 1000, refs: decorations.split(', ').filter(Boolean), author, subject: subject.join('\x1f'), edits });
  }
  return commits;
}

function worktrees(input: string): { path: string; sha: string; branch: string | null; bare: boolean }[] {
  const result = [];
  for (const record of input.split('\0\0')) {
    const values = record.split('\0');
    const directory = values.find(value => value.startsWith('worktree '))?.slice(9);
    if (directory) result.push({ path: path.resolve(directory), sha: values.find(value => value.startsWith('HEAD '))?.slice(5) ?? '',
      branch: values.find(value => value.startsWith('branch refs/heads/'))?.slice(18) ?? null, bare: values.includes('bare') });
  }
  return result;
}

function dirtyFiles(input: string): Set<string> {
  const entries = input.split('\0');
  const files = new Set<string>();
  for (let i = 0; i < entries.length; i++) {
    const record = entries[i];
    if (!record) continue;
    files.add(record.slice(3));
    if (/[RC]/.test(record.slice(0, 2)) && entries[i + 1]) files.add(entries[++i]);
  }
  return files;
}

function reachable(head: string, parents: Map<string, string[]>): Set<string> {
  const found = new Set<string>();
  const pending = [head];
  while (pending.length) {
    const sha = pending.pop()!;
    if (found.has(sha)) continue;
    found.add(sha);
    pending.push(...parents.get(sha) ?? []);
  }
  return found;
}

export class GitExtractor {
  /** Read local branch subjects only. No file scans, remotes or author inference. */
  async recent(repoRoot: string, since: number, until: number) {
    const raw = await readGit(repoRoot, ['log', '--branches', '--no-show-signature', '--no-notes',
      '--format=%x1e%H%x1f%P%x1f%ct%x1f%x1f%x1f%s', '--max-count=201',
      '--since=@' + Math.floor(since / 1000), '--until=@' + Math.floor(until / 1000), '--']);
    const commits = parseGitLog(raw ?? '');
    const gitNotice = raw === null ? '未能读取本地提交' : commits.length > 200 ? '只列出最近 200 次提交' : undefined;
    return { commits: commits.slice(0,200), gitNotice };
  }

  async extract(repoRoot: string, opts: { limit?: number; baseRef?: string; committed?: string[] } = {}): Promise<GitFlow> {
    const git = emptyGit();
    const limit = Number.isSafeInteger(opts.limit) && opts.limit! > 0 ? opts.limit! : 2000;
    const [log, checkouts, symbolic, head, refs, revisions] = await Promise.all([
      readGit(repoRoot, ['-c', 'core.quotePath=false', 'log', '--all', 'HEAD', '--parents', '--date=unix',
        '--format=%x1e%H%x1f%P%x1f%ct%x1f%D%x1f%an%x1f%s', '--no-ext-diff', '--no-textconv', '--diff-merges=first-parent', '--numstat', '-n', String(limit)]),
      readGit(repoRoot, ['worktree', 'list', '--porcelain', '-z']),
      readGit(repoRoot, ['symbolic-ref', '--short', 'HEAD']),
      readGit(repoRoot, ['rev-parse', '--verify', 'HEAD']),
      readGit(repoRoot, ['for-each-ref', '--format=%(objectname) %(refname:strip=2)', 'refs/heads/']),
      readGit(repoRoot, ['rev-list', '--all', '--parents', 'HEAD']),
    ]);
    const headBranch = symbolic?.trim() || null;
    git.headSha = head?.trim() || null;
    const local = new Map((refs ?? '').split(/\r?\n/).filter(Boolean).map(line => [line.slice(line.indexOf(' ') + 1), line.slice(0, line.indexOf(' '))]));
    const requested = opts.baseRef?.replace(/^refs\/heads\//, '');
    git.baseBranch = [requested, 'main', 'master', headBranch].find(name => name && (local.has(name) || name === headBranch)) ?? null;
    git.baseSha = (git.baseBranch ? local.get(git.baseBranch) : undefined) ?? git.headSha;
    git.commits = parseGitLog(log ?? '');
    if (log === null && git.headSha) git.warnings.push('Git history could not be read.');
    if (git.commits.length === limit) git.warnings.push(`Git history is limited to the latest ${limit} commits.`);
    const included = new Set(git.commits.map(commit => commit.sha));
    for (const sha of new Set(opts.committed?.map(sha => sha.toLowerCase()))) {
      if (included.has(sha) || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(sha)) continue;
      const commit = await readGit(repoRoot, ['-c', 'core.quotePath=false', 'show', '--format=%x1e%H%x1f%P%x1f%ct%x1f%D%x1f%an%x1f%s',
        '--no-ext-diff', '--no-textconv', '--diff-merges=first-parent', '--numstat', sha, '--']);
      git.commits.push(...parseGitLog(commit ?? ''));
    }
    const parents = new Map(git.commits.map(commit => [commit.sha, commit.parents]));
    for (const line of (revisions ?? '').trim().split(/\r?\n/)) {
      const [sha, ...ancestors] = line.split(' ');
      if (sha) parents.set(sha, ancestors);
    }
    const trees = worktrees(checkouts ?? '');
    const baseHistory = git.baseSha ? reachable(git.baseSha, parents) : new Set<string>();
    if (git.baseSha) git.ancestors.set(git.baseSha, baseHistory);
    for (const [name, sha] of local) {
      const tree = trees.find(tree => tree.branch === name);
      const chorus = /^chorus\/(t_[\w-]+)\/d([1-9]\d*)$/.exec(name);
      // All commits reachable from a merged branch are already in base history.
      const history = baseHistory.has(sha) ? undefined : reachable(sha, parents);
      if (history) git.ancestors.set(sha, history);
      git.branches.push({ name, headSha: sha, isBase: name === git.baseBranch, isHead: name === headBranch,
        isChorusWorktree: Boolean(chorus), worktreePath: tree?.path ?? null, taskId: chorus?.[1] ?? null, dispatchId: chorus ? Number(chorus[2]) : null,
        mergedIntoBase: baseHistory.has(sha), aheadOfBase: history ? [...history].filter(id => !baseHistory.has(id)).length : 0 });
    }
    // Preserve individual reachability for merged branch heads too. A commit on
    // main can be newer than the linked branch's merge.
    const headIds = new Set(git.branches.map(branch => branch.headSha));
    for (const sha of headIds) if (!git.ancestors.has(sha)) git.ancestors.set(sha, reachable(sha, parents));
    const roots = new Set([repoRoot, ...trees.filter(tree => !tree.bare).map(tree => tree.path)]);
    for (const directory of roots) {
      const status = await readGit(directory, ['-c', 'core.fsmonitor=false', 'status', '--porcelain', '-z', '--untracked-files=all', '--ignore-submodules=all']);
      if (status !== null) git.dirty.set(pathKey(directory), dirtyFiles(status));
    }
    return git;
  }
}
