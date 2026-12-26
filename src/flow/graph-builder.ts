import path from 'node:path';
import { VENDORS } from '../core/types.js';
import type { TokenUsage, Vendor } from '../core/types.js';
import { CommitAttribution, normalizeEdit } from './attribution.js';
import type { EditSource } from './attribution.js';
import type { ChorusData, ChorusDispatch } from './extractors/chorus.js';
import { emptyGit } from './extractors/git.js';
import type { GitFlow } from './extractors/git.js';
import type { FlowMemory } from './extractors/memory.js';
import type { AgentSpawn, ChorusAnchor, NativeSession } from './extractors/types.js';
import type { ResolvedProject } from './project-resolver.js';
import { pathKey } from './project-resolver.js';
import { ACTIVE_WINDOW_MS, FLOW_SCHEMA_VERSION } from './types.js';
import type { FlowActor, FlowArtifactSummary, FlowEdge, FlowLane, FlowNode, FlowNodeStatus, FlowStats, ProjectFlowGraph } from './types.js';
import { buildWaves } from './waves.js';
import type { WaveCandidate, WaveContext } from './waves.js';

export interface GraphInput {
  project: ResolvedProject;
  sessions: NativeSession[];
  chorus?: ChorusData;
  memories?: FlowMemory[];
  git?: GitFlow;
  now?: number;
  days?: number;
  focusTaskId?: string;
  focusSessionId?: string;
}

const DAY = 86_400_000;
const HUMAN = 'lane:human';
const ARTIFACTS = 'lane:artifacts';
const GIT = 'lane:git';
const ACTIVE = new Set<FlowNodeStatus>(['pending', 'waiting', 'running']);
const VENDOR = new Set<string>(VENDORS);
const keyOf = (session: Pick<NativeSession, 'vendor' | 'id'>) => session.vendor + ':' + session.id;
const dispatchId = (id: number) => 'dispatch:' + id;
const distinct = <T>(values: T[]) => [...new Set(values)];
const short = (value: string) => value.replace(/\s+/g, ' ').trim().slice(0, 280);
const summary = (value?: string) => value?.trim() ? short(value) : null;
const vendorOf = (value?: string): Vendor | undefined => {
  const prefix = value?.split(/[#:/]/)[0];
  return prefix && VENDOR.has(prefix) ? prefix as Vendor : undefined;
};

function tokenFields(usage: TokenUsage | null, knownTotal?: number) {
  return usage ? { tokens: knownTotal ?? usage.inputTokens + usage.outputTokens, inputTokens: usage.inputTokens,
    cachedInputTokens: usage.cachedInputTokens, outputTokens: usage.outputTokens, costUsd: usage.costUsd }
    : { tokens: knownTotal ?? 0 };
}

function flowStatus(dispatch: ChorusDispatch): FlowNodeStatus {
  if (dispatch.audit.some(entry => entry.event === 'stale_dispatch')) return 'fenced';
  switch (dispatch.status) {
    case 'succeeded': return 'ok';
    case 'unknown': return 'waiting';
    default: return dispatch.status;
  }
}

function lane(id: string, kind: FlowLane['kind'], label: string, actor: FlowActor, startedAt: number, endedAt: number): FlowLane {
  return { id, kind, label, actor, sublabel: null, startedAt, endedAt, order: 0, active: false, tokens: 0, subagentCount: 0 };
}

function closest<T>(items: T[], at: number, getAt: (item: T) => number): T | undefined {
  return items.reduce<T | undefined>((best, item) => getAt(item) <= at && (!best || getAt(item) > getAt(best)) ? item : best, undefined);
}

function pointerMatches(pointer: string, session: NativeSession): boolean {
  if (session.editsOnly) return false;
  return pointer === session.id || pointer === session.sourcePath
    || pointer.split(/[/:\\#?]/).some(part => part === session.id || part === session.id + '.jsonl');
}

export function buildProjectFlow(input: GraphInput, detailText?: Map<string, string>): ProjectFlowGraph {
  const { project, now = Date.now(), days = 30, sessions, memories = [], git = emptyGit() } = input;
  const chorus = input.chorus ?? { tasks: [], dispatches: [], board: [], approvals: [], audit: [], warnings: [] };
  const since = now - days * DAY;
  const lanes = new Map<string, FlowLane>();
  const nodes = new Map<string, FlowNode>();
  const edges: FlowEdge[] = [];
  const edgeKeys = new Set<string>();
  const roots = new Map<string, FlowNode>();
  const parentsBySession = new Map<string, string>();
  const messages = new Map<string, Set<string>>();
  const parentTurns: WaveContext['parentTurns'] = new Map();
  const outputs: WaveContext['outputs'] = new Map();
  const waveCandidates: WaveCandidate[] = [];
  const writes: EditSource[] = [];
  const artifactByKey = new Map<string, FlowArtifactSummary>();
  const sessionIndex = new Map(sessions.map(session => [keyOf(session), session]));
  const taskIndex = new Map(chorus.tasks.map(task => [task.id, task]));
  const dispatchesByNative = new Map<string, ChorusDispatch[]>();
  const attribution = new CommitAttribution(git);
  const warnings = [...chorus.warnings, ...git.warnings];
  const addNode = (node: FlowNode, text?: string) => {
    nodes.set(node.id, node);
    if (text) detailText?.set(node.id, text);
  };
  const edge: WaveContext['edge'] = (kind, from, to, at, evidence, extra) => {
    if (from === to || !nodes.has(from) || !nodes.has(to)) return;
    const key = JSON.stringify([kind, from, to, at]);
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);
    edges.push({ id: 'edge:' + edges.length, kind, from, to, at, evidence, confidence: 'exact', ...extra });
  };
  const output = (id: string) => {
    let record = outputs.get(id);
    if (!record) outputs.set(id, record = { artifacts: [], memories: [] });
    return record;
  };
  for (const dispatch of chorus.dispatches) {
    if (!dispatch.nativeSessionId) continue;
    const key = keyOf({ vendor: dispatch.vendor, id: dispatch.nativeSessionId });
    const list = dispatchesByNative.get(key) ?? [];
    list.push(dispatch);
    dispatchesByNative.set(key, list);
  }
  for (const list of dispatchesByNative.values()) list.sort((a, b) => (a.startedAt ?? a.at) - (b.startedAt ?? b.at));
  const forNative = (session: NativeSession) => dispatchesByNative.get(keyOf(session)) ?? [];
  const dispatchAt = (session: NativeSession, at: number) => {
    const choices = forNative(session);
    const matched = closest(choices, at + 1000, dispatch => dispatch.startedAt ?? dispatch.at);
    return matched && (matched.finishedAt === undefined || at <= matched.finishedAt + 1000)
      ? nodes.get(dispatchId(matched.id)) : undefined;
  };

  // Native sessions connected to a Chorus dispatch use the native lane for all
  // dispatches that resumed the same conversation.
  for (const session of sessions) {
    const key = keyOf(session);
    if (session.parentId) parentsBySession.set(key, session.vendor + ':' + session.parentId);
    for (const spawn of session.spawns) if (spawn.agentId) parentsBySession.set(session.vendor + ':' + spawn.agentId, key);
  }
  const quiet = (session: NativeSession) => now - session.lastAt > ACTIVE_WINDOW_MS;
  // 窗口关了、进程没了，日志就断在半路，不会再写结束记录。太久没动静的不当它还在跑
  const settled = (status: FlowNodeStatus, session: NativeSession) => status === 'running' && quiet(session) ? 'ok' : status;
  // 子代理还在忙，开它的窗口就算在用
  const busy = new Set<string>();
  for (const session of sessions) if (!quiet(session)) {
    for (let key: string | undefined = keyOf(session); key && !busy.has(key); key = parentsBySession.get(key)) busy.add(key);
  }
  for (const session of sessions) {
    const key = keyOf(session);
    const matching = forNative(session);
    const parent = parentsBySession.get(key);
    if (parent && sessionIndex.has(parent) && !matching.length) continue;
    if (parent && !matching.length && !session.editsOnly) warnings.push(`Parent log unavailable for ${session.vendor} session ${session.id}.`);
    const first = matching[0];
    const startedAt = Math.min(...[session.startedAt, ...matching.map(dispatch => dispatch.startedAt ?? dispatch.at)].filter(at => at > 0), Infinity);
    const endedAt = Math.max(session.lastAt, ...matching.map(dispatch => dispatch.finishedAt ?? dispatch.at));
    const id = 'lane:session:' + key;
    const firstHuman = session.turns.find(t => t.kind === 'human')?.text;
    const title = session.client ? session.turns[0]?.text : firstHuman;
    const taskTitle = first ? taskIndex.get(first.taskId)?.title : undefined;
    const laneTitle = first
      ? `d${first.id} · ${short(taskTitle ?? session.vendor).slice(0, 22)}`
      : title ? short(title).slice(0, session.client ? 120 : 24) : (session.role ?? session.vendor);
    const laneSub = [session.client ?? session.vendor, session.model ?? first?.model].filter(Boolean).join(' · ');
    lanes.set(id, { ...lane(id, 'session', laneTitle, session.vendor, Number.isFinite(startedAt) ? startedAt : endedAt, endedAt),
      vendor: session.vendor, sessionId: session.id, taskId: first?.taskId, dispatchId: first?.id, sublabel: laneSub || null,
      cwd: session.cwd, worktreePath: first?.worktreePath, branch: first?.branch ?? session.branch, model: session.model ?? first?.model,
      effort: session.effort ?? first?.effort, ...tokenFields(session.usage ?? first?.usage ?? null),
      active: busy.has(key) || matching.some(dispatch => ACTIVE.has(flowStatus(dispatch))) });
    if (first) continue;
    const node: FlowNode = { id: 'session:' + key, kind: parent ? 'subagent' : 'session_turn', laneId: id, actor: session.vendor, vendor: session.vendor,
      label: session.client ?? session.model ?? session.vendor, subtitle: session.client ? '会话摘要 · 主动上报' : session.role ?? session.branch, at: session.startedAt,
      endAt: session.finishedAt ?? (session.status === 'running' && quiet(session) ? session.lastAt : undefined), status: settled(session.status ?? 'ok', session), summary: summary(session.finalText), sessionId: session.id, depth: session.depth ?? (parent ? 1 : 0),
      model: session.model, effort: session.effort, role: session.role, branch: session.branch, ...tokenFields(session.usage) };
    roots.set(key, node);
    addNode(node, session.finalText);
  }
  for (const task of chorus.tasks) {
    const coordinator = vendorOf(task.coordinator);
    addNode({ id: 'task:' + task.id, laneId: coordinator ? ARTIFACTS : HUMAN, kind: coordinator ? 'board_entry' : 'human_contract',
      actor: coordinator ?? 'human', vendor: coordinator, label: short(task.title), summary: summary(task.goal), status: 'ok', taskId: task.id, at: task.at }, task.goal);
  }
  for (const dispatch of chorus.dispatches) {
    const id = dispatchId(dispatch.id);
    const key = keyOf({ vendor: dispatch.vendor, id: dispatch.nativeSessionId ?? '' });
    const native = sessionIndex.get(key);
    const laneId = native ? 'lane:session:' + key : 'lane:' + id;
    const at = dispatch.startedAt ?? dispatch.at;
    const status = flowStatus(dispatch);
    if (!lanes.has(laneId)) lanes.set(laneId, {
      ...lane(laneId, 'session', `d${dispatch.id} · ${short(taskIndex.get(dispatch.taskId)?.title ?? dispatch.vendor).slice(0, 22)}`, dispatch.vendor, at, dispatch.finishedAt ?? at), vendor: dispatch.vendor, taskId: dispatch.taskId,
      dispatchId: dispatch.id, sessionId: dispatch.nativeSessionId, sublabel: [dispatch.vendor, dispatch.model, dispatch.mode].filter(Boolean).join(' · '),
      model: dispatch.model, effort: dispatch.effort, active: ACTIVE.has(status), worktreePath: dispatch.worktreePath,
      branch: dispatch.branch, cwd: dispatch.cwd, ...tokenFields(dispatch.usage),
    });
    const branch = git.branches.find(item => item.name === dispatch.branch);
    const stale = dispatch.audit.filter(entry => entry.event === 'stale_dispatch').length;
    const result = dispatch.summary ?? dispatch.error;
    const node: FlowNode = { id, laneId, kind: 'chorus_dispatch', actor: dispatch.vendor, vendor: dispatch.vendor, label: `d${dispatch.id} · ${dispatch.vendor}`,
      subtitle: taskIndex.get(dispatch.taskId)?.title, summary: summary(result), status, at, endAt: dispatch.finishedAt, absorbAt: dispatch.absorbedAt,
      durationMs: dispatch.finishedAt === undefined ? null : Math.max(0, dispatch.finishedAt - at), returnChars: result?.length ?? 0,
      ...tokenFields(dispatch.usage ?? (native && forNative(native).length === 1 ? native.usage : null)),
      model: dispatch.model ?? native?.model, effort: dispatch.effort ?? native?.effort, sessionId: dispatch.nativeSessionId,
      parentNodeId: 'task:' + dispatch.taskId, taskId: dispatch.taskId, dispatchId: dispatch.id, dispatchMode: dispatch.mode, dispatchStatus: dispatch.status,
      requestShape: 'dispatch', branch: dispatch.branch, commitSha: dispatch.commit, shortSha: dispatch.commit?.slice(0, 8),
      mergedIntoBase: dispatch.commit ? attribution.merged(dispatch.commit.toLowerCase()) : branch?.mergedIntoBase,
      gatesPassed: dispatch.gates.length ? dispatch.gates.every(gate => gate.passed) : null, gateSummary: dispatch.gates.length ? `${dispatch.gates.filter(gate => gate.passed).length}/${dispatch.gates.length} passed` : null,
      filesChanged: dispatch.filesChanged, staleRejections: stale, resumed: dispatch.resumed, handoffMode: dispatch.handoff?.mode,
    };
    if (node.status === 'ok' && dispatch.mode === 'write' && branch && !branch.mergedIntoBase) node.status = 'unmerged';
    if (native && !roots.has(key)) roots.set(key, node);
    addNode(node, result);
  }

  // Link native child logs by vendor and provider thread ID. Tool-only children
  // still get a node when the CLI did not retain a transcript.
  const children = new Map<string, { session?: NativeSession; owner: NativeSession; spawn: AgentSpawn }[]>();
  for (const session of sessions) {
    const key = keyOf(session);
    children.set(key, session.spawns.map(spawn => ({ owner: session, spawn, session: spawn.agentId ? sessionIndex.get(session.vendor + ':' + spawn.agentId) : undefined })));
  }
  for (const session of sessions) {
    const key = keyOf(session);
    const parent = parentsBySession.get(key);
    if (!parent || roots.has(key)) continue;
    const list = children.get(parent);
    const owner = sessionIndex.get(parent);
    if (owner && list && !list.some(item => item.session === session)) list.push({ session, owner,
      spawn: { id: session.id, agentId: session.id, at: session.startedAt, depth: session.depth, role: session.role } });
  }
  const aliases = new Map<string, Set<string>>();
  const alias = (vendor: Vendor, value: string | undefined, id: string) => {
    if (!value) return;
    const key = vendor + ':' + value;
    const resolved = aliases.get(key) ?? new Set();
    resolved.add(id);
    aliases.set(key, resolved);
  };
  const processed = new Set<string>();
  const pending = [...roots.keys()];
  for (let index = 0; index < pending.length; index++) {
    const key = pending[index];
    if (processed.has(key)) continue;
    processed.add(key);
    for (const { owner, session, spawn } of children.get(key) ?? []) {
      const parent = dispatchAt(owner, spawn.at) ?? roots.get(key)!;
      const childKey = session ? keyOf(session) : spawn.agentId ? owner.vendor + ':' + spawn.agentId : undefined;
      if (childKey && roots.get(childKey)?.id === parent.id) continue;
      const result = spawn.result ?? session?.finalText;
      const endAt = spawn.finishAt ?? session?.finishedAt;
      const depth = Math.max((parent.depth ?? 0) + 1, spawn.depth ?? session?.depth ?? 1);
      const id = childKey ? 'subagent:' + childKey : 'subagent:' + key + ':' + spawn.id;
      if (nodes.has(id)) continue;
      const node: FlowNode = { id, kind: 'subagent', laneId: parent.laneId, parentNodeId: parent.id, vendor: owner.vendor, actor: owner.vendor,
        at: spawn.at || session?.startedAt || parent.at, endAt, absorbAt: spawn.absorbAt, depth,
        durationMs: spawn.durationMs ?? (endAt === undefined ? null : Math.max(0, endAt - (spawn.at || session?.startedAt || parent.at))),
        status: settled(spawn.status ?? session?.status ?? (endAt === undefined ? 'running' : 'ok'), session ?? owner),
        label: short(spawn.description ?? spawn.role ?? session?.role ?? 'Subagent'),
        role: spawn.role ?? session?.role, model: spawn.model ?? session?.model, agentType: spawn.agentType, requestShape: spawn.requestShape,
        summary: summary(result), returnChars: spawn.returnChars ?? session?.finalChars ?? result?.length,
        sessionId: session?.id ?? spawn.agentId, branch: session?.branch ?? owner.branch, taskId: parent.taskId, dispatchId: parent.dispatchId,
        ...tokenFields(session?.usage ?? null, spawn.tokens),
      };
      addNode(node, result);
      alias(owner.vendor, spawn.id, id);
      alias(owner.vendor, spawn.agentId, id);
      alias(owner.vendor, session?.agentPath, id);
      if (childKey && !roots.has(childKey)) {
        roots.set(childKey, node);
        pending.push(childKey);
      }
      const evidence = spawn.agentId || session?.parentId ? 'Provider child ID or parent thread ID' : 'Provider spawn tool call';
      edge('spawn', parent.id, id, node.at, evidence);
      waveCandidates.push({ node, parent, vendor: owner.vendor, turnId: spawn.turnId, groupTag: spawn.groupTag });
    }
  }
  const ownerOf = (session: NativeSession, at: number) => dispatchAt(session, at) ?? roots.get(keyOf(session));
  for (const session of sessions) {
    const root = roots.get(keyOf(session));
    if (!root) continue;
    const fork = session.forkedFromId ? roots.get(session.vendor + ':' + session.forkedFromId) : undefined;
    if (fork) edge('spawn', fork.id, root.id, root.at, 'Codex forked_from_id');
    for (const turn of session.turns) {
      const owner = ownerOf(session, turn.at) ?? root;
      const id = `turn:${keyOf(session)}:${turn.id}`;
      if (nodes.has(id)) continue;
      const node: FlowNode = { id, kind: turn.kind === 'human' ? 'human_turn' : 'session_turn',
        laneId: turn.kind === 'human' ? HUMAN : owner.laneId, actor: turn.kind === 'human' ? 'human' : session.vendor, vendor: session.vendor,
        label: short(turn.text).slice(0, 100), summary: summary(turn.text), status: 'ok', at: turn.at, parentNodeId: owner.id,
        sessionId: session.id, taskId: owner.taskId, dispatchId: owner.dispatchId };
      addNode(node, turn.text);
      if (turn.kind === 'human') edge('human_trigger', id, owner.id, turn.at, 'Explicit provider user message');
      else {
        const turns = parentTurns.get(owner.id) ?? [];
        turns.push({ node, text: turn.text, chars: turn.text === session.finalText ? session.finalChars : undefined });
        parentTurns.set(owner.id, turns);
      }
    }
    const groups = new Map<string, EditSource>();
    for (const edit of session.edits) {
      if (edit.unconfirmed) continue;
      const node = ownerOf(session, edit.at) ?? root;
      const dispatch = node.kind === 'chorus_dispatch' ? chorus.dispatches.find(item => item.id === node.dispatchId) : undefined;
      const source = groups.get(node.id) ?? { node, edits: [], cwd: session.cwd ?? session.workspacePaths[0] ?? dispatch?.cwd,
        branch: dispatch?.branch ?? session.branch, worktree: dispatch?.worktreePath, sha: dispatch?.commit };
      source.edits.push(edit);
      groups.set(node.id, source);
    }
    writes.push(...groups.values());
  }
  for (const turns of parentTurns.values()) turns.sort((a, b) => a.node.at - b.node.at);

  const followingTurn = (parent: FlowNode, at: number) => parentTurns.get(parent.id)?.find(turn => turn.node.at >= at)?.node ?? parent;
  for (const { parent, node } of waveCandidates) {
    if (node.endAt === undefined || node.endAt === null) continue;
    const absorbed = node.absorbAt ?? node.endAt;
    const target = followingTurn(parent, absorbed);
    edge('return', node.id, target.id, node.endAt, 'Provider child completion', { weightChars: node.returnChars, weightTokens: node.tokens });
    if (node.absorbAt != null) edge('wait_absorb', node.id, target.id, node.endAt, 'Provider result delivery', { endAt: node.absorbAt, weightChars: node.returnChars });
  }
  const anchoredDispatches = new Map<number, { session: NativeSession; anchor: ChorusAnchor; node: FlowNode }>();
  const anchorByTask = new Map<string, { session: NativeSession; anchor: ChorusAnchor; node: FlowNode }[]>();
  for (const session of sessions) for (const anchor of session.anchors) {
    const node = ownerOf(session, anchor.at);
    if (!node || !/(?:^|_)dispatch(?:_|$)|(?:^|_)run(?:_|$)/i.test(anchor.tool)) continue;
    const ref = { session, anchor, node };
    if (anchor.dispatchId && !anchoredDispatches.has(anchor.dispatchId)) anchoredDispatches.set(anchor.dispatchId, ref);
    if (anchor.taskId) {
      const list = anchorByTask.get(anchor.taskId) ?? [];
      list.push(ref);
      anchorByTask.set(anchor.taskId, list);
    }
  }
  for (const dispatch of chorus.dispatches) {
    const node = nodes.get(dispatchId(dispatch.id))!;
    const task = taskIndex.get(dispatch.taskId);
    const call = anchoredDispatches.get(dispatch.id);
    const taskCalls = (anchorByTask.get(dispatch.taskId) ?? []).filter(ref => ref.anchor.dispatchId === undefined && ref.node.id !== node.id);
    const inferred = closest(taskCalls, node.at + 1000, ref => ref.anchor.at);
    const match = call?.node.id !== node.id ? call ?? inferred : inferred;
    const parent = match?.node ?? nodes.get('task:' + dispatch.taskId);
    if (parent) {
      node.parentNodeId = parent.id;
      edge('chorus_dispatch', parent.id, node.id, node.at, call === match ? 'Chorus MCP dispatch_id' : match ? 'Chorus MCP task_id and dispatch time' : 'Chorus dispatch task_id',
        { confidence: match && call !== match ? 'strong' : 'exact' });
      if (node.absorbAt != null && node.endAt != null && node.status !== 'fenced' && node.status !== 'abandoned') {
        const target = followingTurn(parent, node.absorbAt);
        edge('chorus_return', node.id, target.id, node.endAt, 'Chorus notification delivered_at',
          { endAt: node.absorbAt, weightChars: node.returnChars, weightTokens: node.tokens });
        edge('wait_absorb', node.id, target.id, node.endAt, 'Chorus notification delivered_at', { endAt: node.absorbAt });
      }
      waveCandidates.push({ node, parent, vendor: dispatch.vendor, turnId: match?.anchor.turnId });
    }
    for (const stale of dispatch.audit.filter(entry => entry.event === 'stale_dispatch')) {
      const active = stale.detail.activeDispatchId ?? stale.detail.active_dispatch_id;
      const target = typeof active === 'number' && active !== dispatch.id && nodes.has(dispatchId(active)) ? dispatchId(active) : 'task:' + dispatch.taskId;
      edge('stale_fenced', node.id, target, stale.at, 'Chorus audit stale_dispatch');
    }
    const commit = git.commits.find(commit => commit.sha === dispatch.commit?.toLowerCase());
    const edits = dispatch.edits.length ? dispatch.edits : (commit?.edits.map(edit => ({ ...edit, kind: 'code_file' as const, at: node.endAt ?? node.at })) ?? []);
    if (edits.length || commit) {
      const source: EditSource = { node, edits, cwd: dispatch.worktreePath ?? dispatch.cwd ?? task?.repoPath, branch: dispatch.branch,
        worktree: dispatch.worktreePath, sha: dispatch.commit };
      const prior = writes.find(item => item.node === node);
      if (prior) {
        const patchPaths = new Set(edits.map(edit => normalizeEdit(edit, source, project, git).key));
        prior.edits = prior.edits.filter(edit => !patchPaths.has(normalizeEdit(edit, prior, project, git).key));
      }
      writes.push(source);
    }
  }

  const resolveAgent = (session: NativeSession, id: string, at: number) => {
    const native = sessionIndex.get(session.vendor + ':' + id);
    if (native) return ownerOf(native, at)?.id;
    const matches = aliases.get(session.vendor + ':' + id);
    return matches?.size === 1 ? matches.values().next().value : undefined;
  };
  for (const session of sessions) for (const message of session.messages) {
    const from = resolveAgent(session, message.from, message.at);
    const to = resolveAgent(session, message.to, message.at);
    if (!from || !to) continue;
    edge('agent_message', from, to, message.at, message.evidence, { label: summary(message.text), weightChars: message.text.length });
    const peers = messages.get(from) ?? new Set<string>();
    peers.add(to);
    messages.set(from, peers);
  }

  for (const entry of chorus.board) {
    const vendor = vendorOf(entry.author);
    const id = 'board:' + entry.id;
    const source = entry.dispatchId === undefined ? 'task:' + entry.taskId : dispatchId(entry.dispatchId);
    const human = entry.kind === 'contract' && !vendor && entry.author !== 'chorus';
    addNode({ id, kind: human ? 'human_contract' : 'board_entry', actor: human ? 'human' : vendor ?? 'chorus', vendor,
      laneId: human ? HUMAN : ARTIFACTS, label: `${entry.id} · ${entry.kind}`, summary: summary(entry.body), at: entry.at,
      status: entry.kind === 'question' && entry.status === 'open' ? 'pending' : 'ok', taskId: entry.taskId, dispatchId: entry.dispatchId,
      parentNodeId: nodes.has(source) ? source : null, boardEntryId: entry.id, boardKind: entry.kind, boardStatus: entry.status }, entry.body);
    edge('board_post', source, id, entry.at, entry.dispatchId === undefined ? 'Chorus board task_id' : 'Chorus board dispatch_id');
  }
  for (const dispatch of chorus.dispatches) {
    if (!dispatch.handoff?.includedEntries) continue;
    const at = dispatch.startedAt ?? dispatch.at;
    const eligible = chorus.board.filter(entry => entry.taskId === dispatch.taskId && entry.dispatchId !== dispatch.id && entry.at <= at);
    if (dispatch.handoff.mode === 'fresh' && eligible.length === dispatch.handoff.includedEntries && !dispatch.handoff.droppedEntries) {
      for (const item of eligible) edge('board_handoff', 'board:' + item.id, dispatchId(dispatch.id), at, 'Chorus fresh handoff count and prior board entries', { confidence: 'strong' });
    }
  }
  for (const approval of chorus.approvals) {
    const id = 'approval:' + approval.id;
    const target = approval.dispatchId === undefined ? 'task:' + approval.taskId : dispatchId(approval.dispatchId);
    const isPending = approval.status === 'pending' && (approval.expiresAt ?? Infinity) >= now;
    addNode({ id, kind: 'human_approval', actor: 'human', laneId: HUMAN, label: short(approval.action), subtitle: short(approval.scope),
      at: approval.at, endAt: approval.decidedAt, approvalId: approval.id, decidedVia: approval.decidedVia, taskId: approval.taskId,
      dispatchId: approval.dispatchId, parentNodeId: nodes.has(target) ? target : null,
      status: isPending ? 'pending' : approval.status === 'approved' ? 'ok' : 'failed' }, approval.action + '\n' + approval.scope);
    edge('human_trigger', approval.decidedAt ? id : target, approval.decidedAt ? target : id, approval.decidedAt ?? approval.at, 'Chorus approval record');
  }

  const memoryIndex = new Map(memories.map(item => [item.id, item]));
  const showMemory = (memory: FlowMemory) => {
    const id = 'memory:' + memory.id;
    if (nodes.has(id)) return id;
    const vendor = vendorOf(memory.source_agent);
    addNode({ id, kind: 'memory_item', actor: vendor ?? 'chorus', vendor, laneId: ARTIFACTS, label: short(memory.summary || memory.id),
      summary: summary(memory.content), status: 'ok', at: memory.at, memoryId: memory.id, memoryZone: memory.zone, trustScore: memory.trustScore,
      artifactKind: 'memory', artifactStatus: 'artifact_only' }, memory.content);
    return id;
  };
  for (const memory of memories) {
    const sourceVendor = vendorOf(memory.source_agent);
    const links = sessions.filter(session => (memory.session_pointer && pointerMatches(memory.session_pointer, session))
      || memory.confirmed_sessions.some(pointer => pointerMatches(pointer, session)));
    const sameProject = memory.project && [project.projectId, project.repoRoot, project.name].some(value =>
      process.platform === 'win32' ? memory.project.toLowerCase() === value?.toLowerCase() : memory.project === value);
    if (!links.length && !sameProject) continue;
    const id = showMemory(memory);
    for (const session of links) {
      const owner = ownerOf(session, memory.at);
      if (!owner) continue;
      if (memory.session_pointer && pointerMatches(memory.session_pointer, session) && (!sourceVendor || sourceVendor === session.vendor)) {
        edge('memory_write', owner.id, id, memory.at, 'Memory session_pointer');
        output(owner.id).memories.push(id);
      } else if (memory.confirmed_sessions.some(pointer => pointerMatches(pointer, session))) {
        edge('memory_read', id, owner.id, Math.max(memory.at, session.startedAt), 'Memory confirmed_sessions', { confidence: 'strong' });
      }
    }
    if (!links.length && sameProject && memory.at > 0) {
      const writer = sessions
        .filter(s => !s.editsOnly && !s.client && !s.parentId && s.startedAt <= memory.at && s.lastAt + 60_000 >= memory.at && (!sourceVendor || sourceVendor === s.vendor))
        .sort((a, b) => Math.abs(memory.at - a.lastAt) - Math.abs(memory.at - b.lastAt))[0];
      const owner = writer ? ownerOf(writer, memory.at) : undefined;
      if (owner) {
        edge('memory_write', owner.id, id, memory.at, 'Same-project memory created during active session', { confidence: 'strong' });
        output(owner.id).memories.push(id);
      }
    }
  }
  for (const dispatch of chorus.dispatches) for (const id of dispatch.softMemoryIds) {
    const memory = memoryIndex.get(id);
    if (memory) edge('memory_read', showMemory(memory), dispatchId(dispatch.id), dispatch.startedAt ?? dispatch.at, 'Chorus run_finished.handoff.softMemoryIds');
  }
  for (const session of sessions) for (const anchor of session.anchors) {
    const owner = ownerOf(session, anchor.at);
    if (!owner) continue;
    for (const id of anchor.memoryIds) {
      const memory = memoryIndex.get(id);
      if (!memory || !/memory/.test(anchor.tool)) continue;
      const memoryId = showMemory(memory);
      const write = /(?:write|add|create|remember)$/.test(anchor.tool);
      edge(write ? 'memory_write' : 'memory_read', write ? owner.id : memoryId, write ? memoryId : owner.id, anchor.at, 'Chorus MCP memory_id');
      if (write) output(owner.id).memories.push(memoryId);
    }
  }

  const referenced = new Set(chorus.dispatches.flatMap(dispatch => dispatch.commit?.toLowerCase() ?? []));
  const batches = writes.flatMap(source => {
    const normalized = source.edits.map(edit => normalizeEdit(edit, source, project, git));
    return attribution.batches(source,normalized).map(batch => ({ source,...batch }));
  });
  for (const {match} of batches) if (match) referenced.add(match.commit.sha);
  const gitCommits = git.commits.filter(commit => commit.at >= since || referenced.has(commit.sha));
  const gitNodes = new Map<string, FlowNode>();
  for (const commit of gitCommits) {
    const branches = git.branches.filter(branch => branch.headSha === commit.sha).map(branch => branch.name);
    const merged = attribution.merged(commit.sha);
    const node: FlowNode = { id: 'commit:' + commit.sha, kind: 'git_commit', actor: 'git', laneId: GIT, status: merged ? 'ok' : 'unmerged',
      label: short(commit.subject), subtitle: commit.sha.slice(0, 8), summary: summary(commit.subject), at: commit.at, commitSha: commit.sha,
      shortSha: commit.sha.slice(0, 8), parentShas: commit.parents, isMerge: commit.parents.length > 1, isHead: git.headSha === commit.sha,
      isBase: git.baseSha === commit.sha, branches, mergedIntoBase: merged, isChorusCommit: /^chorus t_\S+ d\d+:/.test(commit.subject) || chorus.dispatches.some(dispatch => dispatch.commit?.toLowerCase() === commit.sha),
      filesTouched: commit.edits.map(edit => edit.path), filesChanged: commit.edits.length,
      insertions: commit.edits.reduce((total, edit) => total + edit.insertions, 0), deletions: commit.edits.reduce((total, edit) => total + edit.deletions, 0) };
    gitNodes.set(commit.sha, node);
    addNode(node, commit.subject + (commit.author ? '\n' + commit.author : ''));
  }
  for (const commit of gitCommits) for (const [index, sha] of commit.parents.entries()) {
    edge(index ? 'git_merge' : 'git_parent', 'commit:' + sha, 'commit:' + commit.sha, commit.at, 'Git commit parent SHA');
  }

  const sourcesByArtifact = new Map<string, Map<string, number>>();
  for (const {source,edits:normalized,match} of batches) {
    const touched = new Set(source.node.filesTouched);
    for (const edit of normalized) {
      const id = 'file:' + edit.key;
      const commit = match && attribution.includes(match, edit) ? gitNodes.get(match.commit.sha) : undefined;
      const status = commit ? (commit.mergedIntoBase ? 'merged' : 'in_worktree') : attribution.currentStatus(source, edit);
      const artifact = artifactByKey.get(edit.key) ?? {
        nodeId: id, relPath: edit.relPath, absPath: edit.absPath, kind: edit.kind, status, vendors: [], sessionIds: [], editCount: 0,
        insertions: 0, deletions: 0, firstAt: edit.at, lastAt: edit.at, commitShas: [], branches: [],
      };
      if (edit.at >= artifact.lastAt) {
        artifact.status = status;
        artifact.absPath = edit.absPath;
      }
      artifact.firstAt = Math.min(artifact.firstAt, edit.at);
      artifact.lastAt = Math.max(artifact.lastAt, edit.at);
      artifact.editCount++;
      artifact.insertions += edit.insertions;
      artifact.deletions += edit.deletions;
      if (source.node.vendor) artifact.vendors = distinct([...artifact.vendors, source.node.vendor]);
      if (source.node.sessionId) artifact.sessionIds = distinct([...artifact.sessionIds, source.node.sessionId]);
      const branch = edit.branch ?? source.branch;
      if (branch) artifact.branches = distinct([...artifact.branches, branch]);
      if (commit?.commitSha) artifact.commitShas = distinct([...artifact.commitShas, commit.commitSha]);
      artifactByKey.set(edit.key, artifact);
      addNode({ id, kind: 'artifact', actor: 'chorus', laneId: ARTIFACTS, at: artifact.firstAt, endAt: artifact.lastAt,
        label: path.basename(edit.relPath), subtitle: edit.relPath, status: artifact.status === 'in_worktree' ? 'unmerged' : artifact.status === 'uncommitted' ? 'uncommitted' : 'ok',
        filePath: artifact.absPath, relPath: edit.relPath, artifactKind: edit.kind, artifactStatus: artifact.status,
        branches: artifact.branches, insertions: artifact.insertions, deletions: artifact.deletions, mergedIntoBase: artifact.status === 'merged' });
      const writers = sourcesByArtifact.get(id) ?? new Map<string, number>();
      writers.set(source.node.id, Math.min(writers.get(source.node.id) ?? Infinity, edit.at));
      sourcesByArtifact.set(id, writers);
      touched.add(edit.relPath);
      output(source.node.id).artifacts.push(id);
      const client = sessionIndex.get(source.node.vendor + ':' + source.node.sessionId)?.client;
      edge('file_write', source.node.id, id, edit.at, client ? client + ' · 主动上报' :
        source.sha ? 'Chorus dispatch diff or linked native file edit' : 'Provider file edit',
        { confidence: client ? 'strong' : 'exact', weightLines: edit.insertions + edit.deletions });
      if (commit && match) edge('file_to_commit', id, commit.id, commit.at, match.exact ? 'Chorus write_checked SHA'
        : `${match.matched}/${match.total} session files matched · ${Math.round(match.delay / 1000)}s to commit · compatible branch`,
      { confidence: match.exact ? 'exact' : 'strong', weightLines: edit.insertions + edit.deletions });
    }
    source.node.filesTouched = [...touched];
    source.node.filesChanged = Math.max(source.node.filesChanged ?? 0, touched.size);
    if (match?.exact && !normalized.length) edge('file_to_commit', source.node.id, 'commit:' + match.commit.sha, match.commit.at, 'Chorus write_checked SHA');
  }
  for (const [id, sources] of sourcesByArtifact) {
    const writers = [...sources].sort((a, b) => a[1] - b[1]);
    for (let i = 0; i < writers.length; i++) for (let j = i + 1; j < writers.length; j++) {
      const [from] = writers[i];
      const [to, at] = writers[j];
      const previous = nodes.get(from)!;
      const next = nodes.get(to)!;
      if (previous.sessionId && previous.sessionId === next.sessionId && previous.vendor === next.vendor) continue;
      edge('file_shared', from, to, at, 'Shared project path', { optional: true, confidence: 'inferred', label: nodes.get(id)?.relPath });
    }
  }

  const waves = buildWaves({ candidates: waveCandidates, parentTurns, outputs, messages, addNode, edge });
  const artifacts = [...artifactByKey.values()].sort((a, b) => a.firstAt - b.firstAt);
  for (const node of nodes.values()) if (node.kind === 'memory_item') {
    artifacts.push({ nodeId: node.id, relPath: node.memoryId!, absPath: null, kind: 'memory', status: 'artifact_only',
      vendors: node.vendor ? [node.vendor] : [], sessionIds: [], editCount: 0, insertions: 0, deletions: 0, firstAt: node.at, lastAt: node.at, branches: [], commitShas: [] });
  }

  const events = [...nodes.values()].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
  let minAt = Infinity;
  let maxAt = 0;
  for (const node of events) {
    if (node.at > 0) minAt = Math.min(minAt, node.at);
    maxAt = Math.max(maxAt, node.at, node.endAt ?? 0, node.absorbAt ?? 0);
    const sessionLane = lanes.get(node.laneId);
    if (sessionLane && node.kind === 'subagent') sessionLane.subagentCount++;
  }
  maxAt ||= now;
  if (!Number.isFinite(minAt)) minAt = maxAt;
  const ordered = [...lanes.values()].sort((a, b) => b.endedAt - a.endedAt || b.startedAt - a.startedAt || a.id.localeCompare(b.id));
  ordered.unshift(lane(HUMAN, 'human', 'Human', 'human', minAt, maxAt));
  ordered.push(lane(ARTIFACTS, 'artifacts', 'Artifacts', 'chorus', minAt, maxAt), lane(GIT, 'git', 'Git', 'git', minAt, maxAt));
  ordered.forEach((item, order) => { item.order = order; });
  const stats = summarize(ordered, events, edges, waves.length, git, artifacts);
  const workingChanges: NonNullable<ProjectFlowGraph['workingChanges']> = { total: 0, groups: [] };
  // Cap the live preview even when a generated directory is not ignored.
  let remaining = 200;
  for (const [dir, paths] of git.dirty) {
    workingChanges.total += paths.size;
    if (!paths.size || !remaining) continue;
    const branch = git.branches.find(b => b.worktreePath && pathKey(b.worktreePath) === dir);
    const files: string[] = [];
    for (const file of paths) {
      files.push(file);
      if (!--remaining) break;
    }
    workingChanges.groups.push({ checkout: branch?.name ?? path.basename(dir), files });
  }
  return { schemaVersion: FLOW_SCHEMA_VERSION, generatedAt: new Date(now).toISOString(), windowDays: days,
    focusSessionId: input.focusSessionId ?? null, focusTaskId: input.focusTaskId ?? null, timeRange: { minAt, maxAt },
    project: { ...project, baseBranch: git.baseBranch, vendors: VENDORS.filter(vendor => Object.values(stats.byVendor[vendor]).some(Boolean)),
      sessionCount: stats.sessions, subagentCount: stats.subagents, taskCount: chorus.tasks.length, dispatchCount: chorus.dispatches.length,
      activeCount: ordered.filter(item => item.active).length, unmergedBranches: stats.unmergedBranches, totalTokens: stats.totalTokens,
      firstAt: minAt, lastAt: maxAt },
    lanes: ordered, nodes: events, edges: edges.sort((a, b) => a.at - b.at), waves, artifacts, workingChanges,
    gitBranches: git.branches, stats, warnings: distinct(warnings) };
}

function summarize(lanes: FlowLane[], nodes: FlowNode[], edges: FlowEdge[], waves: number, git: GitFlow, artifacts: FlowArtifactSummary[]): FlowStats {
  const byVendor: FlowStats['byVendor'] = {
    codex: { sessions: 0, subagents: 0, dispatches: 0, tokens: 0 }, agy: { sessions: 0, subagents: 0, dispatches: 0, tokens: 0 },
    claude: { sessions: 0, subagents: 0, dispatches: 0, tokens: 0 },
  };
  let sessions = 0;
  for (const lane of lanes) {
    if (lane.kind !== 'session' || !lane.vendor) continue;
    sessions++;
    byVendor[lane.vendor].sessions++;
    byVendor[lane.vendor].tokens += lane.tokens;
  }
  const subagents = nodes.filter(node => node.kind === 'subagent');
  const dispatches = nodes.filter(node => node.kind === 'chorus_dispatch');
  for (const node of subagents) if (node.vendor) {
    byVendor[node.vendor].subagents++;
    byVendor[node.vendor].tokens += node.tokens ?? 0;
  }
  for (const node of dispatches) if (node.vendor) byVendor[node.vendor].dispatches++;
  const approvals = nodes.filter(node => node.kind === 'human_approval');
  const commits = nodes.filter(node => node.kind === 'git_commit');
  const byId = new Map(nodes.map(node => [node.id, node]));
  const drawn = new Set(commits.map(node => node.commitSha));
  return { sessions, subagents: subagents.length, maxSubagentDepth: subagents.reduce((depth, node) => Math.max(depth, node.depth ?? 1), 0),
    burstWaves: waves, crossVendorDispatches: dispatches.filter(node => {
      const parent = byId.get(node.parentNodeId ?? '');
      return parent?.vendor && parent.vendor !== node.vendor;
    }).length,
    humanInterventions: nodes.filter(node => node.laneId === HUMAN).length, approvalsTotal: approvals.length,
    approvalsPending: approvals.filter(node => node.status === 'pending').length, boardEntries: nodes.filter(node => node.boardEntryId).length,
    memoryLinks: edges.filter(edge => edge.kind === 'memory_write' || edge.kind === 'memory_read').length,
    filesOutput: artifacts.filter(item => item.kind === 'code_file').length, docArtifacts: artifacts.filter(item => item.kind === 'doc_artifact').length,
    commitsTotal: commits.length, commitsMerged: commits.filter(node => node.mergedIntoBase).length,
    // 远端分支只数这段时间里动过的，别人很久以前推的不用你来合
    unmergedBranches: git.branches.filter(branch => !branch.isBase && !branch.mergedIntoBase && (!branch.isRemote || drawn.has(branch.headSha))).length,
    staleFenced: edges.filter(edge => edge.kind === 'stale_fenced').length,
    totalTokens: Object.values(byVendor).reduce((total, vendor) => total + vendor.tokens, 0), byVendor };
}

export function traceLineage(graph: Pick<ProjectFlowGraph, 'edges'>, nodeId: string): { upstreamIds: string[]; downstreamIds: string[] } {
  const upstream = new Map<string, string[]>();
  const downstream = new Map<string, string[]>();
  for (const { from, to } of graph.edges) {
    const parents = upstream.get(to) ?? [];
    parents.push(from);
    upstream.set(to, parents);
    const children = downstream.get(from) ?? [];
    children.push(to);
    downstream.set(from, children);
  }
  const walk = (links: Map<string, string[]>) => {
    const seen = new Set([nodeId]);
    const pending = [nodeId];
    for (let i = 0; i < pending.length; i++) for (const id of links.get(pending[i]) ?? []) {
      if (seen.has(id)) continue;
      seen.add(id);
      pending.push(id);
    }
    return pending.slice(1);
  };
  return { upstreamIds: walk(upstream), downstreamIds: walk(downstream) };
}
