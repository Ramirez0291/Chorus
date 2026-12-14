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

  private firstCommit(edit: NormalizedEdit, branchName?: string): GitCommit | undefined {
    const checkout = edit.checkout;
    if (edit.kind !== 'code_file' || !checkout || !edit.at) return undefined;
    const branch = branchName ? this.git.branches.find(b => b.name === branchName)
      : this.git.branches.find(b => b.worktreePath && pathKey(checkout) === pathKey(b.worktreePath));
    if (branchName && !branch) return undefined;
    const head = branch?.headSha ?? this.git.baseSha;
    const history = head ? this.git.ancestors.get(head) : undefined;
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

  merged(sha: string): boolean {
    return !!this.git.baseSha && this.git.ancestors.get(this.git.baseSha)?.has(sha) === true;
  }

  unmergedStatus(source: EditSource, edit: NormalizedEdit): FlowArtifactSummary['status'] {
    if (edit.kind === 'doc_artifact') return 'artifact_only';
    const dirty = edit.checkout ? this.git.dirty.get(pathKey(edit.checkout)) : undefined;
    if (dirty && [...dirty].some(file => relKey(file) === relKey(edit.relPath))) return 'uncommitted';
    if (source.worktree || (edit.checkout && this.git.branches.some(branch => branch.isChorusWorktree
      && branch.worktreePath && pathKey(branch.worktreePath) === pathKey(edit.checkout!)))
      || this.git.branches.some(branch => branch.name === source.branch && !branch.mergedIntoBase)) return 'in_worktree';
    return 'uncommitted';
  }
}
