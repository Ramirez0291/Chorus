import { homedir } from 'node:os';
import { weekBounds, weeklyActivity, type WeekProject } from './week.js';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { defaultHome, resolveDbPath } from '../core/db.js';
import type { ChorusConfig, CommandAction } from '../panel/types.js';
import { CommandBuilder, detectCliPrefix, quoteArg } from '../panel/commands.js';
import { ReadOnlyDb } from '../panel/readonly.js';
import { FlowCacheDb } from './cache-db.js';
import { changesText } from './changes-text.js';
import { ChangesReader, describeChanges, fetchRemotes } from './changes.js';
import { AgyExtractor } from './extractors/agy.js';
import { ChorusExtractor } from './extractors/chorus.js';
import type { ChorusData, ChorusDispatch, ChorusTask } from './extractors/chorus.js';
import { ClaudeExtractor } from './extractors/claude.js';
import { CodexExtractor } from './extractors/codex.js';
import { GitExtractor } from './extractors/git.js';
import { MemoryExtractor } from './extractors/memory.js';
import { emptySession, touch, uniqueEdits } from './extractors/log-utils.js';
import type { NativeSession } from './extractors/types.js';
import { exportFlowGraph } from './export.js';
import { buildProjectFlow, traceLineage } from './graph-builder.js';
import { ProjectResolver, nearestCheckout, pathKey } from './project-resolver.js';
import type { ResolvedProject } from './project-resolver.js';
import { FLOW_SCHEMA_VERSION } from './types.js';
import type { FlowExportFormat, FlowExportResult, FlowNode, FlowNodeDetail, FlowProjectSummary, ProjectChanges, ProjectFlowGraph } from './types.js';

export * from './types.js';
export { FlowCacheDb, ProjectResolver, AgyExtractor, ClaudeExtractor, CodexExtractor, ChorusExtractor, GitExtractor, MemoryExtractor,
  buildProjectFlow, traceLineage, exportFlowGraph, changesText, fetchRemotes };
export type { GraphInput } from './graph-builder.js';
export type { ResolvedProject } from './project-resolver.js';

const DAY = 86_400_000;
const keyOf = (session: Pick<NativeSession, 'vendor' | 'id'>) => session.vendor + ':' + session.id;
const CHECKED_SHA = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i;

export interface FlowServiceOptions {
  home?: string;
  userHome?: string;
  dbPath?: string;
  cache?: FlowCacheDb;
  sources?: { claude?: readonly string[]; agy?: readonly string[]; codex?: readonly string[] };
  assetsDir?: string;
  gitLimit?: number;
  reviewRepos?: readonly string[];
  cliPrefix?: ChorusConfig['panel']['cliPrefix'];
  now?: () => number;
}

interface Query {
  projectId?: string;
  repoPath?: string;
  taskId?: string;
  sessionId?: string;
  days?: number;
  includePrivateMemory?: boolean;
}

interface ProjectData {
  project: ResolvedProject;
  sessions: NativeSession[];
  chorus: ChorusData;
  lastActivity: number;
}

interface Built {
  graph: ProjectFlowGraph;
  text: Map<string, string>;
  dispatches: Map<number, ChorusDispatch>;
  builtAt: number;
}

function windowDays(value?: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? Math.min(36_500, value) : 30;
}

function recentDispatch(dispatch: ChorusDispatch, since: number): boolean {
  return Math.max(dispatch.finishedAt ?? 0, dispatch.absorbedAt ?? 0, dispatch.at, dispatch.audit.at(-1)?.at ?? 0) >= since
    || ['running', 'pending', 'unknown'].includes(dispatch.status);
}

export class FlowService {
  private readonly home: string;
  private readonly opts: FlowServiceOptions;
  private readonly cache: FlowCacheDb;
  private readonly resolver = new ProjectResolver();
  private readonly chorus: ChorusExtractor;
  private readonly memory: MemoryExtractor;
  private readonly git = new GitExtractor();
  private readonly changes = new ChangesReader(this.git);
  private readonly claude: ClaudeExtractor;
  private readonly agy: AgyExtractor;
  private readonly codex: CodexExtractor;
  private readonly details = new Map<string, Built>();
  private readonly commands: CommandBuilder;

  constructor(homeOrOptions: string | FlowServiceOptions = {}, overrides: FlowServiceOptions = {}) {
    this.opts = typeof homeOrOptions === 'string' ? { ...overrides, home: homeOrOptions } : homeOrOptions;
    this.home = path.resolve(this.opts.home ?? defaultHome());
    const userHome = this.opts.userHome ?? homedir();
    const { sources } = this.opts;
    this.cache = this.opts.cache ?? new FlowCacheDb(this.home);
    this.chorus = new ChorusExtractor(this.home, new ReadOnlyDb(resolveDbPath({ home: this.home, dbPath: this.opts.dbPath })));
    this.memory = new MemoryExtractor(this.home);
    this.claude = new ClaudeExtractor(sources?.claude ?? [path.join(userHome, '.claude', 'projects')], this.cache);
    this.agy = new AgyExtractor(sources?.agy ?? ['antigravity', 'antigravity-cli'].map(name => path.join(userHome, '.gemini', name, 'brain')), this.cache);
    this.codex = new CodexExtractor(sources?.codex ?? ['sessions', 'archived_sessions'].map(name => path.join(userHome, '.codex', name)), this.cache);
    this.commands = new CommandBuilder(detectCliPrefix(this.opts.cliPrefix ?? 'auto'), this.home);
  }

  private readonly weekSources = new Map<string,string>();

  weekSource(ref: string) {
    const text = this.weekSources.get(ref);
    if (!text) throw Error('记录已刷新，请重新选择这一天。');
    return text;
  }

  async week(offset = 0, days: 3 | 7 = 7) {
    const now = this.opts.now?.() ?? Date.now();
    const bounds = weekBounds(now, offset).slice(-days - 1);
    const since = bounds[0]!;
    const until = Math.min(bounds.at(-1)! - 1, now);
    const [discovered, memories] = await Promise.all([this.discover(since, {}, true), this.memory.extract({ now })]);
    const projects: WeekProject[] = [...discovered];
    const roots = projects.flatMap(p => p.project.repoRoot ?? []);
    const known = new Set(projects.map(p => p.project.projectId));
    const custom = this.opts.reviewRepos ?? (process.env.CHORUS_REPOS ?? '').split(path.delimiter);
    for (const root of new Set([...custom, ...this.cache.recentRepos(offset ? [] : roots,now)])) {
      if (!path.isAbsolute(root) || /^[\\/]{2}/.test(root) || known.has(pathKey(root))) continue;
      if (!existsSync(root)) continue;
      const project = await this.resolver.resolve(root);
      if (!project.isGitRepo || known.has(project.projectId)) continue;
      known.add(project.projectId);
      projects.push(this.emptyProject(project));
    }
    const normalize = (s:string) => process.platform === 'win32' ? s.toLowerCase() : s;
    for (const m of memories) {
      if (m.type !== 'decision' || m.at < since || m.at > until ||
          !['user_confirmed','user_said'].includes(m.evidence_level)) continue;
      const matches = projects.filter(({project:p}) => [p.name,p.projectId,p.repoRoot].some(v => v && normalize(v) === normalize(m.project)));
      if (matches.length === 1) (matches[0]!.decisions ??= []).push(m);
    }
    // Bound concurrent Git processes even on a machine with many checkouts.
    for (let i = 0; i < projects.length; i += 4) {
      await Promise.all(projects.slice(i,i+4).map(async p => {
        if (p.project.repoRoot) Object.assign(p,await this.git.recent(p.project.repoRoot,since,until));
      }));
    }
    const sources = new Map<string,string>();
    const result = weeklyActivity(projects, bounds, now, sources);
    for (const [ref,text] of sources) {
      this.weekSources.delete(ref);
      this.weekSources.set(ref,text);
    }
    while (this.weekSources.size > Math.max(2000,sources.size)) this.weekSources.delete(this.weekSources.keys().next().value!);
    return result;
  }

  async listProjects(opts: { days?: number } = {}): Promise<FlowProjectSummary[]> {
    const now = this.opts.now?.() ?? Date.now();
    const days = windowDays(opts.days);
    const projects = await this.discover(now - days * DAY);
    const result: FlowProjectSummary[] = [];
    for (const data of projects) result.push((await this.build(data, { days }, now, false)).graph.project);
    return result.sort((a, b) => b.lastAt - a.lastAt || a.projectId.localeCompare(b.projectId));
  }

  async getProjectFlow(opts: Query): Promise<ProjectFlowGraph> {
    return (await this.load(opts)).graph;
  }

  /** 还没合进主干的改动，按文件汇总。只读本机的 Git 和会话记录，不联网 */
  async getProjectChanges(opts: { projectId?: string; repoPath?: string; days?: number }): Promise<ProjectChanges> {
    const now = this.opts.now?.() ?? Date.now();
    const days = opts.days === undefined ? 14 : windowDays(opts.days);
    const project = await this.resolver.resolve(opts.repoPath ?? opts.projectId ?? process.cwd());
    if (!project.repoRoot) {
      const { projectId, name, repoRoot, isGitRepo } = project;
      return { schemaVersion: FLOW_SCHEMA_VERSION, generatedAt: new Date(now).toISOString(), project: { projectId, name, repoRoot, isGitRepo },
        baseBranch: null, days, remotes: [], fetchedAt: null, lines: [], writers: [], files: [], totalFiles: 0, skipped: [], notes: [], warnings: [] };
    }
    const [scan, projects] = await Promise.all([this.changes.scan(project, days, now), this.discover(now - days * DAY)]);
    const data = projects.find(item => item.project.projectId === project.projectId);
    return describeChanges(scan, { project, sessions: data?.sessions ?? [], chorus: data?.chorus, days, now });
  }

  async getNodeDetail(opts: { projectId: string; nodeId: string; days?: number }): Promise<FlowNodeDetail> {
    const now = this.opts.now?.() ?? Date.now();
    const key = this.detailKey(opts.projectId, opts.days);
    const cached = this.details.get(key);
    const built = cached && now - cached.builtAt < 60_000 ? cached : await this.load(opts);
    const node = built.graph.nodes.find(node => node.id === opts.nodeId);
    if (!node) throw new Error('Flow node not found');
    const dispatch = typeof node.dispatchId === 'number' ? built.dispatches.get(node.dispatchId) : undefined;
    const files = dispatch && node.kind === 'chorus_dispatch' ? await this.chorus.detail(dispatch.id) : null;
    const text = files?.final.text ?? built.text.get(node.id) ?? node.summary ?? null;
    const fullText = text?.slice(0, 64_000) ?? null;
    return {
      node, fullText, fullTextTruncated: Boolean(files?.final.truncated || (text && text.length > 64_000)),
      instruction: node.kind === 'chorus_dispatch' ? dispatch?.instruction ?? null : null,
      diffStat: dispatch?.diffStat ?? null, diffPreview: files?.diff.text ?? null, diffTruncated: files?.diff.truncated ?? false,
      gates: dispatch?.gates ?? [], handoff: dispatch?.handoff ?? null, softMemoryIds: dispatch?.softMemoryIds ?? [],
      wave: built.graph.waves.find(wave => wave.id === (node.waveId ?? node.id)) ?? null,
      ...traceLineage(built.graph, node.id), actions: this.actions(built.graph, node),
    };
  }

  async exportFlow(opts: { projectId: string; format: FlowExportFormat; days?: number; redact?: boolean }): Promise<FlowExportResult> {
    const graph = await this.getProjectFlow(opts);
    return exportFlowGraph(graph, opts.format, { redact: opts.redact, assetsDir: this.opts.assetsDir });
  }

  close(): void {
    this.details.clear();
    this.cache.close();
    this.chorus.close();
  }

  private detailKey(projectId: string, days?: number): string {
    return JSON.stringify([pathKey(projectId), windowDays(days)]);
  }

  private async load(opts: Query): Promise<Built> {
    const now = this.opts.now?.() ?? Date.now();
    const days = windowDays(opts.days);
    const requested = opts.repoPath ?? opts.projectId;
    const explicit = requested ? await this.resolver.resolve(requested) : undefined;
    const projects = await this.discover(now - days * DAY, opts);
    let selected = explicit ? projects.find(data => data.project.projectId === explicit.projectId) : undefined;
    if (!explicit && opts.taskId) selected = projects.find(data => data.chorus.tasks.some(task => task.id === opts.taskId));
    if (!explicit && opts.sessionId) {
      const bare = opts.sessionId.replace(/^(?:codex|claude|agy):/, '');
      selected ??= projects.find(data => data.sessions.some(session => !session.editsOnly &&
        (session.id === opts.sessionId || session.id === bare || keyOf(session) === opts.sessionId))
        || data.chorus.dispatches.some(dispatch => dispatch.nativeSessionId === opts.sessionId || dispatch.nativeSessionId === bare));
    }
    if (!explicit && !selected && (opts.taskId || opts.sessionId)) throw new Error('Flow task or session not found');
    selected ??= explicit ? this.emptyProject(explicit) : projects[0] ?? this.emptyProject(await this.resolver.resolve(this.home));
    const built = await this.build(selected, { ...opts, days }, now, true);
    const key = this.detailKey(selected.project.projectId, days);
    this.details.delete(key);
    this.details.set(key, built);
    if (this.details.size > 8) this.details.delete(this.details.keys().next().value!);
    return built;
  }

  private emptyProject(project: ResolvedProject, warnings: string[] = []): ProjectData {
    return { project, sessions: [], chorus: { tasks: [], dispatches: [], approvals: [], board: [], audit: [], warnings }, lastActivity: 0 };
  }

  private async discover(since: number, focus: Query = {}, review = false): Promise<ProjectData[]> {
    const [claude, agy, codex, chorus] = await Promise.all([
      this.claude.extract(since), this.agy.extract(since), this.codex.extract(since), this.chorus.extract(since, focus.taskId, focus.sessionId),
    ]);
    const activities = this.chorus.activities(since, this.opts.now?.() ?? Date.now());
    const sessions = [...new Map([...claude, ...agy, ...codex, ...activities].map(session => [keyOf(session), session])).values()];
    const sessionByKey = new Map(sessions.map(session => [keyOf(session), session]));
    const sessionParent = new Map<string, string>();
    for (const session of sessions) {
      if (session.parentId) sessionParent.set(keyOf(session), keyOf({ vendor: session.vendor, id: session.parentId }));
      for (const spawn of session.spawns) if (spawn.agentId) sessionParent.set(keyOf({ vendor: session.vendor, id: spawn.agentId }), keyOf(session));
    }
    const focusBareSession = focus.sessionId?.replace(/^(?:codex|claude|agy):/, '');
    const dispatches = chorus.dispatches.filter(dispatch => recentDispatch(dispatch, since) || dispatch.taskId === focus.taskId || (!!focusBareSession && (dispatch.nativeSessionId === focus.sessionId || dispatch.nativeSessionId === focusBareSession)));
    const dispatchesByTask = new Map<string, ChorusDispatch[]>();
    const byNative = new Map<string, ChorusDispatch>();
    for (const dispatch of dispatches) {
      const group = dispatchesByTask.get(dispatch.taskId) ?? [];
      group.push(dispatch);
      dispatchesByTask.set(dispatch.taskId, group);
      if (dispatch.nativeSessionId) byNative.set(keyOf({ vendor: dispatch.vendor, id: dispatch.nativeSessionId }), dispatch);
    }
    const active = new Set(sessions.filter(session => session.lastAt >= since || session.id === focus.sessionId || session.id === focusBareSession || keyOf(session) === focus.sessionId || byNative.has(keyOf(session))).map(keyOf));
    for (const key of active) {
      const parent = sessionParent.get(key);
      if (parent && sessionByKey.has(parent)) active.add(parent);
    }
    // A recently delivered late result may outlive the transcript's timestamp.
    for (const session of sessions) for (const spawn of session.spawns) {
      if (Math.max(spawn.at, spawn.finishAt ?? 0, spawn.absorbAt ?? 0) < since) continue;
      active.add(keyOf(session));
      if (spawn.agentId) active.add(keyOf({ vendor: session.vendor, id: spawn.agentId }));
    }
    const projectByTask = new Map<string, ResolvedProject>();
    const projectBySession = new Map<string, ResolvedProject>();
    const projects = new Map<string, ProjectData>();
    const obtain = (project: ResolvedProject) => {
      let data = projects.get(project.projectId);
      if (!data) projects.set(project.projectId, data = this.emptyProject(project, chorus.warnings));
      return data;
    };
    const resolveSession = async (session?: NativeSession) => {
      if (!session) return undefined;
      const dirs = [session.cwd, ...session.workspacePaths].filter((dir): dir is string => Boolean(dir));
      let fallback: ResolvedProject | undefined;
      for (const directory of new Set(dirs)) {
        const project = await this.resolver.resolve(directory);
        if (project.isGitRepo) return project;
        fallback ??= project;
      }
      return fallback;
    };
    const resolveTask = async (task: ChorusTask): Promise<ResolvedProject | undefined> => {
      if (task.repoPath) return this.resolver.resolve(task.repoPath);
      const attempts = dispatchesByTask.get(task.id) ?? [];
      for (const dispatch of attempts) {
        const cwd = dispatch.cwd ?? dispatch.worktreePath;
        if (cwd) return this.resolver.resolve(cwd);
        if (dispatch.nativeSessionId) {
          const found = await resolveSession(sessionByKey.get(keyOf({ vendor: dispatch.vendor, id: dispatch.nativeSessionId })));
          if (found) return found;
        }
      }
      return resolveSession(sessions.find(session => session.anchors.some(anchor => anchor.taskId === task.id)));
    };
    const fallback = () => this.resolver.resolve(this.home);
    const recentTasks = new Set([...dispatchesByTask.keys(), ...chorus.board.filter(item => item.at >= since).map(item => item.taskId),
      ...chorus.approvals.filter(item => item.at >= since || (item.decidedAt ?? 0) >= since || item.status === 'pending').map(item => item.taskId)]);
    for (const task of chorus.tasks) {
      if (task.updatedAt < since && !recentTasks.has(task.id) && focus.taskId !== task.id) {
        // An older task can locate a repository with recent Git-only work on first install.
        if (review && task.updatedAt >= since - 30 * DAY && task.repoPath && existsSync(task.repoPath)) {
          const previous = await this.resolver.resolve(task.repoPath);
          if (previous.isGitRepo) obtain(previous);
        }
        continue;
      }
      const project = await resolveTask(task) ?? await fallback();
      projectByTask.set(task.id, project);
      const data = obtain(project);
      data.chorus.tasks.push(task);
      data.lastActivity = Math.max(data.lastActivity, task.updatedAt);
    }
    for (const [key] of byNative) {
      const dispatch = byNative.get(key)!;
      const project = projectByTask.get(dispatch.taskId);
      if (project) projectBySession.set(key, project);
    }
    const sessionProject = async (session: NativeSession) => {
      const lineage = [session];
      const seen = new Set([keyOf(session)]);
      let parentKey = sessionParent.get(keyOf(session));
      while (parentKey && !seen.has(parentKey)) {
        seen.add(parentKey);
        const parent = sessionByKey.get(parentKey);
        if (!parent) break;
        lineage.push(parent);
        parentKey = sessionParent.get(parentKey);
      }
      for (const candidate of lineage.reverse()) {
        const forced = projectBySession.get(keyOf(candidate));
        const project = forced ?? await resolveSession(candidate);
        if (project) return project;
      }
      return fallback();
    };
    const checkouts = new Map<string, string | null>();
    const checkoutProjects = new Map<string, ResolvedProject>();
    for (const session of sessions) {
      if (!active.has(keyOf(session))) continue;
      const project = await sessionProject(session);
      const data = obtain(project);
      const historicFocus = session.id === focus.sessionId || (focus.taskId && byNative.get(keyOf(session))?.taskId === focus.taskId);
      const context = review ? session.turns.findLast(t => t.at < since && t.kind === 'human') : undefined;
      const cwd = session.cwd ?? session.workspacePaths[0] ?? project.projectId;
      const edits: NativeSession['edits'] = [];
      const moved = new Map<ProjectData, NativeSession>();
      // Reconcile receipts before splitting a session so an attempt cannot stay behind.
      for (const edit of uniqueEdits(session.edits, cwd)) {
        if (!historicFocus && edit.at < since) continue;
        const file = path.resolve(cwd, edit.path);
        const checkout = edit.kind === 'code_file' && !edit.unconfirmed && !/^[\\/]{2}/.test(file)
          ? nearestCheckout(file, checkouts) : null;
        let target: ResolvedProject | undefined;
        if (checkout && checkout !== project.repoRoot) {
          target = checkoutProjects.get(checkout);
          if (!target) {
            target = await this.resolver.resolve(checkout);
            checkoutProjects.set(checkout, target);
          }
        }
        if (!target?.isGitRepo || target.projectId === project.projectId) {
          edits.push(edit);
          continue;
        }
        // Carry only authorship and write times, never the source conversation, usage or branch.
        const other = obtain(target);
        let part = moved.get(other);
        if (!part) {
          part = emptySession(session.vendor, session.id, session.sourcePath);
          part.editsOnly = true;
          part.cwd = target.repoRoot ?? target.projectId;
          part.client = session.client;
          part.role = session.role;
          part.parentId = session.parentId;
          moved.set(other, part);
          other.sessions.push(part);
        }
        touch(part, edit.at);
        part.finishedAt = part.lastAt;
        part.edits.push({ ...edit, path: file, branch: undefined });
        other.lastActivity = Math.max(other.lastActivity, edit.at);
      }
      data.sessions.push(historicFocus ? { ...session, edits } : { ...session, turns: session.turns.filter(turn => turn.at >= since || turn === context),
        edits,
        spawns: session.spawns.filter(spawn => Math.max(spawn.at, spawn.finishAt ?? 0, spawn.absorbAt ?? 0) >= since
          || !!spawn.agentId && active.has(keyOf({ vendor: session.vendor, id: spawn.agentId }))),
        messages: session.messages.filter(message => message.at >= since), anchors: session.anchors.filter(anchor => anchor.at >= since) });
      data.lastActivity = Math.max(data.lastActivity, session.lastAt);
    }
    for (const dispatch of dispatches) {
      const project = projectByTask.get(dispatch.taskId);
      if (!project) continue;
      const data = obtain(project);
      data.chorus.dispatches.push(dispatch);
      data.lastActivity = Math.max(data.lastActivity, dispatch.at, dispatch.finishedAt ?? 0, dispatch.absorbedAt ?? 0);
    }
    for (const entry of chorus.board) {
      const project = projectByTask.get(entry.taskId);
      if (project && (entry.at >= since || focus.taskId === entry.taskId || entry.kind === 'contract' && entry.status === 'open')) obtain(project).chorus.board.push(entry);
    }
    for (const approval of chorus.approvals) {
      const project = projectByTask.get(approval.taskId);
      const isPending = approval.status === 'pending' && (approval.expiresAt ?? Infinity) >= since;
      if (project && (Math.max(approval.at, approval.decidedAt ?? 0) >= since || focus.taskId === approval.taskId || isPending)) obtain(project).chorus.approvals.push(approval);
    }
    for (const item of chorus.audit) {
      const project = item.taskId ? projectByTask.get(item.taskId) : undefined;
      if (project && item.at >= since) obtain(project).chorus.audit.push(item);
    }
    return [...projects.values()].sort((a, b) => b.lastActivity - a.lastActivity);
  }

  private async build(data: ProjectData, opts: Query, now: number, withDetails: boolean): Promise<Built> {
    const baseRef = data.chorus.tasks.find(task => task.id === opts.taskId)?.baseRef;
    const [git, memories] = await Promise.all([
      data.project.repoRoot ? this.git.extract(data.project.repoRoot, {
        limit: this.opts.gitLimit, baseRef, committed: data.chorus.dispatches.flatMap(dispatch => dispatch.commit ?? []),
      }) : undefined,
      withDetails ? this.memory.extract({ includePrivate: opts.includePrivateMemory, now }) : undefined,
    ]);
    const text = new Map<string, string>();
    const graph = buildProjectFlow({ ...data, now, days: windowDays(opts.days), git, memories, focusTaskId: opts.taskId, focusSessionId: opts.sessionId },
      withDetails ? text : undefined);
    return { graph, text, dispatches: new Map(data.chorus.dispatches.map(dispatch => [dispatch.id, dispatch])), builtAt: now };
  }

  private actions(graph: ProjectFlowGraph, node: FlowNode): CommandAction[] {
    const actions: CommandAction[] = [];
    if (node.kind === 'human_approval' && node.status === 'pending' && node.approvalId && /^a_[a-z0-9_]+$/i.test(node.approvalId)) {
      actions.push(this.commands.build('Approve', ['approve', node.approvalId], 'Chorus asks for confirmation in the terminal.'));
    }
    const root = graph.project.repoRoot;
    const branch = graph.gitBranches.find(branch => !branch.mergedIntoBase && branch.name === node.branch)
      ?? (node.kind === 'git_commit' ? graph.gitBranches.find(branch => !branch.mergedIntoBase && branch.headSha === node.commitSha) : undefined);
    const base = graph.gitBranches.find(branch => branch.isBase);
    if (root && !/[\x00-\x1f]/.test(root) && branch && base && CHECKED_SHA.test(branch.headSha) && CHECKED_SHA.test(base.headSha)) {
      const git = 'git -C ' + quoteArg(root);
      actions.push(this.commands.raw('View changes', `${git} --no-pager diff --no-ext-diff --no-textconv ${base.headSha}...${branch.headSha} --`));
      if (base.isHead) actions.push(this.commands.raw('Merge commit', `${git} merge -- ${branch.headSha}`, 'Review the diff and confirm the base branch is still checked out.'));
    }
    return actions;
  }
}
