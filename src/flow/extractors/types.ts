import type { TokenUsage, Vendor } from '../../core/types.js';
import type { FlowNodeStatus } from '../types.js';

export interface NativeTurn {
  id: string;
  at: number;
  kind: 'human' | 'agent';
  text: string;
}

export interface FileEdit {
  /** A tool request or backup alone does not establish a successful write. */
  unconfirmed?: boolean;
  callId?: string;
  branch?: string;
  path: string;
  at: number;
  insertions: number;
  deletions: number;
  kind: 'code_file' | 'doc_artifact';
  turnId?: string;
}

export interface AgentSpawn {
  id: string;
  agentId?: string;
  turnId?: string;
  at: number;
  finishAt?: number;
  absorbAt?: number;
  durationMs?: number;
  description?: string;
  role?: string;
  agentType?: string;
  model?: string;
  depth?: number;
  requestShape?: 'foreground' | 'background';
  groupTag?: string;
  status?: FlowNodeStatus;
  tokens?: number;
  returnChars?: number;
  result?: string;
  toolStats?: Record<string, unknown>;
}

export interface AgentMessage {
  from: string;
  to: string;
  at: number;
  text: string;
  turnId?: string;
  isReturn?: boolean;
  evidence: string;
}

export interface ChorusAnchor {
  at: number;
  turnId?: string;
  tool: string;
  taskId?: string;
  dispatchId?: number;
  memoryIds: string[];
}

export interface NativeSession {
  /** Only writes observed in this repository. The transcript belongs to another project. */
  editsOnly?: boolean;
  /** Present for client-reported summaries without a local transcript. */
  client?: string;
  id: string;
  vendor: Vendor;
  sourcePath: string;
  cwd?: string;
  workspacePaths: string[];
  startedAt: number;
  lastAt: number;
  finishedAt?: number;
  status?: FlowNodeStatus;
  model?: string;
  effort?: string;
  branch?: string;
  commitSha?: string;
  parentId?: string;
  forkedFromId?: string;
  depth?: number;
  role?: string;
  agentPath?: string;
  threadSource?: string;
  usage: TokenUsage | null;
  turns: NativeTurn[];
  edits: FileEdit[];
  spawns: AgentSpawn[];
  messages: AgentMessage[];
  anchors: ChorusAnchor[];
  finalText?: string;
  finalChars?: number;
}
