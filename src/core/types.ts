// Chorus 共享类型。契约见 SPEC.md；改这里之前先改 SPEC。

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
  | 'approval_forbidden';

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
}

export interface DispatchReport {
  outcome: 'succeeded' | 'failed';
  summary?: string | null;
  error?: string | null;
  nativeSessionId?: string | null;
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
}

export interface PostEntryInput {
  taskId: string;
  kind: BoardKind;
  body: string;
  refs?: string[];
  author: string;
  dispatchId?: number | null;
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
