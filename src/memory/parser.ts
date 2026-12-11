import YAML from 'yaml';
import {
  EVIDENCE_LEVELS,
  MEMORY_STATUSES,
  MEMORY_TYPES,
  MEMORY_ZONES,
  generateMemoryId,
  type EvidenceLevel,
  type MemoryFrontmatter,
  type MemoryRecord,
  type MemoryStatus,
  type MemoryType,
  type MemoryZone,
} from './schema.js';

const KNOWN_FRONTMATTER_KEYS = new Set<string>([
  'format_version',
  'id',
  'summary',
  'type',
  'zone',
  'status',
  'project',
  'tags',
  'author',
  'source_agent',
  'evidence_level',
  'confirmations',
  'confirmed_sessions',
  'created_at',
  'effective_from',
  'superseded_at',
  'superseded_by',
  'superseded_reason',
  'superseded_by_agent',
  'session_pointer',
]);

const EVIDENCE_HEADING_RE = /^##\s+Evidence\s*$/i;

function splitBodyAndEvidence(body: string): { content: string; evidence_excerpt: string } {
  const lines = body.split('\n');
  let headingIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (EVIDENCE_HEADING_RE.test(lines[i]!.trim())) {
      headingIdx = i;
      break;
    }
  }
  if (headingIdx < 0) {
    return { content: body.trim(), evidence_excerpt: '' };
  }
  return {
    content: lines.slice(0, headingIdx).join('\n').trim(),
    evidence_excerpt: lines.slice(headingIdx + 1).join('\n').trim(),
  };
}

function normalizeText(raw: string): string {
  const withoutBom = raw.startsWith('\uFEFF') ? raw.slice(1) : raw;
  return withoutBom.replace(/\r\n?/g, '\n');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function splitFrontmatter(raw: string): {
  frontmatter: Record<string, unknown>;
  body: string;
} {
  const normalized = normalizeText(raw);
  const match = normalized.match(/^---[ \t]*\n(?:([\s\S]*?)\n)?---[ \t]*(?:\n|$)/);
  if (!match) {
    return { frontmatter: {}, body: normalized };
  }

  const yamlText = match[1] ?? '';
  const body = normalized.slice(match[0].length);
  if (!yamlText.trim()) {
    return { frontmatter: {}, body };
  }

  const parsed: unknown = YAML.parse(yamlText);
  return {
    frontmatter: isPlainObject(parsed) ? parsed : {},
    body,
  };
}

function pickEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  fallbackVal: T,
): T {
  if (typeof value === 'string' && (allowed as readonly string[]).includes(value)) {
    return value as T;
  }
  return fallbackVal;
}

function toScalarString(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return undefined;
}

function toStringArray(value: unknown, fallbackVal: string[] = []): string[] {
  if (Array.isArray(value)) {
    return value.map((item) => String(item).trim()).filter(Boolean);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return [];
    return trimmed
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean);
  }
  return [...fallbackVal];
}

function toNullableString(value: unknown, fallbackVal: string | null): string | null {
  if (value === null) return null;
  if (value === undefined) return fallbackVal;
  const str = toScalarString(value);
  if (str === undefined) return fallbackVal;
  return str.trim() === '' ? null : str;
}

/**
 * 解析单条记忆 Markdown 文件，支持向下兼容缺失字段与未知扩展字段保留。
 */
export function parseMemoryFile(
  raw: string,
  fallback?: Partial<MemoryFrontmatter>,
): MemoryRecord {
  const { frontmatter: fm, body } = splitFrontmatter(raw);
  const { content, evidence_excerpt } = splitBodyAndEvidence(body);

  const rawVersion = fm.format_version;
  const format_version =
    typeof rawVersion === 'number' && Number.isFinite(rawVersion)
      ? rawVersion
      : (fallback?.format_version ?? 1);

  const rawId = toScalarString(fm.id)?.trim();
  const id = rawId || fallback?.id?.trim() || generateMemoryId();

  const rawSummary = toScalarString(fm.summary);
  const summary = rawSummary !== undefined ? rawSummary : (fallback?.summary ?? '');

  const fallbackType: MemoryType = pickEnum(fallback?.type, MEMORY_TYPES, 'fact');
  const type = pickEnum(fm.type, MEMORY_TYPES, fallbackType);

  const fallbackZone: MemoryZone = pickEnum(fallback?.zone, MEMORY_ZONES, 'work');
  const zone = pickEnum(fm.zone, MEMORY_ZONES, fallbackZone);

  const fallbackStatus: MemoryStatus = pickEnum(fallback?.status, MEMORY_STATUSES, 'active');
  const status = pickEnum(fm.status, MEMORY_STATUSES, fallbackStatus);

  const rawProject = toScalarString(fm.project);
  const project = rawProject !== undefined ? rawProject : (fallback?.project ?? '');

  const tags = toStringArray(fm.tags, fallback?.tags ?? []);

  const rawAuthor = toScalarString(fm.author)?.trim();
  const author = rawAuthor || fallback?.author || 'user';

  const rawSourceAgent = toScalarString(fm.source_agent)?.trim();
  const source_agent = rawSourceAgent || fallback?.source_agent || 'unknown';

  const fallbackEvidenceLevel: EvidenceLevel = pickEnum(
    fallback?.evidence_level,
    EVIDENCE_LEVELS,
    'agent_inferred',
  );
  const evidence_level = pickEnum(fm.evidence_level, EVIDENCE_LEVELS, fallbackEvidenceLevel);

  const hasConfirmations =
    fm.confirmations !== undefined &&
    fm.confirmations !== null &&
    fm.confirmations !== '' &&
    Number.isFinite(Number(fm.confirmations));
  const confirmations = hasConfirmations
    ? Math.max(1, Math.floor(Number(fm.confirmations)))
    : Math.max(1, fallback?.confirmations ?? 1);

  const confirmed_sessions = toStringArray(
    fm.confirmed_sessions,
    fallback?.confirmed_sessions ?? [],
  );

  const created_at =
    toScalarString(fm.created_at)?.trim() || fallback?.created_at || new Date().toISOString();

  const effective_from =
    toScalarString(fm.effective_from)?.trim() ||
    fallback?.effective_from ||
    created_at.slice(0, 10);

  const superseded_at = toNullableString(fm.superseded_at, fallback?.superseded_at ?? null);
  const superseded_by = toNullableString(fm.superseded_by, fallback?.superseded_by ?? null);
  const superseded_reason = toNullableString(
    fm.superseded_reason,
    fallback?.superseded_reason ?? null,
  );
  const superseded_by_agent = toNullableString(
    fm.superseded_by_agent,
    fallback?.superseded_by_agent ?? null,
  );
  const session_pointer = toNullableString(fm.session_pointer, fallback?.session_pointer ?? null);

  const extraFields: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(fm)) {
    if (!KNOWN_FRONTMATTER_KEYS.has(key)) {
      extraFields[key] = val;
    }
  }

  const record: MemoryRecord = {
    format_version,
    id,
    summary,
    type,
    zone,
    status,
    project,
    tags,
    author,
    source_agent,
    evidence_level,
    confirmations,
    confirmed_sessions,
    created_at,
    effective_from,
    superseded_at,
    superseded_by,
    superseded_reason,
    superseded_by_agent,
    session_pointer,
    content,
    evidence_excerpt,
  };

  if (Object.keys(extraFields).length > 0) {
    record.extra_fields = extraFields;
  }

  return record;
}

/**
 * 将 MemoryRecord 序列化为带 YAML frontmatter 的 Markdown 文件。
 */
export function serializeMemoryFile(record: MemoryRecord): string {
  const frontmatterObj: Record<string, unknown> = {
    format_version: record.format_version,
    id: record.id,
    summary: record.summary,
    type: record.type,
    zone: record.zone,
    status: record.status,
    project: record.project,
    tags: record.tags,
    author: record.author,
    source_agent: record.source_agent,
    evidence_level: record.evidence_level,
    confirmations: record.confirmations,
    confirmed_sessions: record.confirmed_sessions,
    created_at: record.created_at,
    effective_from: record.effective_from,
    superseded_at: record.superseded_at ?? null,
    superseded_by: record.superseded_by ?? null,
  };

  if (record.superseded_reason !== undefined && record.superseded_reason !== null) {
    frontmatterObj.superseded_reason = record.superseded_reason;
  }
  if (record.superseded_by_agent !== undefined && record.superseded_by_agent !== null) {
    frontmatterObj.superseded_by_agent = record.superseded_by_agent;
  }

  frontmatterObj.session_pointer = record.session_pointer ?? null;

  if (record.extra_fields) {
    for (const [key, value] of Object.entries(record.extra_fields)) {
      if (!KNOWN_FRONTMATTER_KEYS.has(key)) {
        frontmatterObj[key] = value;
      }
    }
  }

  const yamlText = YAML.stringify(frontmatterObj, { lineWidth: 0 }).trimEnd();
  const parts: string[] = ['---', yamlText, '---'];

  const body = normalizeText(record.content).trim();
  const evidence = normalizeText(record.evidence_excerpt).trim();
  if (body) {
    parts.push('', body);
  }
  parts.push('', '## Evidence');
  if (evidence) {
    parts.push('', evidence);
  }

  return `${parts.join('\n')}\n`;
}

/**
 * 解析人格或规则 Markdown 文件，提取可选 YAML frontmatter 与正文。
 */
export function parsePersonaFile(raw: string): {
  frontmatter: Record<string, unknown>;
  body: string;
} {
  const { frontmatter, body } = splitFrontmatter(raw);
  return {
    frontmatter,
    body: body.trim(),
  };
}

/**
 * 序列化人格 Markdown 文件，保留可读的 YAML frontmatter。
 */
export function serializePersonaFile(params: {
  name: string;
  description?: string;
  body: string;
  extra?: Record<string, unknown>;
}): string {
  const fm: Record<string, unknown> = {
    name: params.name.trim(),
    description: (params.description ?? '').trim(),
  };
  if (params.extra) {
    for (const [k, v] of Object.entries(params.extra)) {
      if (k !== 'name' && k !== 'description') {
        fm[k] = v;
      }
    }
  }
  const yamlText = YAML.stringify(fm, { lineWidth: 0 }).trimEnd();
  const cleanBody = normalizeText(params.body).trim();
  return `---\n${yamlText}\n---\n\n${cleanBody}\n`;
}
