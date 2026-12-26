// Chorus 共享类型，是核心数据契约的唯一来源。

export type Vendor = 'codex' | 'agy' | 'claude';
export const VENDORS: readonly Vendor[] = ['codex', 'agy', 'claude'];

export type TaskStatus = 'open' | 'done' | 'cancelled';
export type DispatchMode = 'read' | 'write';
export type DispatchStatus = 'pending' | 'running' | 'unknown' | 'succeeded' | 'failed' | 'abandoned';
export const NON_TERMINAL_DISPATCH: readonly DispatchStatus[] = ['pending', 'running', 'unknown'];

export type BoardKind = 'contract' | 'milestone' | 'question' | 'artifact_ref';
export const BOARD_KINDS: readonly BoardKind[] = ['contract', 'milestone', 'question', 'artifact_ref'];
export type EntryStatus = 'open' | 'resolved' | 'superseded';

export type ApprovalKind = 'human_permission' | 'ambiguity';
export type ApprovalStatus = 'pending' | 'approved' | 'denied' | 'expired';

export type NotificationKind = 'completed' | 'question' | 'approval' | 'failed';
export const NOTIFICATION_KINDS: readonly NotificationKind[] = ['completed', 'question', 'approval', 'failed'];

// 有界读写的上限
export const BOARD_BODY_MAX = 1500;
export const BOARD_REFS_MAX = 10;
export const BOARD_SEARCH_MAX = 5;
export const BOARD_VISIT_MAX = 10;
export const CIRCUIT_THRESHOLD = 3;

export type ErrorCode =
  | 'not_found'
  | 'invalid_input'
  | 'invalid_state'
  | 'stale_dispatch'
  | 'dispatch_active'
  | 'circuit_open'
  | 'body_too_long'
  | 'limit_exceeded'
  | 'approval_forbidden'
  | 'human_only';

export class ChorusError extends Error {
  readonly code: ErrorCode;
  readonly detail?: unknown;
  constructor(code: ErrorCode, message: string, detail?: unknown) {
    super(`${code}: ${message}`);
    this.name = 'ChorusError';
    this.code = code;
    this.detail = detail;
  }
}

export interface StoreOptions {
  home?: string;
  dbPath?: string;
  now?: () => Date;
}

export interface Task {
  taskId: string;
  title: string;
  goal: string;
  repoPath: string | null;
  baseRef: string | null;
  gates: string[];
  coordinator: string;
  /** 正在协调它的主窗口；命令行建的任务和老数据是 null */
  windowId: string | null;
  status: TaskStatus;
  activeDispatchId: number | null;
  circuitResetAfter: number;
  createdAt: string;
  updatedAt: string;
}

export interface CreateTaskInput {
  title: string;
  goal: string;
  repoPath?: string | null;
  baseRef?: string | null;
  gates?: string[];
  coordinator?: string;
  windowId?: string | null;
}

export interface Dispatch {
  dispatchId: number;
  taskId: string;
  vendor: Vendor;
  profile: string;
  mode: DispatchMode;
  idemKey: string | null;
  status: DispatchStatus;
  pid: number | null;
  worktreePath: string | null;
  nativeSessionId: string | null;
  summary: string | null;
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
}

export interface CreateDispatchInput {
  taskId: string;
  vendor: Vendor;
  profile?: string;
  mode: DispatchMode;
  idemKey?: string;
  replace?: boolean;
  /** 自动启动的派遣带上它：这些任务的派遣总数到了 max 就拒绝。主窗口和人亲手派的不受限 */
  limit?: { taskIds: string[]; max: number };
  /** 谁启动的，只用来留档。缺省是主窗口或人 */
  trigger?: 'relay' | 'wake' | 'reply' | 'tidy';
}

export interface DispatchReport {
  outcome: 'succeeded' | 'failed';
  summary?: string | null;
  error?: string | null;
  nativeSessionId?: string | null;
  /** 不通知主窗口：worker 之间一问一答，下一个该醒的是另一个 worker */
  quiet?: boolean;
  /** 这次一并了结的提问。和上报同一个事务：围栏没过，一条都不动 */
  resolves?: string[];
}

export interface BoardEntry {
  seq: number;
  entryId: string;
  taskId: string;
  dispatchId: number | null;
  kind: BoardKind;
  body: string;
  refs: string[];
  status: EntryStatus;
  author: string;
  createdAt: string;
  /** 写给谁：协作计划里的步骤编号，或同一任务里的 vendor 名。null 是写给所有人 */
  to: string | null;
}

export interface PostEntryInput {
  taskId: string;
  kind: BoardKind;
  body: string;
  refs?: string[];
  author: string;
  dispatchId?: number | null;
  /** 收件人。taskId 是收件人自己的任务：条目写到对方的布告板上，围栏仍按发件人的 taskId + dispatchId 查 */
  to?: { name: string; taskId: string } | null;
}

export interface BoardHit {
  entryId: string;
  seq: number;
  kind: BoardKind;
  status: EntryStatus;
  score: number;
  snippet: string;
}

export interface TaskBrief {
  task: Task;
  contracts: BoardEntry[];
  milestones: BoardEntry[];
  openQuestions: BoardEntry[];
  artifacts: BoardEntry[];
  activeDispatch: Dispatch | null;
  pendingApprovals: Approval[];
  lastSeq: number;
}

export interface ProviderSession {
  taskId: string;
  vendor: Vendor;
  profile: string;
  workdir: string;
  nativeSessionId: string;
  lastSyncedBoardSeq: number;
  updatedAt: string;
}

export interface ConfirmDeliveryInput {
  taskId: string;
  vendor: Vendor;
  profile?: string;
  workdir: string;
  nativeSessionId: string;
  uptoSeq: number;
  // 给了就做会话归属检查：任务已有更新的派遣时抛 stale_dispatch（SPEC 8.2）
  dispatchId?: number | null;
}

export interface Approval {
  approvalId: string;
  taskId: string;
  dispatchId: number | null;
  kind: ApprovalKind;
  action: string;
  scope: string;
  status: ApprovalStatus;
  decidedBy: string | null;
  decidedVia: string | null;
  expiresAt: string;
  createdAt: string;
  decidedAt: string | null;
}

export interface RequestApprovalInput {
  taskId: string;
  dispatchId?: number | null;
  kind: ApprovalKind;
  action: string;
  scope: string;
  ttlMinutes?: number;
}

export interface Decider {
  actor: 'human' | 'agent';
  name: string;
  via: string;
}

export interface Notification {
  notifId: number;
  taskId: string;
  dispatchId: number | null;
  kind: NotificationKind;
  message: string;
  createdAt: string;
  deliveredAt: string | null;
}

export interface NotifyInput {
  taskId: string;
  dispatchId?: number | null;
  kind: NotificationKind;
  message: string;
}

// ---- 主窗口 ----

export interface ChorusWindow {
  windowId: string;
  agent: string;
  sessionId: string | null;
  /** 这个窗口的 MCP 进程 */
  pid: number;
  /** 拉起 MCP 的客户端进程；/clear 之后会话号会变，它不变 */
  hostPid: number | null;
  project: string | null;
  openedAt: string;
  closedAt: string | null;
}

export interface OpenWindowInput {
  agent: string;
  sessionId?: string | null;
  pid: number;
  hostPid?: number | null;
  project?: string | null;
}

/** 来取通知的是谁 */
export interface Reader {
  agent: string;
  windowId?: string | null;
}

export interface AuditEvent {
  id: number;
  ts: string;
  taskId: string | null;
  dispatchId: number | null;
  event: string;
  detail: unknown;
}

// ---- 交接包 ----

export interface HandoffSoftMemory {
  id: string;
  summary: string;
  content: string;
  type: string;
  project: string;
  trustScore: number;
  effectiveFrom: string;
}

export interface HandoffPersona {
  name: string;
  body: string;
}

export interface HandoffInput {
  taskId: string;
  dispatchId: number;
  vendor: Vendor;
  profile?: string;
  maxTokens?: number;
  workdir: string;
  /** 可选：自动检索到的相关工作区软记忆（与硬约束严格分离，仅 fresh 模式注入） */
  softMemories?: HandoffSoftMemory[];
  /** 可选：该厂商当前激活的人格设定（仅 fresh 模式注入） */
  persona?: HandoffPersona | null;
  /** 可以留言提问的同事；没有就不提 messages 这个字段 */
  peers?: HandoffPeer[];
}

export interface HandoffPeer {
  name: string;
  role: string;
  vendor: Vendor;
  state: string;
}

export interface HandoffPacket {
  mode: 'fresh' | 'resume';
  nativeSessionId: string | null;
  uptoSeq: number;
  includedEntryIds: string[];
  droppedEntryIds: string[];
  overCap: boolean;
  estimatedTokens: number;
  text: string;
}

// ---- worker 回报 ----

export interface ParsedReport {
  status: 'done' | 'question' | 'failed' | 'missing';
  summary: string;
  milestones: string[];
  questions: string[];
  artifacts: string[];
  needsApproval: Array<{ action: string; scope: string }>;
  /** 写给别的 worker 的提问 */
  messages: Array<{ to: string; body: string }>;
}

// ---- 适配器 ----

export interface AdapterCapabilities {
  observable: boolean;
  askable: boolean;
  approvable: boolean;
  interruptible: boolean;
  resumable: boolean;
}

export interface AdapterEvent {
  type: string;
  raw: unknown;
}

export interface AdapterRunInput {
  prompt: string;
  cwd: string;
  mode: DispatchMode;
  resumeSessionId?: string | null;
  timeoutMs: number;
  signal?: AbortSignal;
  onSpawn?: (pid: number) => void;
  onEvent?: (event: AdapterEvent) => void;
}

export type AdapterOutcome = 'completed' | 'failed' | 'timeout' | 'interrupted' | 'start_failed';

// 一次运行的用量，三家口径统一：inputTokens 含缓存命中，outputTokens 含推理
export interface TokenUsage {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  // 只有 claude 的 CLI 给费用
  costUsd: number | null;
}

export interface AdapterRunResult {
  outcome: AdapterOutcome;
  nativeSessionId: string | null;
  // 是否真的续上了 resumeSessionId 指向的原生会话
  resumed: boolean;
  finalText: string;
  exitCode: number | null;
  stderrTail: string;
  pid: number | null;
  // CLI 输出里没有用量时为 null 或缺省
  usage?: TokenUsage | null;
}

export interface AdapterOptions {
  bin?: string;
  extraArgs?: string[];
  env?: Record<string, string>;
}

export interface Adapter {
  readonly vendor: Vendor;
  readonly capabilities: AdapterCapabilities;
  isAvailable(): Promise<boolean>;
  run(input: AdapterRunInput): Promise<AdapterRunResult>;
}
