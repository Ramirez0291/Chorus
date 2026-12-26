import path from 'node:path';
import { pathKey, readGit, runGit } from '../project-resolver.js';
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

/** 分支上有、主干上没有的一个提交 */
export interface AheadCommit {
  sha: string;
  at: number;
  /** 作者和 Co-Authored-By 里的署名，形如 Name <email> */
  signers: string[];
  files: string[];
  /** 内容已经以别的提交进了主干（摘取、变基过） */
  landed: boolean;
}

export interface GitRef {
  /** 远端分支带远端名，如 origin/feat/x */
  name: string;
  remote: string | null;
  sha: string;
  at: number;
  /** 远端的默认分支。历史和本地主干不相关的分支，拿它当起点 */
  isTrunk: boolean;
}

export interface GitFlow {
  baseBranch: string | null;
  baseSha: string | null;
  headSha: string | null;
  commits: GitCommit[];
  branches: FlowGitBranch[];
  dirty: Map<string, Set<string>>;
  ancestors: Map<string, Set<string>>;
  /** 自己不在主干历史里，但内容已经在主干的提交 */
  landed: Set<string>;
  warnings: string[];
}

export function emptyGit(): GitFlow {
  return { baseBranch: null, baseSha: null, headSha: null, commits: [], branches: [], dirty: new Map(), ancestors: new Map(), landed: new Set(), warnings: [] };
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

/** 本地和远端的分支，不含 origin/HEAD 这种指针 */
export async function readRefs(repoRoot: string): Promise<GitRef[]> {
  const text = await readGit(repoRoot, ['for-each-ref', '--format=%(objectname)%00%(refname)%00%(symref)%00%(committerdate:unix)', 'refs/heads/', 'refs/remotes/']);
  const rows = (text ?? '').split(/\r?\n/).filter(Boolean).map(line => line.split('\0'));
  const heads = new Set(rows.map(row => row[2]).filter(Boolean));
  const remoteOf = (ref: string) => /^refs\/remotes\/([^/]+)\//.exec(ref)?.[1] ?? null;
  const pointed = new Set([...heads].map(remoteOf));
  return rows.filter(row => !row[2]).map(([sha, ref, , at]) => {
    const remote = remoteOf(ref);
    return { name: ref.replace(/^refs\/(?:heads|remotes)\//, ''), remote, sha, at: Number(at) * 1000,
      isTrunk: remote !== null && (pointed.has(remote) ? heads.has(ref) : /\/(?:main|master)$/.test(ref) && ref.split('/').length === 4) };
  });
}

/** 主干：main 或 master；本地都没有就看远端的默认分支，再没有才用当前分支 */
export function pickBase(refs: GitRef[], headBranch: string | null, requested?: string): { name: string | null; sha: string | null } {
  const local = (name?: string | null) => refs.find(ref => !ref.remote && ref.name === name);
  const trunk = refs.find(ref => ref.isTrunk && ref.remote === 'origin') ?? refs.find(ref => ref.isTrunk);
  const base = local(requested?.replace(/^refs\/heads\//, '')) ?? local('main') ?? local('master')
    ?? local(trunk?.name.slice(trunk.remote!.length + 1)) ?? trunk ?? local(headBranch);
  return { name: base?.name ?? headBranch, sha: base?.sha ?? null };
}

/** tip 上有、哪条主干上都没有的提交，新的在前。合并提交自己没有内容，不算。算不出来返回 null */
export async function aheadCommits(repoRoot: string, trunks: string[], tip: string): Promise<AheadCommit[] | null> {
  if (!trunks.length) return [];
  const read = (...mark: string[]) => Promise.all(trunks.map(trunk => runGit(repoRoot, ['-c', 'core.quotePath=false', 'log', ...mark, '--right-only', '--no-merges',
    '--no-show-signature', '--no-notes', '--format=%x1e%H%x1f%P%x1f%ct%x1f%m%x1f%an <%ae>%x1f%(trailers:key=Co-Authored-By,valueonly,unfold,separator=%x1f)',
    '--no-ext-diff', '--no-textconv', '--no-renames', '--numstat', `${trunk}...${tip}`, '--'], { timeoutMs: 15_000 })));
  // 主干走得太远时逐个比内容会超时，那就只数提交，不认摘取过的
  let logs = await read('--cherry-mark');
  if (logs.some(log => log?.exitCode !== 0)) logs = await read();
  if (logs.some(log => log?.exitCode !== 0)) return null;
  // 借用 parseGitLog：refs 位置放的是标记（= 表示内容相同），subject 位置放的是共同署名
  const sides = logs.map(log => new Map(parseGitLog(log!.stdout).map(commit => [commit.sha, commit])));
  return [...sides[0].values()].filter(commit => sides.every(side => side.has(commit.sha))).map(commit => ({
    sha: commit.sha, at: commit.at, files: commit.edits.map(edit => edit.path),
    signers: [commit.author, ...commit.subject.split('\x1f')].filter(Boolean),
    landed: sides.some(side => side.get(commit.sha)!.refs[0] === '='),
  }));
}

export function worktrees(input: string): { path: string; sha: string; branch: string | null; bare: boolean }[] {
  const result = [];
  for (const record of input.split('\0\0')) {
    const values = record.split('\0');
    const directory = values.find(value => value.startsWith('worktree '))?.slice(9);
    if (directory) result.push({ path: path.resolve(directory), sha: values.find(value => value.startsWith('HEAD '))?.slice(5) ?? '',
      branch: values.find(value => value.startsWith('branch refs/heads/'))?.slice(18) ?? null, bare: values.includes('bare') });
  }
  return result;
}

/** git status --porcelain -z 的结果：路径 → 两位状态码。嵌在里面的别的仓库只有一个目录名，不算改动 */
export function statusEntries(input: string): Map<string, string> {
  const entries = input.split('\0');
  const files = new Map<string, string>();
  for (let i = 0; i < entries.length; i++) {
    const record = entries[i];
    if (!record) continue;
    const code = record.slice(0, 2);
    if (record.endsWith('/')) continue;
    files.set(record.slice(3), code);
    if (/[RC]/.test(code) && entries[i + 1]) files.set(entries[++i], code);
  }
  return files;
}

/** 从 heads 能走到的提交。遇到 known 里的就停，也不算进来 */
function reachable(heads: string[], parents: Map<string, string[]>, known?: Set<string>): Set<string> {
  const found = new Set<string>();
  const pending = [...heads];
  while (pending.length) {
    const sha = pending.pop()!;
    if (found.has(sha) || known?.has(sha)) continue;
    found.add(sha);
    pending.push(...parents.get(sha) ?? []);
  }
  return found;
}

export class GitExtractor {
  private readonly compared = new Map<string, ReturnType<typeof aheadCommits>>();

  /** aheadCommits 加缓存。提交不会变，算过一次一直有效 */
  async ahead(repoRoot: string, trunks: string[], tip: string): Promise<AheadCommit[] | null> {
    const key = [...trunks, tip].join();
    let commits = this.compared.get(key);
    if (!commits) {
      if (this.compared.size > 1000) this.compared.clear();
      this.compared.set(key, commits = aheadCommits(repoRoot, trunks, tip));
    }
    const value = await commits;
    if (!value) this.compared.delete(key);
    return value;
  }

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
      readRefs(repoRoot),
      readGit(repoRoot, ['rev-list', '--all', '--parents', 'HEAD']),
    ]);
    const headBranch = symbolic?.trim() || null;
    git.headSha = head?.trim() || null;
    const local = refs.filter(ref => !ref.remote);
    const base = pickBase(refs, headBranch, opts.baseRef);
    git.baseBranch = base.name;
    git.baseSha = base.sha ?? git.headSha;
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
    const baseHistory = git.baseSha ? reachable([git.baseSha], parents) : new Set<string>();
    if (git.baseSha) git.ancestors.set(git.baseSha, baseHistory);
    // 远端分支只留本地没有的：别的电脑或云端推上来、还没拉到本地分支里的。克隆来的仓库可能带着上千条，早就不动的不看
    const localHistory = reachable(local.map(ref => ref.sha), parents);
    const remote = refs.filter(ref => ref.remote && (ref.name === base.name || included.has(ref.sha) && !baseHistory.has(ref.sha) && !localHistory.has(ref.sha)));
    for (const { name, sha, remote: isRemote } of [...local, ...remote]) {
      const tree = isRemote ? undefined : trees.find(tree => tree.branch === name);
      const chorus = /^chorus\/(t_[\w-]+)\/d([1-9]\d*)$/.exec(name);
      // All commits reachable from a merged branch are already in base history.
      const history = baseHistory.has(sha) ? undefined : reachable([sha], parents, isRemote ? baseHistory : undefined);
      if (history) git.ancestors.set(sha, history);
      git.branches.push({ name, isRemote: isRemote !== null, headSha: sha, isBase: name === base.name, isHead: !isRemote && name === headBranch,
        isChorusWorktree: Boolean(chorus), worktreePath: tree?.path ?? null, taskId: chorus?.[1] ?? null, dispatchId: chorus ? Number(chorus[2]) : null,
        mergedIntoBase: baseHistory.has(sha), aheadOfBase: history ? [...history].filter(id => !baseHistory.has(id)).length : 0 });
    }
    // 摘取或变基过的提交换了 SHA，内容其实已经进了主干。只查最近动过的分支
    if (git.baseSha) {
      const trunk = git.baseSha;
      const updated = new Map(refs.map(ref => [ref.sha, ref.at]));
      const open = git.branches.filter(branch => !branch.mergedIntoBase).sort((a, b) => updated.get(b.headSha)! - updated.get(a.headSha)!);
      await Promise.all(open.slice(0, 12).map(async branch => {
        const commits = await this.ahead(repoRoot, [trunk], branch.headSha);
        if (!commits) return;
        for (const commit of commits) if (commit.landed) git.landed.add(commit.sha);
        branch.aheadOfBase = commits.filter(commit => !commit.landed).length;
        branch.mergedIntoBase = !branch.aheadOfBase;
      }));
    }
    // Preserve individual reachability for merged branch heads too. A commit on
    // main can be newer than the linked branch's merge.
    const headIds = new Set(git.branches.map(branch => branch.headSha));
    for (const sha of headIds) if (!git.ancestors.has(sha)) git.ancestors.set(sha, reachable([sha], parents));
    const roots = new Set([repoRoot, ...trees.filter(tree => !tree.bare).map(tree => tree.path)]);
    for (const directory of roots) {
      const status = await readGit(directory, ['-c', 'core.fsmonitor=false', 'status', '--porcelain', '-z', '--untracked-files=all', '--ignore-submodules=all']);
      if (status !== null) git.dirty.set(pathKey(directory), new Set(statusEntries(status).keys()));
    }
    return git;
  }
}
