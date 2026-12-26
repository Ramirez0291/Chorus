// Chorus 可交互信息流图（Chorus Flow）共享数据契约。
// 后端引擎（src/flow/*）、stdio bridge（src/panel/bridge.ts）、WinUI 3 桌面端（desktop/Chorus.Desktop/Models/FlowViews.cs）
// 与离线 WebView2 交互画布（desktop/Chorus.Desktop/Assets/flow/flow.js）全部以本文件为唯一真相源。
// 凡是标了「不可信」的文本字段，均来自模型日志或 worker 输出：前端必须以纯文本（textContent / Canvas fillText）展示，严禁拼进 HTML 或命令。

import type { BoardKind, DispatchMode, DispatchStatus, EntryStatus, Vendor } from '../core/types.js';
import type { CommandAction, GateView, HandoffView } from '../panel/types.js';

export const FLOW_SCHEMA_VERSION = 1;

/** 最近这么久还有动静的会话算正在用。侧栏、协作图和「改动」视图都按这个判断 */
export const ACTIVE_WINDOW_MS = 10 * 60_000;

export type FlowConfidence = 'exact' | 'strong' | 'inferred';
export type FlowActor = Vendor | 'human' | 'chorus' | 'git';
export type FlowLaneKind = 'human' | 'session' | 'artifacts' | 'git';
export type BurstPattern = 'deepsearch' | 'swarm' | 'parallel_subagents' | 'cross_vendor_fanout';

export type FlowNodeKind =
  | 'human_turn'
  | 'human_approval'
  | 'human_contract'
  | 'human_git_action'
  | 'session_turn'
  | 'subagent'
  | 'burst_wave'
  | 'chorus_dispatch'
  | 'board_entry'
  | 'memory_item'
  | 'artifact'
  | 'git_commit';

export type FlowEdgeKind =
  | 'human_trigger'
  | 'spawn'
  | 'return'
  | 'wait_absorb'
  | 'agent_message'
  | 'chorus_dispatch'
  | 'chorus_return'
  | 'stale_fenced'
  | 'board_post'
  | 'board_handoff'
  | 'memory_write'
  | 'memory_read'
  | 'file_write'
  | 'file_shared'
  | 'file_to_commit'
  | 'git_parent'
  | 'git_merge'
  | 'wave_fanout'
  | 'wave_fanin';

export type FlowNodeStatus =
  | 'ok'
  | 'running'
  | 'waiting'
  | 'failed'
  | 'abandoned'
  | 'fenced'
  | 'pending'
  | 'unmerged'
  | 'uncommitted';

export interface FlowProjectSummary {
  /** 归一化项目键（Git 仓库为 resolve 后的 repoRoot，非 Git 为规范化目录路径） */
  projectId: string;
  name: string;
  repoRoot: string | null;
  gitCommonDir: string | null;
  isGitRepo: boolean;
  baseBranch: string | null;
  vendors: Vendor[];
  sessionCount: number;
  subagentCount: number;
  taskCount: number;
  dispatchCount: number;
  activeCount: number;
  unmergedBranches: number;
  totalTokens: number;
  firstAt: number;
  lastAt: number;
}

export interface FlowLane {
  id: string;
  kind: FlowLaneKind;
  label: string;
  sublabel: string | null;
  actor: FlowActor;
  vendor?: Vendor | null;
  sessionId?: string | null;
  parentLaneId?: string | null;
  taskId?: string | null;
  dispatchId?: number | null;
  model?: string | null;
  effort?: string | null;
  cwd?: string | null;
  branch?: string | null;
  worktreePath?: string | null;
  startedAt: number;
  endedAt: number;
  active: boolean;
  tokens: number;
  subagentCount: number;
  order: number;
}

export interface FlowNode {
  id: string;
  kind: FlowNodeKind;
  laneId: string;
  actor: FlowActor;
  vendor?: Vendor | null;
  /** 单行标题（不可信，纯文本展示） */
  label: string;
  /** 次级说明，如模型名 / 角色 / 路径 / 短 SHA（不可信） */
  subtitle?: string | null;
  /** 精简摘要（<= 280 字，不可信） */
  summary?: string | null;
  status: FlowNodeStatus;
  /** 主事件时刻（Unix ms）：对子代理/派遣为 tSpawn，对提交为 committedAt */
  at: number;
  /** 结束时刻（Unix ms）：对子代理/派遣为 tFinish */
  endAt?: number | null;
  /** 主 Agent 真正消费吸收结果的时刻（Unix ms），用于呈现 tFinish -> tAbsorb 等待空窗 */
  absorbAt?: number | null;
  durationMs?: number | null;
  /** Token 总量（input + output） */
  tokens?: number;
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  costUsd?: number | null;
  /** 回传信息体量（字符数，用于桑基信息权重透镜） */
  returnChars?: number;
  /** 所属波次簇 ID（若该子代理/派遣归属于某个 DeepSearch / Swarm 波次） */
  waveId?: string | null;
  /** 嵌套层级（0=主会话，1=子代理，2+=孙代理） */
  depth?: number;
  model?: string | null;
  effort?: string | null;
  role?: string | null;
  agentType?: string | null;
  requestShape?: 'foreground' | 'background' | 'dispatch' | null;
  sessionId?: string | null;
  parentNodeId?: string | null;
  taskId?: string | null;
  dispatchId?: number | null;
  dispatchMode?: DispatchMode | null;
  dispatchStatus?: DispatchStatus | null;
  approvalId?: string | null;
  decidedVia?: string | null;
  boardEntryId?: string | null;
  boardKind?: BoardKind | null;
  boardStatus?: EntryStatus | null;
  memoryId?: string | null;
  memoryZone?: 'work' | 'private' | null;
  trustScore?: number | null;
  /** 产出文件相关 */
  filePath?: string | null;
  relPath?: string | null;
  artifactKind?: 'code_file' | 'doc_artifact' | 'memory' | null;
  artifactStatus?: 'merged' | 'in_worktree' | 'uncommitted' | 'superseded' | 'artifact_only' | null;
  filesTouched?: string[];
  filesChanged?: number | null;
  insertions?: number | null;
  deletions?: number | null;
  /** Git 与门禁相关 */
  branch?: string | null;
  branches?: string[];
  commitSha?: string | null;
  shortSha?: string | null;
  parentShas?: string[];
  isMerge?: boolean;
  isHead?: boolean;
  isBase?: boolean;
  isChorusCommit?: boolean;
  mergedIntoBase?: boolean;
  gatesPassed?: boolean | null;
  gateSummary?: string | null;
  staleRejections?: number;
  resumed?: boolean | null;
  handoffMode?: 'fresh' | 'resume' | null;
}

export interface FlowEdge {
  id: string;
  kind: FlowEdgeKind;
  from: string;
  to: string;
  confidence: FlowConfidence;
  /** 人类可读的溯源证据说明（如 "toolUseId exact" / "write_checked SHA" / "匹配 4/5 个文件 · 2m 后提交"） */
  evidence: string;
  label?: string | null;
  at: number;
  endAt?: number | null;
  weightTokens?: number;
  weightChars?: number;
  weightLines?: number;
  waveId?: string | null;
  /** 是否默认隐藏的弱/噪声辅助边（前端可一键开关） */
  optional?: boolean;
}

export interface BurstWaveMember {
  nodeId: string;
  kind: 'native_subagent' | 'chorus_dispatch';
  vendor: Vendor;
  label: string;
  role: string | null;
  model: string | null;
  status: FlowNodeStatus;
  tSpawn: number;
  tFinish: number | null;
  tAbsorb: number | null;
  durationMs: number | null;
  tokens: number;
  returnChars: number;
  filesTouched: number;
  outputArtifacts: number;
  impactScore: number;
  isTopContributor: boolean;
  isPruned: boolean;
  summary: string | null;
  /** 同波次内产生双向消息交互的目标成员 nodeId */
  peerTargets: string[];
}

export interface BurstWave {
  id: string;
  nodeId: string;
  parentNodeId: string;
  laneId: string;
  pattern: BurstPattern;
  label: string;
  startedAt: number;
  endedAt: number;
  durationMs: number;
  memberCount: number;
  succeededCount: number;
  failedCount: number;
  runningCount: number;
  crossVendorCount: number;
  totalTokens: number;
  totalReturnChars: number;
  synthesisChars: number;
  /** 信息压缩比（如 14 个代理压缩为 3 个核心贡献者或按字符/Token 压缩比） */
  compressionRatio: number;
  synthesisNodeId: string | null;
  synthesisSummary: string | null;
  outputArtifactIds: string[];
  outputMemoryIds: string[];
  topContributors: string[];
  prunedIds: string[];
  members: BurstWaveMember[];
}

export interface FlowArtifactSummary {
  nodeId: string;
  relPath: string;
  absPath: string | null;
  kind: 'code_file' | 'doc_artifact' | 'memory';
  /** 文件现在在哪：merged 进了主干；in_worktree 提交在别的分支上；uncommitted 还没提交；superseded 改回去了或者没了；artifact_only 不归 Git 管 */
  status: 'merged' | 'in_worktree' | 'uncommitted' | 'superseded' | 'artifact_only';
  vendors: Vendor[];
  sessionIds: string[];
  editCount: number;
  insertions: number;
  deletions: number;
  firstAt: number;
  lastAt: number;
  commitShas: string[];
  branches: string[];
}

export interface FlowGitBranch {
  /** 只在远端有的分支带远端名，如 origin/feat/x */
  name: string;
  isRemote: boolean;
  headSha: string;
  isBase: boolean;
  isHead: boolean;
  isChorusWorktree: boolean;
  worktreePath: string | null;
  taskId: string | null;
  dispatchId: number | null;
  /** 提交已在主干，或者内容已经以别的提交进了主干（摘取、变基过） */
  mergedIntoBase: boolean;
  /** 主干上还没有的提交数，内容已在主干的不算 */
  aheadOfBase: number;
}

export interface FlowStats {
  sessions: number;
  subagents: number;
  maxSubagentDepth: number;
  burstWaves: number;
  crossVendorDispatches: number;
  humanInterventions: number;
  approvalsTotal: number;
  approvalsPending: number;
  boardEntries: number;
  memoryLinks: number;
  filesOutput: number;
  docArtifacts: number;
  commitsTotal: number;
  commitsMerged: number;
  unmergedBranches: number;
  staleFenced: number;
  totalTokens: number;
  byVendor: Record<Vendor, { sessions: number; subagents: number; dispatches: number; tokens: number }>;
}

export interface ProjectFlowGraph {
  schemaVersion: number;
  generatedAt: string;
  project: FlowProjectSummary;
  windowDays: number;
  focusSessionId: string | null;
  focusTaskId: string | null;
  timeRange: { minAt: number; maxAt: number };
  lanes: FlowLane[];
  nodes: FlowNode[];
  edges: FlowEdge[];
  waves: BurstWave[];
  artifacts: FlowArtifactSummary[];
  /** Current Git status, without attributing the change to a session or timestamp. */
  workingChanges?: { total: number; groups: { checkout: string; files: string[] }[] };
  gitBranches: FlowGitBranch[];
  stats: FlowStats;
  warnings: string[];
}

export interface FlowNodeDetail {
  node: FlowNode;
  fullText: string | null;
  fullTextTruncated: boolean;
  instruction: string | null;
  diffStat: string | null;
  diffPreview: string | null;
  diffTruncated: boolean;
  gates: GateView[];
  handoff: HandoffView | null;
  softMemoryIds: string[];
  wave: BurstWave | null;
  upstreamIds: string[];
  downstreamIds: string[];
  /** 安全可复制的终端命令（严守 Chorus 不越权执行/不代批红线） */
  actions: CommandAction[];
}

export type FlowExportFormat = 'svg' | 'html' | 'mermaid' | 'json';

export interface FlowExportResult {
  format: FlowExportFormat;
  content: string;
  suggestedName: string;
  redactedSecrets: number;
}

// ---- 「改动」视图：还没合进主干的改动，按文件汇总。chorus changes 和桌面端用同一份 ----

/** 两处改了同一个文件，合到一起会怎样；unknown 是没能预检出来 */
export type FlowOverlapResult = 'conflict' | 'clean' | 'same' | 'unknown';

/** 一处改动：一个工作目录（已提交的加没提交的），或一个领先主干的分支 */
export interface FlowChangeLine {
  id: string;
  kind: 'checkout' | 'branch' | 'remote';
  /** 分支名（远端分支带远端名）；没停在任何分支上时是短 SHA（不可信） */
  name: string;
  /** 工作目录路径；只是分支时为 null */
  directory: string | null;
  /** 仓库的主目录，不是另开的工作树 */
  isMain: boolean;
  /** 仓库里还没有提交时为 null */
  headSha: string | null;
  /** 主干上没有的提交数，不算合并提交和内容已在主干的 */
  commits: number;
  /** 没提交的文件数 */
  uncommitted: number;
  /** 最近一次提交或改文件的时间 */
  lastAt: number | null;
  files: number;
  insertions: number;
  deletions: number;
  writers: string[];
}

export interface FlowChangeWriter {
  key: string;
  /** session：本机会话里有改这个文件的成功记录；commit：只有提交上的署名 */
  source: 'session' | 'commit';
  vendor: Vendor | null;
  /** 会话的第一句话，或提交作者（不可信） */
  label: string;
  sessionId: string | null;
  lastAt: number;
  active: boolean;
}

export interface FlowChangeCell {
  lineId: string;
  change: 'added' | 'modified' | 'deleted';
  /** 二进制文件，或者太大没去读的，为 null */
  insertions: number | null;
  deletions: number | null;
  uncommitted: boolean;
  /** 没提交的看文件修改时间，提交过的看提交时间 */
  at: number | null;
  /** 空数组表示没有会话认领，也没有提交署名 */
  writers: string[];
}

export interface FlowChangeFile {
  path: string;
  cells: FlowChangeCell[];
  /**
   * 最要紧的一条：unresolved 冲突已经在文件里；conflict 合并会冲突；windows 几个窗口在同一个目录里都改过。
   * null 表示只有一处在改。
   */
  verdict: 'unresolved' | 'windows' | FlowOverlapResult | null;
  /** 哪两处撞在一起，'base' 指主干 */
  overlaps: { lines: [string, string]; result: FlowOverlapResult }[];
}

export interface FlowSkippedBranch {
  name: string;
  /** landed 内容已在主干；contained 已包含在别的分支里；stale 很久没动；unrelated 和主干没有共同历史；limit 太多了没列 */
  reason: 'landed' | 'contained' | 'stale' | 'unrelated' | 'limit';
  /** 没去数的为 null */
  commits: number | null;
  /** 最后一次提交的时间 */
  at: number | null;
  containedIn?: string;
}

export interface ProjectChanges {
  schemaVersion: number;
  generatedAt: string;
  project: Pick<FlowProjectSummary, 'projectId' | 'name' | 'repoRoot' | 'isGitRepo'>;
  baseBranch: string | null;
  /** 多少天没动的分支不列，会话记录也只往回找这么久 */
  days: number;
  /** 配置过的远端名。Chorus 自己不联网，远端分支停在上次拉取时的样子 */
  remotes: string[];
  /** 上次成功拉取的时间，null 是没有记录（刚克隆下来，或者最近一次没拉取成） */
  fetchedAt: number | null;
  lines: FlowChangeLine[];
  writers: FlowChangeWriter[];
  files: FlowChangeFile[];
  /** 文件太多时 files 只列一部分，要紧的在前 */
  totalFiles: number;
  skipped: FlowSkippedBranch[];
  /** 为什么没列 skipped 里那些，写给人看的，一类一句（不可信，里面有分支名） */
  notes: string[];
  warnings: string[];
}
