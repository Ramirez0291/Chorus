import type { BurstPattern, BurstWave, BurstWaveMember, FlowEdge, FlowNode } from './types.js';
import type { Vendor } from '../core/types.js';

export interface WaveCandidate {
  node: FlowNode;
  parent: FlowNode;
  vendor: Vendor;
  turnId?: string;
  groupTag?: string;
}

type Emit = (kind: FlowEdge['kind'], from: string, to: string, at: number, evidence: string, extra?: Partial<FlowEdge>) => void;

const WINDOW = 15_000;
const FAILED = new Set(['failed', 'abandoned', 'fenced']);
const RUNNING = new Set(['waiting', 'running', 'pending']);
const distinct = <T>(values: T[]): T[] => [...new Set(values)];
const explicit = (candidate: WaveCandidate) => /^(run_workflow|swarm|deepsearch)(?::|$)/i.test(candidate.groupTag ?? '');

function concurrent(a: WaveCandidate, b: WaveCandidate): boolean {
  const first = a.node.at <= b.node.at ? a.node : b.node;
  const second = first === a.node ? b.node : a.node;
  return (first.endAt ?? Infinity) >= second.at;
}

function near(a: WaveCandidate, b: WaveCandidate): boolean {
  return concurrent(a, b) && ((!!a.turnId && a.turnId === b.turnId) || Math.abs(a.node.at - b.node.at) <= WINDOW);
}

function vendors(group: WaveCandidate[]): Vendor[] {
  const parentVendor = group[0].parent.vendor;
  return distinct([...group.map(item => item.vendor), ...(parentVendor ? [parentVendor] : [])]);
}

function groups(candidates: WaveCandidate[]): WaveCandidate[][] {
  const ordered = [...candidates].sort((a, b) => a.node.at - b.node.at || a.node.id.localeCompare(b.node.id));
  const tagged = new Map<string, WaveCandidate[]>();
  for (const item of ordered) {
    if (!explicit(item)) continue;
    const tag = item.groupTag!;
    const key = tag.includes(':') ? tag : JSON.stringify([tag, item.turnId]);
    const group = tagged.get(key) ?? [];
    group.push(item);
    tagged.set(key, group);
  }
  const assigned = new Set<WaveCandidate>();
  const result: WaveCandidate[][] = [];
  for (const group of tagged.values()) {
    const related = ordered.filter(item => !explicit(item) && !assigned.has(item) && group.some(tag => near(item, tag)));
    const combined = [...group, ...related];
    if (combined.length < 2) continue;
    result.push(combined);
    for (const item of combined) assigned.add(item);
  }
  const remaining = ordered.filter(item => !assigned.has(item));
  for (let i = 0; i < remaining.length; i++) {
    const first = remaining[i];
    if (assigned.has(first)) continue;
    const group = [first];
    for (let j = i + 1; j < remaining.length; j++) {
      const next = remaining[j];
      if (next.node.at - first.node.at > WINDOW && !first.turnId) break;
      if (!assigned.has(next) && near(first, next) && group.every(member => concurrent(member, next))) group.push(next);
    }
    if (group.length >= 3 || (group.length >= 2 && vendors(group).length >= 2)) {
      result.push(group);
      for (const item of group) assigned.add(item);
    }
  }
  return result;
}

function pattern(group: WaveCandidate[], crossVendorCount: number): BurstPattern {
  if (crossVendorCount > 1) return 'cross_vendor_fanout';
  if (group.some(item => /^(deepsearch|run_workflow)(?::|$)/i.test(item.groupTag ?? ''))) return 'deepsearch';
  if (group.some(item => /^swarm(?::|$)/i.test(item.groupTag ?? ''))) return 'swarm';
  return 'parallel_subagents';
}

export interface WaveContext {
  candidates: WaveCandidate[];
  parentTurns: Map<string, { node: FlowNode; text: string; chars?: number }[]>;
  outputs: Map<string, { artifacts: string[]; memories: string[] }>;
  messages: Map<string, Set<string>>;
  addNode: (node: FlowNode) => void;
  edge: Emit;
}

export function buildWaves(context: WaveContext): BurstWave[] {
  const { candidates, parentTurns, outputs, messages, addNode, edge } = context;
  const byParent = new Map<string, WaveCandidate[]>();
  for (const candidate of candidates) {
    const list = byParent.get(candidate.parent.id) ?? [];
    list.push(candidate);
    byParent.set(candidate.parent.id, list);
  }
  const waves: BurstWave[] = [];
  for (const pending of byParent.values()) for (const group of groups(pending)) {
    group.sort((a, b) => a.node.at - b.node.at || a.node.id.localeCompare(b.node.id));
    const { parent } = group[0];
    const startedAt = group[0].node.at;
    const endedAt = Math.max(...group.map(({ node }) => Math.max(node.at, node.endAt ?? 0, node.absorbAt ?? 0)));
    const cutoff = Math.max(...group.map(({ node }) => node.absorbAt ?? node.endAt ?? node.at));
    const synthesis = group.some(({ node }) => !RUNNING.has(node.status))
      ? parentTurns.get(parent.id)?.find(turn => turn.node.at >= cutoff && !!turn.text.trim()) : undefined;
    const id = 'wave:' + group[0].node.id;
    const nodeId = id;
    const memberIds = new Set(group.map(item => item.node.id));
    const outputArtifactIds = distinct(group.flatMap(item => outputs.get(item.node.id)?.artifacts ?? []));
    const outputMemoryIds = distinct(group.flatMap(item => outputs.get(item.node.id)?.memories ?? []));
    const members: BurstWaveMember[] = group.map(({ node, vendor }) => {
      const output = outputs.get(node.id);
      const filesTouched = node.filesTouched?.length ?? 0;
      const outputArtifacts = (output?.artifacts.length ?? 0) + (output?.memories.length ?? 0);
      const returnChars = node.returnChars ?? 0;
      const tokens = node.tokens ?? 0;
      const reference = [node.sessionId, ...(node.filesTouched ?? [])].some(value => value && value.length > 2 && synthesis?.text.includes(value));
      const peerTargets = [...messages.get(node.id) ?? []].filter(peer => peer !== node.id && memberIds.has(peer) && messages.get(peer)?.has(node.id));
      const isPruned = FAILED.has(node.status) || (!RUNNING.has(node.status) && !filesTouched && !outputArtifacts && !returnChars && !reference && !peerTargets.length);
      const statusWeight = FAILED.has(node.status) ? 0.15 : RUNNING.has(node.status) ? 0.5 : 1;
      const impactScore = Math.round(100 * statusWeight * (filesTouched * 3 + outputArtifacts * 2 + Math.log2(1 + tokens / 1000)
        + Math.log2(1 + returnChars / 250) + Number(reference) * 4 + Number(!!node.absorbAt) + peerTargets.length)) / 100;
      node.waveId = id;
      return { nodeId: node.id, kind: node.kind === 'chorus_dispatch' ? 'chorus_dispatch' : 'native_subagent', vendor, label: node.label,
        role: node.role ?? null, model: node.model ?? null, status: node.status, tSpawn: node.at, tFinish: node.endAt ?? null,
        tAbsorb: node.absorbAt ?? null, durationMs: node.durationMs ?? null, tokens, returnChars, filesTouched, outputArtifacts,
        impactScore, isTopContributor: false, isPruned, summary: node.summary ?? null, peerTargets };
    });
    const top = members.filter(member => !member.isPruned && member.impactScore > 0)
      .sort((a, b) => b.impactScore - a.impactScore || a.tSpawn - b.tSpawn).slice(0, 3);
    for (const member of top) member.isTopContributor = true;
    const totalTokens = members.reduce((total, member) => total + member.tokens, 0);
    const totalReturnChars = members.reduce((total, member) => total + member.returnChars, 0);
    const synthesisChars = synthesis?.chars ?? synthesis?.text.length ?? 0;
    const compressionRatio = Math.round(100 * (totalReturnChars && synthesisChars ? totalReturnChars / synthesisChars : members.length / Math.max(1, top.length))) / 100;
    const crossVendorCount = vendors(group).length;
    const wavePattern = pattern(group, crossVendorCount);
    const label = { cross_vendor_fanout: 'Cross-vendor fan-out', deepsearch: 'DeepSearch', swarm: 'Swarm', parallel_subagents: 'Parallel subagents' }[wavePattern];
    const laneId = parent.kind === 'session_turn' || parent.kind === 'subagent' || parent.kind === 'chorus_dispatch' ? parent.laneId : group[0].node.laneId;
    const succeededCount = members.filter(member => member.status === 'ok' || member.status === 'unmerged' || member.status === 'uncommitted').length;
    const failedCount = members.filter(member => FAILED.has(member.status)).length;
    const runningCount = members.filter(member => RUNNING.has(member.status)).length;
    const synthesisSummary = synthesis?.node.summary ?? null;
    addNode({ id: nodeId, kind: 'burst_wave', laneId, actor: parent.actor, vendor: parent.vendor, parentNodeId: parent.id,
      label, summary: synthesisSummary, at: startedAt, endAt: endedAt, durationMs: endedAt - startedAt, tokens: totalTokens,
      returnChars: totalReturnChars, status: runningCount ? 'running' : failedCount === members.length ? 'failed' : 'ok' });
    const evidence = group.some(explicit) ? 'Explicit workflow or swarm group' : 'Overlapping spawns in the same turn or within 15 seconds';
    edge('wave_fanout', parent.id, nodeId, startedAt, evidence, { waveId: id, confidence: 'inferred' });
    for (const member of members) {
      edge('wave_fanout', nodeId, member.nodeId, member.tSpawn, evidence, { waveId: id, confidence: 'inferred' });
      if (member.tFinish !== null || member.tAbsorb !== null) {
        edge('wave_fanin', member.nodeId, synthesis?.node.id ?? nodeId, member.tAbsorb ?? member.tFinish!, 'Member result in wave',
          { waveId: id, confidence: synthesis ? 'inferred' : 'strong', weightChars: member.returnChars, weightTokens: member.tokens });
      }
    }
    waves.push({ id, nodeId, parentNodeId: parent.id, laneId, pattern: wavePattern, label, startedAt, endedAt, durationMs: endedAt - startedAt,
      memberCount: members.length, succeededCount, failedCount, runningCount, crossVendorCount,
      totalTokens, totalReturnChars, synthesisChars, compressionRatio, synthesisNodeId: synthesis?.node.id ?? null, synthesisSummary,
      outputArtifactIds, outputMemoryIds, topContributors: top.map(item => item.nodeId), prunedIds: members.filter(item => item.isPruned).map(item => item.nodeId), members });
  }
  return waves.sort((a, b) => a.startedAt - b.startedAt);
}
