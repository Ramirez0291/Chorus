// Chorus 桌面应用的数据契约（v0）。
// src/panel/views.ts 按这些形状出数据，chorus bridge 原样转给桌面应用（desktop/Chorus.Desktop/Models/Views.cs 照抄这些形状）。
// 桌面应用只做三件事：设置、看状态、看历史调用。它不批准、不派遣、不放弃：需要动手的地方给出可复制的终端命令。
// 凡是标了「不可信」的字段，都来自 worker 或别的 Agent，前端只能当纯文本显示。

import type { Vendor } from '../core/types.js';

export type PanelVendor = Vendor;
export type PanelDispatchStatus = 'pending' | 'running' | 'unknown' | 'succeeded' | 'failed' | 'abandoned';
export type Tone = 'nominal' | 'caution' | 'critical' | 'data';

/** 一条可以复制到终端里执行的命令。面板自己从不执行它。 */
export interface CommandAction {
  /** 按钮上的字，如「批准」「拒绝」「对账为失败」 */
  label: string;
  /** 完整命令；数据目录不是默认的 ~/.chorus 时已带上 --home */
  command: string;
  /** 执行后会发生什么；没有就是 null */
  hint: string | null;
}

export interface TokenUsage {
  /** 全部输入 token，含缓存命中 */
  inputTokens: number;
  cachedInputTokens: number;
  /** 输出 token，含推理 token */
  outputTokens: number;
  /** 只有 claude 的 CLI 会给费用，其余为 null */
  costUsd: number | null;
}

export interface GateView {
  command: string;
  passed: boolean;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number | null;
  /** 门禁输出的末尾（最多 1200 字，不可信）；旧记录没有时为 null */
  output: string | null;
}

export interface HandoffView {
  /** fresh：完整简报；resume：续上原生会话，只推增量 */
  mode: 'fresh' | 'resume';
  estimatedTokens: number;
  includedEntries: number;
  /** 因为预算被省略的布告板条目数（contract 永不省略） */
  droppedEntries: number;
}

export interface DispatchView {
  dispatchId: number;
  taskId: string;
  taskTitle: string;
  vendor: PanelVendor;
  profile: string;
  mode: 'read' | 'write';
  status: PanelDispatchStatus;
  /** 是否任务当前的活跃派遣；被替换或放弃的旧派遣为 false */
  isActive: boolean;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
  /** 运行中的按「现在」计算 */
  durationMs: number | null;
  /** worker 的结论（不可信） */
  summary: string | null;
  /** 失败原因（可能含 worker 输出，不可信） */
  error: string | null;
  /** worker 在回报里提了问题 */
  hasQuestion: boolean;
  worktreePath: string | null;
  branch: string | null;
  commit: string | null;
  diffStat: string | null;
  filesChanged: number | null;
  gates: GateView[];
  handoff: HandoffView | null;
  /** 是否真的续上了原生会话；没记录时为 null */
  resumed: boolean | null;
  model: string | null;
  effort: string | null;
  usage: TokenUsage | null;
  /** 被围栏拒掉的迟到回报次数（stale_dispatch） */
  staleRejections: number;
}

export type AttentionKind = 'approval' | 'question' | 'failed' | 'unknown' | 'circuit_open' | 'stalled';

/** 「需要你」里的一项。处理办法永远是终端命令，应用里不能把它关掉。 */
export interface AttentionItem {
  /** 稳定 id：approval:a_xxx / question:E12 / failed:d6 / unknown:d7 / circuit:t_xxx / stalled:第几次:停下的时刻:计划编号 */
  key: string;
  kind: AttentionKind;
  /** approval、question、unknown、stalled 为 caution；failed、circuit_open 为 critical */
  tone: 'caution' | 'critical';
  taskId: string;
  taskTitle: string;
  dispatchId: number | null;
  vendor: PanelVendor | null;
  /** 一句话。可能含审批 action 或问题原文（不可信） */
  title: string;
  detail: string | null;
  createdAt: string;
  /** 只有审批有 */
  expiresAt: string | null;
  actions: CommandAction[];
}

export interface TaskCounts {
  dispatches: number;
  running: number;
  succeeded: number;
  failed: number;
  /** 结果未知、等人对账的派遣数 */
  unknown: number;
  pendingApprovals: number;
  openQuestions: number;
}

export interface TaskSummaryView {
  taskId: string;
  title: string;
  goal: string;
  status: 'open' | 'done' | 'cancelled';
  coordinator: string;
  repoPath: string | null;
  baseRef: string | null;
  gates: string[];
  createdAt: string;
  updatedAt: string;
  activeDispatchId: number | null;
  circuitOpen: boolean;
  /** 自上次成功（或熔断重置）以来的连续失败次数，到 3 次熔断 */
  recentFailures: number;
  counts: TaskCounts;
  lastDispatch: DispatchView | null;
}

export interface BoardEntryView {
  seq: number;
  entryId: string;
  kind: 'contract' | 'milestone' | 'question' | 'artifact_ref';
  /** 不可信 */
  body: string;
  refs: string[];
  status: 'open' | 'resolved' | 'superseded';
  author: string;
  /** 写给哪个 worker 的留言；写给所有人的为 null */
  to: string | null;
  dispatchId: number | null;
  createdAt: string;
}

export interface ApprovalView {
  approvalId: string;
  taskId: string;
  taskTitle: string;
  dispatchId: number | null;
  kind: 'human_permission' | 'ambiguity';
  /** 不可信 */
  action: string;
  /** 不可信 */
  scope: string;
  /** 已过期但库里还是 pending 的，这里直接显示 expired */
  status: 'pending' | 'approved' | 'denied' | 'expired';
  decidedBy: string | null;
  decidedVia: string | null;
  createdAt: string;
  expiresAt: string;
  decidedAt: string | null;
  /** 只有 pending 才有：批准、拒绝的终端命令 */
  actions: CommandAction[];
}

export interface SessionCursorView {
  vendor: PanelVendor;
  profile: string;
  nativeSessionId: string;
  workdir: string;
  lastSyncedBoardSeq: number;
  /** 布告板上还有几条没推给这一家 */
  behindBy: number;
  updatedAt: string;
}

export interface TaskDetailView extends TaskSummaryView {
  /** 布告板条目，按 seq 正序：硬约束全部带上，其余只带最新的 300 条 */
  board: BoardEntryView[];
  /** 最新的 200 次派遣，新的在前；更早的去历史页按任务筛选 */
  dispatches: DispatchView[];
  /** 因为上面的限量没带上的条数；都为 0 表示是全部。前端要提示「还有 N 条更早的」 */
  omitted: { dispatches: number; boardEntries: number; approvals: number };
  approvals: ApprovalView[];
  sessions: SessionCursorView[];
  /** 常用命令：看简报、派遣、认领协调权、关闭任务 */
  actions: CommandAction[];
}

export interface OverviewTotals {
  openTasks: number;
  running: number;
  attention: number;
  dispatches24h: number;
  failed24h: number;
  tokens24h: number;
  /** 只有 claude 上报费用；24 小时内没有任何带费用的派遣时为 null（不是 0） */
  costUsd24h: number | null;
}

export interface OverviewView {
  generatedAt: string;
  home: string;
  isDefaultHome: boolean;
  /** 「需要你」：审批按过期时间先后，其余按时间新→旧 */
  attention: AttentionItem[];
  /** pending + running，置顶显示 */
  running: DispatchView[];
  /** 最近结束的 12 次 */
  recent: DispatchView[];
  /** 进行中的任务 */
  tasks: TaskSummaryView[];
  totals: OverviewTotals;
  /** 空态用的示例命令（如建第一个任务），前端不要自己拼 CLI 语法 */
  starterActions: CommandAction[];
}

export interface DispatchPage {
  items: DispatchView[];
  /** 翻下一页时作为 before 传回；没有更多为 null */
  nextBefore: number | null;
}

export interface AuditView {
  id: number;
  ts: string;
  taskId: string | null;
  dispatchId: number | null;
  /** 原始事件名，如 dispatch_reported、stale_dispatch */
  event: string;
  /** 中文说明 */
  label: string;
  tone: Tone;
  /** 原始细节，只用于展开查看（不可信） */
  detail: unknown;
}

export interface ActivityPage {
  items: AuditView[];
  nextBefore: number | null;
}

export interface DispatchDetailView {
  dispatch: DispatchView;
  /** 派遣时附加的指令（不可信） */
  instruction: string | null;
  timeoutMs: number | null;
  /** worker 最后一条消息，来自本地日志（不可信） */
  finalText: string | null;
  finalTruncated: boolean;
  /** 写派遣的补丁，来自本地日志（不可信） */
  diff: string | null;
  diffTruncated: boolean;
  /** 这次派遣写上布告板的条目 */
  board: BoardEntryView[];
  /** 这次派遣提出的审批 */
  approvals: ApprovalView[];
  /** 这次派遣的审计事件，时间正序 */
  events: AuditView[];
  /** 如：进 worktree 看改动、合并分支、放弃（运行中时） */
  actions: CommandAction[];
}

export interface UsageBucket {
  dispatches: number;
  succeeded: number;
  failed: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  /** 没有任何带费用的派遣时为 null（codex、agy 不上报费用） */
  costUsd: number | null;
  durationMs: number;
  /** 没有用量记录的派遣数（旧版本或运行失败） */
  withoutUsage: number;
}

/** bridge 的 usage 方法，days 取 1–90，越界会被夹到范围内；应用里提供 7 / 14 / 30 */
export interface UsageReport {
  days: number;
  /** 本地日期 YYYY-MM-DD */
  from: string;
  to: string;
  byDay: { date: string; byVendor: Partial<Record<PanelVendor, UsageBucket>> }[];
  byVendor: Partial<Record<PanelVendor, UsageBucket>>;
  total: UsageBucket;
}

export interface NativeTokenCounts {
  requests: number;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
}

export interface NativeUsagePeriod extends NativeTokenCounts {
  /** Local date or local hour label for the 24-hour report. */
  date: string;
  /** Input plus output tokens, with a zero for vendors absent from this period. */
  byVendor: Record<Vendor, number>;
}

export interface NativeUsageModel {
  vendor: Vendor;
  model: string | null;
  effort: string | null;
}

export interface UsageEvent extends TokenUsage, NativeUsageModel {
  id: string;
  at: number;
  session: string;
  workspace: string | null;
}

/** Native transcript session with token counts for the requested window. */
export interface NativeSessionSummary extends NativeTokenCounts, NativeUsageModel {
  client?: string;
  /** Stable bridge ID in the form `${vendor}:${session}`. */
  id: string;
  session: string;
  workspace: string | null;
  cwd: string | null;
  /** First usable user prompt, shortened to one line of at most 120 characters. */
  title: string | null;
  /** Earliest and latest indexed session activity, in Unix milliseconds. */
  startedAt: number;
  lastAt: number;
  /** Session activity within the ten minutes preceding the report. */
  active: boolean;
}

export interface QuotaWindow {
  vendor: Vendor;
  key: string;
  label: string;
  minutes: number;
  usedPercent: number;
  /** ISO 8601 timestamp, or an empty string when the provider gives no valid reset. */
  resetsAt: string;
  /** Unix milliseconds. */
  reportedAt: number;
}

export interface ProviderQuotaStatus {
  vendor: Vendor;
  status: 'ok' | 'loading' | 'unavailable';
  plan: string | null;
  note: string | null;
  /** Unix milliseconds of the last snapshot, or null before one is available. */
  updatedAt: number | null;
  windows: QuotaWindow[];
}

export interface NativeUsageReport {
  indexing: boolean;
  errors: Vendor[];
  sources: Vendor[];
  total: NativeTokenCounts;
  recent: UsageEvent[];
  models: (NativeUsageModel & NativeTokenCounts)[];
  daily: NativeUsagePeriod[];
  observed: Record<Vendor, string[]>;
  quotas: QuotaWindow[];
  /** Up to 40 sessions sorted by most recent activity. */
  sessions: NativeSessionSummary[];
}

export interface NativeUsageView extends NativeUsageReport {
  providerQuotas: ProviderQuotaStatus[];
}

export interface ProviderQuotasView {
  providers: ProviderQuotaStatus[];
  routing: ChorusConfig['routing'];
}

export interface ChorusConfig {
  version: 1;
  dispatch: {
    /** 默认超时，如 20m、90s、1h */
    timeout: string;
    /** 交接包的布告板预算（估算 token） */
    maxTokens: number;
    /** 各家默认模型，空字符串表示用 CLI 自己的默认 */
    models: Record<PanelVendor, string>;
    /** 自动接力：就绪的只读步骤自己启动，被点名的 worker 自己醒。写入步骤从不自动启动 */
    autoRelay: boolean;
    /** 每份协作计划最多派几次，到了就不再自动启动 */
    maxPerPlan: number;
  };
  routing: Record<RouteTier, ModelRoute>;
  approvals: {
    /** worker 提出的审批默认多久过期；过期永远不等于批准 */
    ttlMinutes: number;
  };
  memory: {
    /** 新会话派遣时是否自动检索并附带工作区相关软记忆 */
    injectIntoHandoff: boolean;
    /** 新会话派遣时是否附带目标 Agent 的人格设定 */
    injectPersonaIntoHandoff: boolean;
    /** 每次交接包最多附带几条工作区软记忆（0..10） */
    handoffMaxMemories: number;
    /** 每天整理记忆时请哪家看可能重复的条目，空字符串表示不问 */
    tidyVendor: PanelVendor | '';
  };
  panel: {
    /** 复制命令的开头：auto（PATH 里有 chorus 就用 chorus，否则用 node 加脚本绝对路径）、chorus、node。只能从这三个里选 */
    cliPrefix: 'auto' | 'chorus' | 'node';
  };
}

export type RouteTier = 'quick' | 'balanced' | 'deep';
export interface ModelRoute {
  vendor: PanelVendor;
  model: string;
  effort: string;
}

export type SettingGroup = 'dispatch' | 'approvals' | 'memory' | 'panel';

export interface SettingField {
  /** 点分路径，如 dispatch.models.codex */
  key: string;
  group: SettingGroup;
  label: string;
  help: string;
  type: 'string' | 'integer' | 'duration' | 'boolean' | 'enum';
  options?: { value: string; label: string }[];
  min?: number;
  max?: number;
  placeholder?: string;
}

/** 锁定的安全底线：只展示，不能在应用里改 */
export interface LockedRule {
  title: string;
  detail: string;
}

export interface AdapterInfo {
  vendor: PanelVendor;
  bin: string;
  available: boolean;
  version: string | null;
  capabilities: { observable: boolean; askable: boolean; approvable: boolean; interruptible: boolean; resumable: boolean };
}

export interface StorageInfo {
  home: string;
  configPath: string;
  dbBytes: number;
  logsBytes: number;
  worktrees: number;
  runSpecs: number;
}

export interface SettingsView {
  values: ChorusConfig;
  defaults: ChorusConfig;
  fields: SettingField[];
  locked: LockedRule[];
  adapters: AdapterInfo[];
  storage: StorageInfo;
  /** 最近的设置改动，新的在前。和设置一起存在 config.json 里（不进主库，桌面应用从不写主库）；id 是序号 */
  recentChanges: AuditView[];
  /** 当前生效的命令前缀（cliPrefix 为空时自动探测的结果） */
  effectiveCliPrefix: string;
}

export type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K] };

/** bridge 的 updateSettings 方法的参数。模型名填空字符串表示用 CLI 自己的默认。
 *  校验失败回 error，error.field 和 SettingField.key 是同一个点分路径。 */
export interface SettingsPatch {
  patch: DeepPartial<Omit<ChorusConfig, 'version'>>;
}

export interface ApiError {
  error: { code: string; message: string; field?: string };
}

export interface RevView {
  /** 数据或设置有变化时会变（另外每 30 秒也会变一次，让审批倒计时到点后能刷新）；bridge 发现它变了就推一条 changed */
  rev: string;
  /** 服务端当前时间（ISO），用来校准倒计时和相对时间 */
  serverTime: string;
  /** 托盘图标和标签上的角标用 */
  counts: { attention: number; running: number };
}

// ---- 集中本地记忆与 Agent 人格视图契约 ----

export interface MemoryItemView {
  id: string;
  summary: string;
  content: string;
  evidenceExcerpt: string;
  type: 'fact' | 'decision' | 'practice' | 'pitfall' | 'preference';
  zone: 'private' | 'work';
  status: 'active' | 'superseded' | 'disputed';
  project: string;
  tags: string[];
  author: string;
  sourceAgent: string;
  evidenceLevel: 'user_confirmed' | 'user_said' | 'agent_inferred' | 'imported' | 'external';
  confirmations: number;
  trustScore: number;
  createdAt: string;
  effectiveFrom: string;
  supersededAt: string | null;
  supersededBy: string | null;
  supersededReason: string | null;
  filePath: string | null;
}

export interface MissedEventView {
  timestamp: string;
  agent: string;
  topic: string;
  reason: string;
}

export interface TopReadMemoryView {
  id: string;
  summary: string;
  project: string;
  reads: number;
}

export interface MemoryStatsView {
  total: number;
  active: number;
  superseded: number;
  disputed: number;
  todayCount: number;
  privateCount: number;
  workCount: number;
  byType: Record<string, number>;
  byProject: Array<{ project: string; count: number }>;
  byAgent: Array<{ agent: string; count: number }>;
  shallowChars: number;
  shallowLimit: number;
  missedTotal: number;
  recentMissed: MissedEventView[];
  topReads: TopReadMemoryView[];
  corruptCount: number;
}

/** 整理时拿不准的一条，只带得出判断要看的几样 */
export interface TidyItemView {
  id: string;
  summary: string;
  content: string;
  project: string;
  zone: 'private' | 'work';
  evidenceLevel: MemoryItemView['evidenceLevel'];
  confirmations: number;
  createdAt: string;
}

export interface TidyPairView {
  /** conflict 说法相反；alike 可能是一回事 */
  kind: 'conflict' | 'alike';
  why: string;
  /** 建议留的在前，正好两条 */
  items: TidyItemView[];
}

/** 每天整理：最近一次做了什么，还有哪几对等本人拿主意 */
export interface MemoryTidyView {
  finishedAt: string | null;
  merged: number;
  /** 没整理成、没问成模型的原因 */
  trouble: string | null;
  pairs: TidyPairView[];
}

export interface MemoryOverviewView {
  memoryDir: string;
  author: string;
  autoSyncCli: boolean;
  stats: MemoryStatsView;
  projects: string[];
  today: MemoryItemView[];
  items: MemoryItemView[];
  shallow: string;
}

export interface McpSetupGuideView {
  agent: string;
  displayName: string;
  title: string;
  snippet: string;
  note: string;
  bootstrapPrompt: string | null;
}

export interface AgentPersonaBindingView {
  agent: string;
  displayName: string;
  enabled: boolean;
  persona: string;
  mcp: boolean;
  targetPath: string | null;
  syncState: 'synced' | 'outdated' | 'not_synced' | 'disabled' | 'mcp_only' | 'skipped_non_default';
  hasLegacyBlocks: boolean;
  managedBlockPreview: string;
  warnings: string[];
  mcpSetup: McpSetupGuideView;
}

export interface PersonaView {
  slug: string;
  name: string;
  description: string;
  body: string;
  filePath: string;
  isBuiltinDefault: boolean;
  assignedAgents: string[];
  updatedAt: string | null;
}

export interface PersonaPresetView {
  slug: string;
  name: string;
  roleTag: string;
  description: string;
  recommendedFor: string;
  body: string;
}

export interface RuleView {
  slug: string;
  title: string;
  body: string;
  filePath: string;
  updatedAt: string | null;
}

export interface PersonasOverviewView {
  memoryDir: string;
  autoSyncCli: boolean;
  isDefaultMemoryHome: boolean;
  agents: AgentPersonaBindingView[];
  personas: PersonaView[];
  presets: PersonaPresetView[];
  rules: RuleView[];
}

export interface SyncResultItemView {
  agent: string;
  displayName: string;
  targetPath: string | null;
  action: 'updated' | 'created' | 'removed' | 'unchanged' | 'skipped';
  reason: string | null;
  backupPath: string | null;
  warnings: string[];
}

export interface ImportMemoryReportView {
  detectedKind: 'mem0sys' | 'v0';
  sourceDir: string;
  memoryDir: string;
  dryRun: boolean;
  importedCount: number;
  importedRules: string[];
  ruleConflicts: string[];
  skippedInbox: string[];
  skippedDuplicates: string[];
  skippedSecrets: Array<{ relPath: string; rules: string[] }>;
  importedPersonas: string[];
  personaConflicts: string[];
}

export interface DoctorCheckView {
  id: string;
  category: 'runtime' | 'agents' | 'memory' | 'sync';
  title: string;
  status: 'ok' | 'warn' | 'fail';
  detail: string;
  fixHint: string | null;
}

export interface DoctorReportView {
  generatedAt: string;
  home: string;
  memoryDir: string;
  summary: { ok: number; warn: number; fail: number };
  checks: DoctorCheckView[];
  mcpGuides: McpSetupGuideView[];
}
