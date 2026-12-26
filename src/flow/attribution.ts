import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathKey, relativeTo } from './project-resolver.js';
import type { ResolvedProject } from './project-resolver.js';
import type { GitCommit, GitFlow } from './extractors/git.js';
import type { FileEdit } from './extractors/types.js';
import type { FlowArtifactSummary, FlowNode } from './types.js';

export interface EditSource {
  node: FlowNode;
  edits: FileEdit[];
  cwd?: string;
  worktree?: string;
  branch?: string;
  sha?: string;
}

export interface NormalizedEdit extends FileEdit {
  key: string;
  absPath: string | null;
  relPath: string;
  checkout: string | null;
}

const DAY = 86_400_000;
const relKey = (file: string) => process.platform === 'win32' ? file.toLowerCase() : file;

export function normalizeEdit(edit: FileEdit, source: EditSource, project: ResolvedProject, git: GitFlow): NormalizedEdit {
  const cwd = source.cwd ?? source.worktree ?? project.repoRoot ?? project.projectId;
  const absPath = path.resolve(cwd, edit.path);
  const roots = [source.worktree, ...git.branches.map(branch => branch.worktreePath), project.repoRoot, project.projectId]
    .filter((root): root is string => !!root).sort((a, b) => b.length - a.length);
  const checkout = roots.find(root => relativeTo(root, absPath) !== null) ?? null;
  const relPath = checkout ? relativeTo(checkout, absPath) || path.basename(absPath) : absPath;
  const key = edit.kind === 'code_file' && checkout ? 'repo:' + relKey(relPath) : edit.kind + ':' + pathKey(absPath);
  return { ...edit, key, relPath, absPath, checkout };
}

export interface CommitMatch {
  commit: GitCommit;
  exact: boolean;
  matched: number;
  total: number;
  delay: number;
}

export class CommitAttribution {
  private readonly byFile = new Map<string, GitCommit[]>();
  private readonly filesByCommit = new Map<string, Set<string>>();
  private readonly commits: Map<string, GitCommit>;

  constructor(private readonly git: GitFlow) {
    this.commits = new Map(git.commits.map(commit => [commit.sha, commit]));
    for (const commit of git.commits) {
      const paths = new Set(commit.edits.map(edit => relKey(edit.path)));
      this.filesByCommit.set(commit.sha, paths);
      for (const file of paths) {
        const list = this.byFile.get(file) ?? [];
        list.push(commit);
        this.byFile.set(file, list);
      }
    }
  }

  /** 这次编辑所在分支的全部提交。分支在本地删了、远端还留着的，用远端那份 */
  private history(edit: NormalizedEdit, branchName?: string): Set<string> | undefined {
    const checkout = edit.checkout;
    const branch = branchName ? this.git.branches.find(b => b.name === branchName) ?? this.git.branches.find(b => b.isRemote && b.name.slice(b.name.indexOf('/') + 1) === branchName)
      : checkout ? this.git.branches.find(b => b.worktreePath && pathKey(checkout) === pathKey(b.worktreePath)) : undefined;
    if (branchName && !branch) return undefined;
    const head = branch?.headSha ?? this.git.baseSha;
    return head ? this.git.ancestors.get(head) : undefined;
  }

  private firstCommit(edit: NormalizedEdit, branchName?: string): GitCommit | undefined {
    if (edit.kind !== 'code_file' || !edit.checkout || !edit.at) return undefined;
    const history = this.history(edit, branchName);
    if (!history) return undefined;
    let first: GitCommit | undefined;
    let ambiguous = false;
    for (const commit of this.byFile.get(relKey(edit.relPath)) ?? []) {
      // Git records whole seconds. Never break a same-file tie by log order.
      if (commit.at < edit.at - 999 || !history.has(commit.sha)) continue;
      if (!first || commit.at < first.at) {
        first = commit;
        ambiguous = false;
      } else if (commit.at === first.at && commit.sha !== first.sha) {
        ambiguous = true;
      }
    }
    return ambiguous ? undefined : first;
  }

  // An explicit dispatch SHA owns one diff. Native sessions may span many commits.
  batches(source: EditSource, edits: NormalizedEdit[]) {
    if (source.sha) {
      const commit = this.commits.get(source.sha.toLowerCase());
      return [{ edits, match: commit ? this.score(commit, edits, true) : null }];
    }
    const groups = new Map<string, { commit?: GitCommit; edits: NormalizedEdit[] }>();
    for (const edit of edits) {
      const branch = edit.branch ?? source.branch;
      const commit = this.firstCommit(edit, branch);
      const key = JSON.stringify([branch, edit.checkout, commit?.sha]);
      const group = groups.get(key) ?? { commit, edits: [] };
      group.edits.push(edit);
      groups.set(key,group);
    }
    // Overlap can reject a weak association, but cannot move it to a later commit.
    return [...groups.values()].map(({ commit, edits }) => ({
      edits, match: commit ? this.score(commit, edits, false) : null,
    }));
  }

  match(source: EditSource, edits: NormalizedEdit[]): CommitMatch | null {
    const batches = this.batches(source, edits);
    return batches.length === 1 ? batches[0]!.match : null;
  }

  private score(commit: GitCommit, edits: NormalizedEdit[], exact: boolean): CommitMatch | null {
    const relevant = edits.filter(edit => edit.kind === 'code_file' && edit.checkout);
    const files = new Set(relevant.map(edit => relKey(edit.relPath)));
    const lastEdit = relevant.reduce((last, edit) => Math.max(last, edit.at), 0);
    const touched = this.filesByCommit.get(commit.sha)!;
    const matched = [...files].filter(file => touched.has(file)).length;
    const delay = commit.at - lastEdit;
    if (!exact) {
      const f1 = 2 * matched / (files.size + touched.size);
      const score = f1 * Math.exp(-Math.max(0, delay) / (7 * DAY)) * (commit.parents.length > 1 ? 0.9 : 1);
      if (score < 0.40) return null;
    }
    return { commit, exact, matched, total: files.size, delay: exact ? delay : Math.max(0, delay) };
  }

  includes(match: CommitMatch, edit: NormalizedEdit): boolean {
    return edit.kind === 'code_file' && edit.checkout !== null
      && this.filesByCommit.get(match.commit.sha)?.has(relKey(edit.relPath)) === true;
  }

  /** 提交在主干上，或者内容已经以别的提交进了主干 */
  merged(sha: string): boolean {
    return this.git.landed.has(sha) || !!this.git.baseSha && this.git.ancestors.get(this.git.baseSha)?.has(sha) === true;
  }

  /** 对不上具体提交的编辑，看这个文件现在到底在哪。只说明内容的去向，不认定是哪次提交带走的 */
  currentStatus(source: EditSource, edit: NormalizedEdit): FlowArtifactSummary['status'] {
    if (edit.kind === 'doc_artifact' || !edit.checkout) return 'artifact_only';
    const dirty = this.git.dirty.get(pathKey(edit.checkout));
    if (dirty && [...dirty].some(file => relKey(file) === relKey(edit.relPath))) return 'uncommitted';
    const touching = this.byFile.get(relKey(edit.relPath)) ?? [];
    const later = touching.filter(commit => commit.at >= edit.at - 999);
    // 先看它自己那条分支上紧接着的提交，没有再看别的分支
    const history = this.history(edit, edit.branch ?? source.branch);
    const next = later.filter(commit => history?.has(commit.sha)).sort((a, b) => a.at - b.at)[0];
    if (next) return this.merged(next.sha) ? 'merged' : 'in_worktree';
    if (later.length) return later.some(commit => this.merged(commit.sha)) ? 'merged' : 'in_worktree';
    // 目录里是干净的，之后也没人提交过：Git 管着的就是改回去了，不归 Git 管的看还在不在
    return !touching.length && edit.absPath && existsSync(edit.absPath) ? 'artifact_only' : 'superseded';
  }
}
