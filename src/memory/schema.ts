import { randomBytes } from 'node:crypto';

export type MemoryType = 'fact' | 'decision' | 'practice' | 'pitfall' | 'preference';
export type MemoryZone = 'private' | 'work';
export type MemoryStatus = 'active' | 'superseded' | 'disputed';
export type EvidenceLevel =
  | 'user_confirmed'
  | 'user_said'
  | 'agent_inferred'
  | 'imported'
  | 'external';
export type AgentWritableEvidenceLevel = 'user_said' | 'agent_inferred' | 'external';

export type MemoryAgentId = 'claude' | 'codex' | 'agy' | 'claude-desktop';

export const CANONICAL_AGENTS: readonly MemoryAgentId[] = [
  'claude',
  'codex',
  'agy',
  'claude-desktop',
];

export const MEMORY_TYPES: readonly MemoryType[] = [
  'fact',
  'decision',
  'practice',
  'pitfall',
  'preference',
];

export const MEMORY_ZONES: readonly MemoryZone[] = ['private', 'work'];

export const MEMORY_STATUSES: readonly MemoryStatus[] = [
  'active',
  'superseded',
  'disputed',
];

export const EVIDENCE_LEVELS: readonly EvidenceLevel[] = [
  'user_confirmed',
  'user_said',
  'agent_inferred',
  'imported',
  'external',
];

export const AGENT_WRITABLE_EVIDENCE_LEVELS: readonly AgentWritableEvidenceLevel[] = [
  'user_said',
  'agent_inferred',
  'external',
];

export const EVIDENCE_BASE_SCORE: Record<EvidenceLevel, number> = {
  user_confirmed: 100,
  user_said: 85,
  agent_inferred: 65,
  imported: 55,
  external: 35,
};

/** 兼容 mem0sys 的 claude-code 别名与 Chorus 统一的 claude 标识。 */
export function normalizeAgentName(raw: string | undefined | null): string {
  const trimmed = (raw ?? '').trim().toLowerCase();
  if (!trimmed) return 'unknown';
  if (trimmed === 'claude-code' || trimmed === 'claude_code') return 'claude';
  if (trimmed === 'antigravity') return 'agy';
  if (trimmed === 'claude_desktop') return 'claude-desktop';
  return trimmed;
}

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;

/** 校验人格/规则文件名 slug：仅允许小写字母、数字、短横线、下划线，防路径穿越。 */
export function validateSlug(slug: string, kind = '标识'): string {
  const clean = slug.trim().toLowerCase();
  if (!SLUG_RE.test(clean)) {
    throw new Error(`${kind}只能包含小写字母、数字、短横线或下划线（1-48 字符），且必须以字母或数字开头`);
  }
  return clean;
}

export interface MemoryFrontmatter {
  format_version: number;
  id: string;
  summary: string;
  type: MemoryType;
  zone: MemoryZone;
  status: MemoryStatus;
  project: string;
  tags: string[];
  author: string;
  source_agent: string;
  evidence_level: EvidenceLevel;
  confirmations: number;
  confirmed_sessions: string[];
  created_at: string;
  effective_from: string;
  superseded_at: string | null;
  superseded_by: string | null;
  superseded_reason?: string | null;
  superseded_by_agent?: string | null;
  session_pointer: string | null;
}

export interface MemoryRecord extends MemoryFrontmatter {
  content: string;
  evidence_excerpt: string;
  extra_fields?: Record<string, unknown>;
  file_path?: string;
}

export interface PersonaRecord {
  slug: string;
  name: string;
  description: string;
  body: string;
  filePath: string;
  isBuiltinDefault: boolean;
  assignedAgents: string[];
  updatedAt: string | null;
}

export interface PersonaPreset {
  slug: string;
  name: string;
  roleTag: string;
  description: string;
  recommendedFor: string;
  body: string;
}

export interface RuleRecord {
  slug: string;
  title: string;
  body: string;
  filePath: string;
  updatedAt: string | null;
}

export interface SyncTargetConfig {
  enabled: boolean;
  persona: string;
  target_path?: string | null;
  /** 是否已登记 Chorus MCP 服务，决定同步块里是否包含工具调用约定 */
  mcp?: boolean;
}

export interface MemoryConfig {
  format_version: number;
  author: string;
  language: string;
  auto_sync_cli: boolean;
  agents: Record<string, SyncTargetConfig>;
}

export interface SearchMemoriesInput {
  query: string;
  project?: string;
  zone?: MemoryZone;
  type?: MemoryType;
  include_superseded?: boolean;
  limit?: number;
}

export interface SearchMemoryHit {
  id: string;
  summary: string;
  content: string;
  type: MemoryType;
  zone: MemoryZone;
  status: MemoryStatus;
  project: string;
  tags: string[];
  evidence_level: EvidenceLevel;
  confirmations: number;
  trust_score: number;
  effective_from: string;
  created_at: string;
  score: number;
  /** 检索时：没有一条全对上，这条只对上了一部分词 */
  partial?: boolean;
  /** 检索时：后来有一条点名换掉了它，还没人把它标失效 */
  replaced_by?: { id: string; summary: string };
}

export interface MissedMemoryEvent {
  timestamp: string;
  agent: string;
  topic: string;
  reason: string;
}

export interface TopReadMemory {
  id: string;
  summary: string;
  project: string;
  reads: number;
}

export interface MemoryStats {
  total: number;
  active: number;
  superseded: number;
  disputed: number;
  todayCount: number;
  byZone: Record<MemoryZone, number>;
  byType: Record<MemoryType, number>;
  byProject: Array<{ project: string; count: number }>;
  byAgent: Array<{ agent: string; count: number }>;
  shallowChars: number;
  shallowLimit: number;
  missedTotal: number;
  recentMissed: MissedMemoryEvent[];
  topReads: TopReadMemory[];
  corruptCount: number;
}

export interface LocalTimestampParts {
  createdAt: string;
  effectiveFrom: string;
  yearMonth: string;
  stamp: string;
}

const pad2 = (value: number): string => String(value).padStart(2, '0');

/**
 * 基于同一个 Date 对象生成本地时区的创建时间、生效日期、月份目录与 ID 时间段。
 */
export function formatLocalTimestamps(date: Date = new Date()): LocalTimestampParts {
  const year = date.getFullYear();
  const month = pad2(date.getMonth() + 1);
  const day = pad2(date.getDate());
  const hours = pad2(date.getHours());
  const minutes = pad2(date.getMinutes());
  const seconds = pad2(date.getSeconds());

  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const absMinutes = Math.abs(offsetMinutes);
  const offsetHours = pad2(Math.floor(absMinutes / 60));
  const offsetRemainder = pad2(absMinutes % 60);

  return {
    createdAt: `${year}-${month}-${day}T${hours}:${minutes}:${seconds}${sign}${offsetHours}:${offsetRemainder}`,
    effectiveFrom: `${year}-${month}-${day}`,
    yearMonth: `${year}-${month}`,
    stamp: `${year}${month}${day}_${hours}${minutes}${seconds}`,
  };
}

const ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';

/**
 * 生成按时间字典序递增的记忆 ID：mem_<YYYYMMDD>_<HHmmss>_<6位随机小写字母数字>。
 */
export function generateMemoryId(date: Date = new Date()): string {
  const { stamp } = formatLocalTimestamps(date);
  const bytes = randomBytes(6);
  let suffix = '';
  for (let i = 0; i < 6; i++) {
    suffix += ID_ALPHABET[bytes[i]! % ID_ALPHABET.length];
  }
  return `mem_${stamp}_${suffix}`;
}

/**
 * 确定性、可解释的记忆信任分计算公式。
 */
export function computeTrustScore(
  record: Pick<MemoryFrontmatter, 'evidence_level' | 'confirmations' | 'effective_from' | 'status'>,
  now: Date = new Date(),
): number {
  const evidenceBase = EVIDENCE_BASE_SCORE[record.evidence_level] ?? 35;
  const confirmations = Number.isFinite(record.confirmations) ? Math.max(1, record.confirmations) : 1;
  const confirmBonus = Math.min(Math.max(0, confirmations - 1) * 8, 24);

  const parsedEffective = Date.parse(record.effective_from);
  let freshnessBonus = 10;
  if (!Number.isNaN(parsedEffective)) {
    const daysSinceEffective = Math.max(0, (now.getTime() - parsedEffective) / 86_400_000);
    freshnessBonus = Math.max(0, 10 - Math.floor(daysSinceEffective / 30));
  }

  let statusPenalty = 0;
  if (record.status === 'disputed') {
    statusPenalty = -30;
  } else if (record.status === 'superseded') {
    statusPenalty = -60;
  }

  return evidenceBase + confirmBonus + freshnessBonus + statusPenalty;
}
