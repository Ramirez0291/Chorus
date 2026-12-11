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

  match(source: EditSource, edits: NormalizedEdit[]): CommitMatch | null {
    const exact = source.sha ? this.commits.get(source.sha.toLowerCase()) : undefined;
    const relevant = edits.filter(edit => edit.kind === 'code_file' && edit.checkout);
    const files = new Set(relevant.map(edit => relKey(edit.relPath)));
    const lastEdit = relevant.reduce((last, edit) => Math.max(last, edit.at), 0);
    if (exact) return { commit: exact, exact: true, matched: files.size, total: files.size, delay: exact.at - lastEdit };
    if (!files.size || !lastEdit) return null;
    const branch = this.git.branches.find(branch => branch.name === source.branch)
      ?? this.git.branches.find(({ worktreePath }) => worktreePath && relevant.some(edit => edit.checkout && pathKey(edit.checkout) === pathKey(worktreePath)));
    // A vanished or renamed historical branch has no reachability evidence.
    if (source.branch && !branch) return null;
    const sha = branch?.headSha ?? this.git.baseSha;
    const compatible = sha ? this.git.ancestors.get(sha) : undefined;
    if (!compatible) return null;
    const candidates = new Set([...files].flatMap(file => this.byFile.get(file) ?? []));
    let best: CommitMatch | null = null;
    let bestScore = 0.40;
    for (const commit of candidates) {
      const delay = commit.at - lastEdit;
      // Git timestamps have whole-second precision.
      if (delay < -999 || !compatible.has(commit.sha)) continue;
      const touched = this.filesByCommit.get(commit.sha)!;
      const matched = [...files].filter(file => touched.has(file)).length;
      const f1 = 2 * matched / (files.size + touched.size);
      const score = f1 * Math.exp(-Math.max(0, delay) / (7 * DAY)) * (commit.parents.length > 1 ? 0.9 : 1);
      if (score < bestScore || (best && score === bestScore && delay >= best.delay)) continue;
      bestScore = score;
      best = { commit, exact: false, matched, total: files.size, delay: Math.max(0, delay) };
    }
    return best;
  }

  includes(match: CommitMatch, edit: NormalizedEdit): boolean {
    return edit.kind === 'code_file' && edit.checkout !== null
      && (match.exact || this.filesByCommit.get(match.commit.sha)?.has(relKey(edit.relPath)) === true);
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
