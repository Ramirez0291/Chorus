import fs from 'node:fs';
import path from 'node:path';
import {
  createDefaultMemoryConfig,
  loadPersonaBody,
  loadRulesBody,
  normalizeAgentsMap,
  personaNameOf,
  readMemoryConfig,
} from './config.js';
import { clashesWith, conflictsIn, copiesIn, outdatedBy, pairKey, repeats, type Conflict, type Note } from './compare.js';
import { withFileLock, writeFileAtomic } from './fs-safe.js';
import { IndexDb } from './index-db.js';
import {
  parseMemoryFile,
  parsePersonaFile,
  serializeMemoryFile,
  serializePersonaFile,
} from './parser.js';
import {
  assertSafeWritePath,
  getMemoryFilePath,
  getMemoryPaths,
  resolveMemoryHome,
  type MemoryPaths,
} from './paths.js';
import { DEFAULT_PERSONA_BODY, findPersonaPreset, PERSONA_PRESETS } from './presets.js';
import { pickRelevant, type Topic } from './relevance.js';
import {
  computeTrustScore,
  EVIDENCE_BASE_SCORE,
  formatLocalTimestamps,
  generateMemoryId,
  normalizeAgentName,
  validateSlug,
  type EvidenceLevel,
  type MemoryConfig,
  type MemoryRecord,
  type MemoryStats,
  type MemoryStatus,
  type MemoryType,
  type MemoryZone,
  type MissedMemoryEvent,
  type PersonaPreset,
  type PersonaRecord,
  type RuleRecord,
  type SearchMemoriesInput,
  type SearchMemoryHit,
  type SyncTargetConfig,
} from './schema.js';
import { assertNoSecrets } from './secret-guard.js';
import { buildShallowSnapshot, isCurrentShallowSnapshot, SHALLOW_MAX_CHARS } from './shallow.js';
import {
  previewCliInstructions,
  syncCliInstructions,
  upgradeSyncedShallowSnapshot,
  type AgentSyncPreview,
  type SyncAgentResult,
  type SyncCliOptions,
} from './sync-instructions.js';
import { frequent, readTidy, suggest, tidyDay, type Suggestion, type TidyState } from './tidy.js';

export interface MemoryStoreOptions {
  /** 显式记忆目录（优先） */
  memoryDir?: string;
  /** Chorus 数据根目录，记忆默认落在 <chorusHome>/memory */
  chorusHome?: string;
  /** 覆盖 memory-config.json 的 auto_sync_cli */
  autoSyncCli?: boolean;
  /** 覆盖各 Agent 指令文件的目标路径（测试与开发用） */
  syncTargets?: Record<string, string | null>;
}

export interface WriteMemoryInput {
  id?: string;
  summary: string;
  content: string;
  type: MemoryType;
  zone?: MemoryZone;
  project?: string;
  tags?: string[];
  author?: string;
  source_agent?: string;
  evidence_level?: EvidenceLevel;
  evidence_excerpt: string;
  confirmations?: number;
  confirmed_sessions?: string[];
  created_at?: string;
  effective_from?: string;
  status?: MemoryStatus;
  session_pointer?: string | null;
  extra_fields?: Record<string, unknown>;
  /** 谁在哪个会话里写的，如 claude:<会话号>。同一个会话说几遍都只算一次 */
  session?: string;
  /** 导入用：原样落盘，不和已有的条目合并 */
  asIs?: boolean;
  now?: Date;
  skipSync?: boolean;
}

export interface WriteResult {
  record: MemoryRecord;
  /** confirmed：已经有同样的一条，给它加了一次确认；unchanged：有同样的一条，但这次不该动它 */
  outcome: 'created' | 'confirmed' | 'unchanged';
  /** 写的人该知道的事：为什么没动它；或者这句话以前标过失效 */
  note?: string;
  /** 新写的这条跟哪几条旧的说法相反 */
  conflicts?: Conflict<Note>[];
}

export interface TidyRun {
  /** 一字不差、已经合并的：留下哪条，收掉哪几条 */
  merged: { kept: SearchMemoryHit; gone: SearchMemoryHit[] }[];
}

export interface UpdateMemoryPatch {
  summary?: string;
  content?: string;
  type?: MemoryType;
  zone?: MemoryZone;
  project?: string;
  tags?: string[];
  evidence_level?: EvidenceLevel;
  evidence_excerpt?: string;
  confirmations?: number;
  confirmed_sessions?: string[];
  effective_from?: string;
  status?: MemoryStatus;
  superseded_at?: string | null;
  superseded_by?: string | null;
  superseded_reason?: string | null;
  superseded_by_agent?: string | null;
}

export interface DeprecateMemoryInput {
  id: string;
  reason: string;
  supersededBy?: string;
  effectiveEndDate?: string;
  actorAgent?: string;
  /** Agent 通过 MCP 调用时为 true：禁止 Agent 把本人确认的记忆标失效 */
  isAgentCall?: boolean;
}

export interface RecordMissedInput {
  topic: string;
  reason?: string;
  agent?: string;
  now?: Date;
}

export interface SearchOptions {
  recordRead?: boolean;
  agent?: string;
  now?: Date;
}

export interface ListMemoriesFilter {
  zone?: MemoryZone;
  status?: MemoryStatus;
  project?: string;
  type?: MemoryType;
  todayOnly?: boolean;
  now?: Date;
}

export interface SavePersonaInput {
  slug: string;
  name?: string;
  description?: string;
  body: string;
  skipSync?: boolean;
}

export interface AgentBindingPatch {
  enabled?: boolean;
  persona?: string;
  target_path?: string | null;
  mcp?: boolean;
}

export interface BootstrapPayload {
  agent: string;
  personaName: string;
  personaBody: string;
  rulesBody: string;
  shallow: string;
}

const DEFAULT_PERSONA_CONTENT = serializePersonaFile({
  name: '通用务实协作助手',
  description: '直接、诚实、可验证的默认日常协作人格',
  body: DEFAULT_PERSONA_BODY,
});

interface MemoryFileStat {
  filePath: string;
  zone: MemoryZone;
  mtimeMs: number;
}

function listMarkdownFiles(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) {
    return out;
  }
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) {
      continue;
    }
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      listMarkdownFiles(fullPath, out);
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      out.push(fullPath);
    }
  }
  return out;
}

function dropUndefined<T extends object>(patch: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(patch).filter(([, value]) => value !== undefined),
  ) as Partial<T>;
}

const TIDY_TRIES = 3;
const EXCERPT_MAX = 2000;

const joined = (a: string[], b: string[]) => [...new Set([...a, ...b])];

/** 每次的原话接在后面；太长了就不再加 */
function addQuote(quotes: string, quote: string, max = EXCERPT_MAX): string {
  if (quotes.includes(quote)) return quotes;
  const both = [quotes, quote].filter(Boolean).join('\n\n');
  return both.length <= max ? both : quotes;
}

/** 一字不差的另一条并进来：确认次数加在一起 */
function absorb(best: MemoryRecord, copy: MemoryRecord): MemoryRecord {
  const sessions = [copy.session_pointer, ...copy.confirmed_sessions].filter((x): x is string => Boolean(x) && x !== best.session_pointer);
  return {
    ...best,
    confirmations: Math.max(1, best.confirmations) + Math.max(1, copy.confirmations),
    confirmed_sessions: joined(best.confirmed_sessions, sessions),
    evidence_excerpt: addQuote(best.evidence_excerpt, copy.evidence_excerpt),
    tags: joined(best.tags, copy.tags),
  };
}

/** 已有的条目又被说了一遍：返回加过确认的条目；不该动它就返回原因 */
function reaffirm(existing: MemoryRecord, input: WriteMemoryInput): MemoryRecord | string {
  const level = input.evidence_level ?? 'agent_inferred';
  if (existing.evidence_level === 'user_confirmed' && level !== 'user_confirmed') return '这条是本人确认过的，只有本人能改';
  if (level === 'external' && existing.evidence_level !== 'external') return '外部来源的说法不算一次确认';

  const stronger = EVIDENCE_BASE_SCORE[level] > EVIDENCE_BASE_SCORE[existing.evidence_level];
  const again = input.session !== undefined
    && [existing.session_pointer, ...existing.confirmed_sessions].includes(input.session);
  if (again && !stronger) return '这个会话里已经记过一次，不重复计数';

  return {
    ...existing,
    evidence_level: stronger ? level : existing.evidence_level,
    evidence_excerpt: addQuote(existing.evidence_excerpt, input.evidence_excerpt.trim(), stronger ? Infinity : EXCERPT_MAX),
    status: level === 'user_confirmed' ? 'active' : existing.status,
    confirmations: Math.max(1, existing.confirmations) + (again ? 0 : 1),
    confirmed_sessions: input.session && !again ? [...existing.confirmed_sessions, input.session] : existing.confirmed_sessions,
    tags: joined(existing.tags, (input.tags ?? []).map((t) => t.trim()).filter(Boolean)),
  };
}

function readJsonLines<T>(filePath: string): T[] {
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, 'utf8');
  const items: T[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      items.push(JSON.parse(trimmed) as T);
    } catch {
      // 忽略残缺日志行
    }
  }
  return items;
}

export class MemoryStore {
  readonly homeDir: string;
  readonly chorusHome?: string;
  readonly paths: MemoryPaths;
  private readonly options: MemoryStoreOptions;
  private db: IndexDb | null = null;
  private homeReady = false;
  private readonly loggedCorrupt = new Set<string>();

  constructor(options: MemoryStoreOptions = {}) {
    this.options = options;
    this.chorusHome = options.chorusHome ? path.resolve(options.chorusHome) : undefined;
    this.homeDir = resolveMemoryHome({
      memoryDir: options.memoryDir,
      chorusHome: options.chorusHome,
    });
    this.paths = getMemoryPaths(this.homeDir);
  }

  // ---------- 基础设施 ----------

  private withLock<T>(fn: () => T): T {
    return withFileLock(this.paths.lockPath, fn);
  }

  private ensureHome(): void {
    if (this.homeReady) {
      return;
    }
    assertSafeWritePath(this.homeDir);
    for (const dir of [
      this.paths.privateDir,
      this.paths.workDir,
      this.paths.personasDir,
      this.paths.rulesDir,
      this.paths.logsDir,
      this.paths.reportsDailyDir,
      this.paths.reportsMonthlyDir,
      this.paths.indexDir,
    ]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    if (!fs.existsSync(this.paths.configPath)) {
      writeFileAtomic(
        this.paths.configPath,
        JSON.stringify(createDefaultMemoryConfig(), null, 2) + '\n',
      );
    }
    const defaultPersonaPath = path.join(this.paths.personasDir, 'default.md');
    if (!fs.existsSync(defaultPersonaPath)) {
      writeFileAtomic(defaultPersonaPath, DEFAULT_PERSONA_CONTENT);
    }
    this.homeReady = true;
  }

  private appendLog(logPath: string, entry: object): void {
    fs.mkdirSync(this.paths.logsDir, { recursive: true });
    fs.appendFileSync(logPath, JSON.stringify(entry) + '\n', 'utf8');
  }

  private openDb(): IndexDb {
    const dbExists = fs.existsSync(this.paths.indexDbPath);
    if (this.db && dbExists) {
      return this.db;
    }
    this.db?.close();
    this.db = null;
    try {
      this.db = new IndexDb(this.paths.indexDbPath);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.appendLog(this.paths.corruptLogPath, {
        timestamp: formatLocalTimestamps().createdAt,
        filePath: this.paths.indexDbPath,
        reason,
      });
      for (const suffix of ['', '-wal', '-shm']) {
        fs.rmSync(`${this.paths.indexDbPath}${suffix}`, { force: true });
      }
      this.db = new IndexDb(this.paths.indexDbPath);
    }
    return this.db;
  }

  private listMemoryFiles(): MemoryFileStat[] {
    const result: MemoryFileStat[] = [];
    for (const [zone, dir] of [
      ['private', this.paths.privateDir],
      ['work', this.paths.workDir],
    ] as const) {
      for (const filePath of listMarkdownFiles(dir)) {
        result.push({ filePath, zone, mtimeMs: fs.statSync(filePath).mtimeMs });
      }
    }
    return result;
  }

  private readRecord(file: MemoryFileStat): MemoryRecord | null {
    try {
      const record = parseMemoryFile(fs.readFileSync(file.filePath, 'utf8'), {
        id: path.basename(file.filePath, '.md'),
        zone: file.zone,
      });
      record.file_path = file.filePath;
      return record;
    } catch (err) {
      const key = `${file.filePath}:${file.mtimeMs}`;
      if (!this.loggedCorrupt.has(key)) {
        this.loggedCorrupt.add(key);
        this.appendLog(this.paths.corruptLogPath, {
          timestamp: formatLocalTimestamps().createdAt,
          filePath: file.filePath,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
      return null;
    }
  }

  private readRecordAt(filePath: string): MemoryRecord | null {
    const zone: MemoryZone = filePath.startsWith(this.paths.privateDir) ? 'private' : 'work';
    return this.readRecord({ filePath, zone, mtimeMs: fs.statSync(filePath).mtimeMs });
  }

  private readIndexed(db: IndexDb, id: string): MemoryRecord | null {
    const filePath = db.getFilePath(id);
    return filePath ? this.readRecordAt(filePath) : null;
  }

  private reconcile(db: IndexDb): boolean {
    const indexed = db.getIndexedFiles();
    const seen = new Set<string>();
    let changed = false;

    for (const file of this.listMemoryFiles()) {
      seen.add(file.filePath);
      const prev = indexed.get(file.filePath);
      if (prev && prev.mtimeMs === file.mtimeMs) {
        continue;
      }
      const record = this.readRecord(file);
      if (prev && prev.id !== record?.id) {
        db.removeMemory(prev.id);
        changed = true;
      }
      if (record) {
        db.upsertMemory(record, file.filePath, file.mtimeMs);
        changed = true;
      }
    }

    for (const [filePath, entry] of indexed) {
      if (!seen.has(filePath)) {
        db.removeMemory(entry.id);
        changed = true;
      }
    }
    return changed;
  }

  private readShallowFile(): string | undefined {
    return fs.existsSync(this.paths.shallowPath)
      ? fs.readFileSync(this.paths.shallowPath, 'utf8')
      : undefined;
  }

  private refreshShallowFromDb(db: IndexDb, now: Date, existing = this.readShallowFile()): string {
    const { used, agreed } = this.tidyState();
    const next = buildShallowSnapshot(db.listShallowItems(), existing, now, { used, agreed: new Set(agreed) });
    if (next !== existing) {
      writeFileAtomic(this.paths.shallowPath, next);
    }
    return next;
  }

  private prepare(now: Date): IndexDb {
    this.ensureHome();
    const db = this.openDb();
    const changed = this.reconcile(db);
    const shallow = this.readShallowFile();
    if (changed || !isCurrentShallowSnapshot(shallow)) {
      this.refreshShallowFromDb(db, now, shallow);
    }
    return db;
  }

  private refreshDerived(record: MemoryRecord, filePath: string, now: Date): void {
    try {
      const db = this.openDb();
      db.upsertMemory(record, filePath, fs.statSync(filePath).mtimeMs);
      this.refreshShallowFromDb(db, now);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[chorus memory] 记忆已写入，索引或浅层快照刷新失败，下次操作会自动对账: ${msg}`);
    }
  }

  private autoSync(): void {
    if (!(this.options.autoSyncCli ?? this.readConfig().auto_sync_cli)) {
      return;
    }
    try {
      this.syncInstructions();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[chorus memory] 同步 CLI 指令文件失败，可稍后运行 chorus sync: ${msg}`);
    }
  }

  // ---------- 记忆核心接口 ----------

  init(): void {
    this.withLock(() => {
      this.prepare(new Date());
    });
  }

  readConfig(): MemoryConfig {
    return readMemoryConfig(this.paths.configPath);
  }

  saveConfig(config: MemoryConfig): void {
    this.withLock(() => {
      this.ensureHome();
      const normalized: MemoryConfig = {
        ...config,
        agents: normalizeAgentsMap(config.agents),
      };
      writeFileAtomic(this.paths.configPath, JSON.stringify(normalized, null, 2) + '\n');
    });
  }

  updateConfig(patch: Partial<Pick<MemoryConfig, 'author' | 'language' | 'auto_sync_cli'>>): MemoryConfig {
    const next = this.withLock(() => {
      this.ensureHome();
      const cur = this.readConfig();
      const updated: MemoryConfig = {
        ...cur,
        ...dropUndefined(patch),
      };
      writeFileAtomic(this.paths.configPath, JSON.stringify(updated, null, 2) + '\n');
      return updated;
    });
    return next;
  }

  rebuildIndex(now: Date = new Date()): number {
    return this.withLock(() => {
      this.ensureHome();
      const db = this.openDb();
      db.clear();
      this.reconcile(db);
      this.refreshShallowFromDb(db, now);
      return db.count();
    });
  }

  refreshShallow(now: Date = new Date()): string {
    const snap = this.withLock(() => this.refreshShallowFromDb(this.prepare(now), now));
    this.autoSync();
    return snap;
  }

  readShallow(): string {
    return this.withLock(() => {
      this.prepare(new Date());
      return this.readShallowFile() ?? '';
    });
  }

  upgradeWorkerInstructions(agent: string): void {
    upgradeSyncedShallowSnapshot(this.paths, agent, () => this.readShallow(), this.options.syncTargets);
  }

  syncInstructions(options?: SyncCliOptions): SyncAgentResult[] {
    this.init();
    return syncCliInstructions(this.homeDir, {
      ...options,
      targets: options?.targets ?? this.options.syncTargets,
    });
  }

  previewSync(options?: Pick<SyncCliOptions, 'targets' | 'agents'>): AgentSyncPreview[] {
    this.init();
    return previewCliInstructions(
      this.homeDir,
      {
        ...options,
        targets: options?.targets ?? this.options.syncTargets,
      },
      this.chorusHome,
    );
  }

  writeMemory(input: WriteMemoryInput): MemoryRecord {
    return this.remember(input).record;
  }

  /** 写入一条记忆。已经有同样的一条，就给它加一次确认，不新建。 */
  remember(input: WriteMemoryInput): WriteResult {
    assertNoSecrets({
      summary: input.summary,
      content: input.content,
      evidence_excerpt: input.evidence_excerpt,
      project: input.project,
      tags: input.tags,
      author: input.author,
      extra_fields: input.extra_fields,
    });

    const now = input.now ?? new Date();
    const result = this.withLock((): WriteResult => {
      const db = this.prepare(now);
      const ts = formatLocalTimestamps(now);
      const zone = input.zone ?? 'work';
      const said = { zone, project: input.project ?? '', summary: input.summary, content: input.content };
      const others = input.asIs ? [] : db.listAll(now);
      const twins = others.filter((m) => repeats(said, m));
      const recordOf = (m: SearchMemoryHit | undefined) => (m ? this.readIndexed(db, m.id) : null);
      const existing = recordOf(twins.find((m) => m.status !== 'superseded'));
      if (existing) {
        const next = reaffirm(existing, input);
        if (typeof next === 'string') return { record: existing, outcome: 'unchanged', note: next };
        this.saveRecord(next, existing.file_path!, now);
        return { record: next, outcome: 'confirmed' };
      }
      const retired = recordOf(twins[0]);

      const id = input.id?.trim() || generateMemoryId(now);
      const effectiveFrom = input.effective_from ?? ts.effectiveFrom;
      const yearMonth = /^\d{4}-\d{2}/.test(effectiveFrom)
        ? effectiveFrom.slice(0, 7)
        : ts.yearMonth;

      const record: MemoryRecord = {
        format_version: 1,
        id,
        summary: input.summary.trim(),
        type: input.type,
        zone,
        status: input.status ?? 'active',
        project: input.project?.trim() ?? '',
        tags: (input.tags ?? []).map((t) => t.trim()).filter(Boolean),
        author: input.author?.trim() || this.readConfig().author,
        source_agent: normalizeAgentName(input.source_agent),
        evidence_level: input.evidence_level ?? 'agent_inferred',
        confirmations: input.confirmations ?? 1,
        confirmed_sessions: input.confirmed_sessions ?? [],
        created_at: input.created_at ?? ts.createdAt,
        effective_from: effectiveFrom,
        superseded_at: null,
        superseded_by: null,
        superseded_reason: null,
        superseded_by_agent: null,
        session_pointer: input.session_pointer ?? input.session ?? null,
        content: input.content.trim(),
        evidence_excerpt: input.evidence_excerpt.trim(),
        extra_fields: input.extra_fields,
      };

      this.saveRecord(record, getMemoryFilePath(this.homeDir, zone, yearMonth, id), now);
      return {
        record,
        outcome: 'created',
        ...(retired ? { note: `同样的话 ${retired.superseded_at ?? '以前'} 标过失效（${retired.superseded_reason ?? '没写原因'}）` } : {}),
        conflicts: clashesWith<Note>(record, others.filter((m) => m.status !== 'superseded')),
      };
    });

    if (!input.skipSync && result.outcome !== 'unchanged') {
      this.autoSync();
    }
    return result;
  }

  private saveRecord(record: MemoryRecord, filePath: string, now: Date): void {
    writeFileAtomic(filePath, serializeMemoryFile(record));
    record.file_path = filePath;
    this.refreshDerived(record, filePath, now);
  }

  private modifyMemory(
    id: string,
    now: Date,
    change: (existing: MemoryRecord) => MemoryRecord,
  ): MemoryRecord {
    const updated = this.withLock(() => {
      const db = this.prepare(now);
      const currentPath = db.getFilePath(id);
      const existing = this.readIndexed(db, id);
      if (!currentPath || !existing) {
        throw new Error(`未找到记忆条目: ${id}`);
      }

      const next = change(existing);
      assertNoSecrets({
        summary: next.summary,
        content: next.content,
        evidence_excerpt: next.evidence_excerpt,
        project: next.project,
        tags: next.tags,
        author: next.author,
        superseded_reason: next.superseded_reason,
        extra_fields: next.extra_fields,
      });

      let nextPath = currentPath;
      if (next.zone !== existing.zone) {
        const yearMonth = /^\d{4}-\d{2}/.test(next.effective_from)
          ? next.effective_from.slice(0, 7)
          : formatLocalTimestamps(now).yearMonth;
        nextPath = getMemoryFilePath(this.homeDir, next.zone, yearMonth, next.id);
      }
      this.saveRecord(next, nextPath, now);
      if (nextPath !== currentPath) {
        fs.unlinkSync(currentPath);
      }
      return next;
    });

    this.autoSync();
    return updated;
  }

  getMemory(id: string): MemoryRecord | null {
    return this.withLock(() => this.readIndexed(this.prepare(new Date()), id));
  }

  listMemories(filter: ListMemoriesFilter = {}): MemoryRecord[] {
    const todayPrefix = filter.todayOnly
      ? formatLocalTimestamps(filter.now ?? new Date()).effectiveFrom
      : null;
    return this.listMemoryFiles()
      .map((file) => this.readRecord(file))
      .filter((record): record is MemoryRecord => record !== null)
      .filter((record) => {
        if (filter.zone && record.zone !== filter.zone) return false;
        if (filter.status && record.status !== filter.status) return false;
        if (filter.project !== undefined && filter.project !== '' && record.project !== filter.project)
          return false;
        if (filter.type && record.type !== filter.type) return false;
        if (todayPrefix && !record.created_at.startsWith(todayPrefix)) return false;
        return true;
      })
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
  }

  updateMemory(id: string, patch: UpdateMemoryPatch, now: Date = new Date()): MemoryRecord {
    const defined = dropUndefined(patch);
    return this.modifyMemory(id, now, (existing) => ({
      ...existing,
      ...defined,
      summary: (defined.summary ?? existing.summary).trim(),
      content: (defined.content ?? existing.content).trim(),
      evidence_excerpt: (defined.evidence_excerpt ?? existing.evidence_excerpt).trim(),
      project: (defined.project ?? existing.project).trim(),
      tags: (defined.tags ?? existing.tags).map((t) => t.trim()).filter(Boolean),
    }));
  }

  /** 本人确认：升级为 user_confirmed（信任基础分 100），若原为 disputed 一并恢复 active。 */
  confirmMemory(id: string, now: Date = new Date()): MemoryRecord {
    return this.modifyMemory(id, now, (existing) => ({
      ...existing,
      evidence_level: 'user_confirmed',
      status: existing.status === 'disputed' ? 'active' : existing.status,
    }));
  }

  moveZone(id: string, targetZone: MemoryZone, now: Date = new Date()): MemoryRecord {
    return this.modifyMemory(id, now, (existing) => ({ ...existing, zone: targetZone }));
  }

  deprecateMemory(input: DeprecateMemoryInput, now: Date = new Date()): MemoryRecord {
    return this.modifyMemory(input.id, now, (existing) => {
      if (input.isAgentCall && existing.evidence_level === 'user_confirmed') {
        throw new Error(
          `权限拒绝：记忆 "${input.id}" 为本人确认（user_confirmed），Agent 无权通过工具将其标为失效。`,
        );
      }
      return {
        ...existing,
        status: 'superseded',
        superseded_at: input.effectiveEndDate ?? formatLocalTimestamps(now).effectiveFrom,
        superseded_by: input.supersededBy ?? null,
        superseded_reason: input.reason.trim(),
        superseded_by_agent: input.actorAgent?.trim() ? normalizeAgentName(input.actorAgent) : null,
      };
    });
  }

  restoreMemory(id: string, now: Date = new Date()): MemoryRecord {
    return this.modifyMemory(id, now, (existing) => ({
      ...existing,
      status: 'active',
      superseded_at: null,
      superseded_by: null,
      superseded_reason: null,
      superseded_by_agent: null,
    }));
  }

  markDisputed(id: string, reason?: string, now: Date = new Date()): MemoryRecord {
    return this.modifyMemory(id, now, (existing) => ({
      ...existing,
      status: 'disputed',
      superseded_reason: reason?.trim() || existing.superseded_reason || null,
    }));
  }

  /** 仅限人类在界面或 CLI 显式物理删除单条记忆。 */
  deleteMemory(id: string, now: Date = new Date()): boolean {
    const deleted = this.withLock(() => {
      const db = this.prepare(now);
      const currentPath = db.getFilePath(id);
      if (!currentPath || !fs.existsSync(currentPath)) {
        return false;
      }
      assertSafeWritePath(currentPath);
      fs.unlinkSync(currentPath);
      db.removeMemory(id);
      this.refreshShallowFromDb(db, now);
      return true;
    });
    if (deleted) {
      this.autoSync();
    }
    return deleted;
  }

  recordMissed(input: RecordMissedInput): MissedMemoryEvent {
    assertNoSecrets({ topic: input.topic, reason: input.reason });
    this.ensureHome();
    const event: MissedMemoryEvent = {
      timestamp: formatLocalTimestamps(input.now ?? new Date()).createdAt,
      agent: normalizeAgentName(input.agent),
      topic: input.topic.trim(),
      reason: (input.reason ?? '').trim(),
    };
    this.appendLog(this.paths.missedLogPath, event);
    return event;
  }

  searchMemories(input: SearchMemoriesInput, options: SearchOptions = {}): SearchMemoryHit[] {
    const now = options.now ?? new Date();
    const { hits, all } = this.withLock(() => {
      const db = this.prepare(now);
      const found = db.search(input, now);
      return { hits: found, all: found.length ? db.listAll(now) : [] };
    });
    if (options.recordRead !== false) this.logReads(options.agent, hits, now);
    const newer = new Map(this.conflictsAmong(all).filter((c) => c.doubt === null).map((c) => [c.use.id, c.quit]));
    return hits.map((hit) => {
      const by = newer.get(hit.id);
      return by ? { ...hit, replaced_by: { id: by.id, summary: by.summary } } : hit;
    });
  }

  private conflictsAmong(notes: SearchMemoryHit[]): Conflict<SearchMemoryHit>[] {
    return conflictsIn(notes.filter((m) => m.status !== 'superseded'), new Set(this.tidyState().agreed));
  }

  private logReads(agent: string | undefined, hits: SearchMemoryHit[], now: Date): void {
    if (hits.length === 0) return;
    this.appendLog(this.paths.readsLogPath, {
      timestamp: formatLocalTimestamps(now).createdAt,
      agent: normalizeAgentName(agent),
      ids: hits.map((hit) => hit.id),
    });
  }

  /** 交接包要带的软记忆：只从工作区里挑，私人区和外部来源的不参与；不相关就一条不带。 */
  findRelevantWorkMemories(topic: Topic, limit = 5, options: SearchOptions = {}): SearchMemoryHit[] {
    if (!fs.existsSync(this.paths.workDir)) {
      return [];
    }
    const now = options.now ?? new Date();
    const work = this.withLock(() => this.prepare(now).listAll(now))
      .filter((m) => m.zone === 'work' && m.status === 'active' && m.evidence_level !== 'external');
    const outdated = outdatedBy(this.conflictsAmong(work));
    const hits = pickRelevant(topic, work.filter((m) => !outdated.has(m)), limit);
    if (options.recordRead !== false) this.logReads(options.agent ?? 'chorus-handoff', hits, now);
    return hits;
  }

  getBootstrapPayload(agentName: string): BootstrapPayload {
    const canonical = normalizeAgentName(agentName);
    const shallow = this.readShallow();
    const config = this.readConfig();
    const personaName = personaNameOf(config.agents[canonical] ?? config.agents[agentName]);
    return {
      agent: canonical,
      personaName,
      personaBody: loadPersonaBody(this.paths.personasDir, personaName),
      rulesBody: loadRulesBody(this.paths.rulesDir),
      shallow,
    };
  }

  // ---------- 每天整理（规则见 tidy.ts） ----------

  tidyState(): TidyState {
    return readTidy(this.paths.tidyPath);
  }

  changeTidy(change: (state: TidyState) => TidyState): void {
    this.withLock(() => this.saveTidy(change(this.tidyState())));
  }

  private saveTidy(state: TidyState): void {
    writeFileAtomic(this.paths.tidyPath, JSON.stringify(state, null, 2) + '\n');
  }

  /** 合并一字不差的条目，更新常用条目和快照。dryRun 只看不动 */
  tidy({ now = new Date(), dryRun = false }: { now?: Date; dryRun?: boolean } = {}): TidyRun {
    const run = this.withLock(() => this.runTidy(now, dryRun));
    if (!dryRun) this.autoSync();
    return run;
  }

  /** 今天还没整理过就整理一次。做不成不连累调用方：记下原因等人看，一天最多试 3 次 */
  tidyIfDue(now: Date = new Date()): TidyRun | null {
    const today = tidyDay(now);
    const due = () => {
      const { day, failed } = this.tidyState();
      return day !== today && !(failed?.day === today && failed.times >= TIDY_TRIES);
    };
    if (!fs.existsSync(this.paths.workDir) || !due()) return null;
    try {
      // 几个窗口同时开工，拿到锁再看一次，别各整理一遍
      const run = this.withLock(() => (due() ? this.runTidy(now, false) : null));
      if (run) this.autoSync();
      return run;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      console.error(`[chorus memory] 每天整理没做成: ${reason}`);
      try {
        this.changeTidy((s) => ({ ...s, failed: { day: today, times: (s.failed?.day === today ? s.failed.times : 0) + 1, reason } }));
      } catch {
        // 连状态都写不进，只剩上面那行日志
      }
      return null;
    }
  }

  private runTidy(now: Date, dryRun: boolean): TidyRun {
    const db = this.prepare(now);
    const state = this.tidyState();
    const all = db.listAll(now);
    const agreed = new Set(state.agreed);
    const merged = copiesIn(all.filter((m) => m.status === 'active'))
      .map(([kept, ...copies]) => ({
        kept: kept!,
        gone: copies.filter((m) => m.evidence_level !== 'user_confirmed' && !agreed.has(pairKey(kept!, m))),
      }))
      .filter((g) => g.gone.length > 0);
    if (dryRun) return { merged };

    const save = (record: MemoryRecord) => {
      writeFileAtomic(record.file_path!, serializeMemoryFile(record));
      db.upsertMemory(record, record.file_path!, fs.statSync(record.file_path!).mtimeMs);
    };
    for (const { kept, gone } of merged) {
      const best = this.readIndexed(db, kept.id);
      const copies = gone.flatMap((m) => this.readIndexed(db, m.id) ?? []);
      if (!best) continue;
      // 先收掉多余的，再加确认次数：中途断了顶多少算几次，不会多算
      for (const copy of copies) {
        save({
          ...copy,
          status: 'superseded',
          superseded_at: formatLocalTimestamps(now).effectiveFrom,
          superseded_by: kept.id,
          superseded_reason: '和留下的那条一字不差，每天整理时合并',
          superseded_by_agent: 'chorus',
        });
      }
      if (best.evidence_level !== 'user_confirmed') save(copies.reduce(absorb, best));
    }

    const known = new Set(all.map((m) => m.id));
    const alive = (key: string) => key.split(' ').every((id) => known.has(id));
    this.saveTidy({
      ...state,
      day: tidyDay(now),
      finishedAt: formatLocalTimestamps(now).createdAt,
      merged: merged.reduce((n, g) => n + g.gone.length, 0),
      used: frequent(readJsonLines(this.paths.readsLogPath), now),
      agreed: joined(state.agreed.filter(alive), merged.flatMap((g) => g.gone.map((m) => pairKey(g.kept, m)))),
      opinions: Object.fromEntries(Object.entries(state.opinions).filter(([key]) => alive(key))),
      failed: null,
    });
    this.refreshShallowFromDb(db, now);
    return { merged };
  }

  /** 等本人拿主意的：说法相反的、可能重复的 */
  suggestions(now: Date = new Date()): Suggestion[] {
    if (!fs.existsSync(this.paths.workDir)) return [];
    const live = this.withLock(() => this.prepare(now).listAll(now)).filter((m) => m.status !== 'superseded');
    return suggest(live, this.tidyState());
  }

  /** 本人拿了主意：两条里留 keep，另一条标失效；keep 为 null 是都留着，以后不再提 */
  settle(ids: readonly [string, string], keep: string | null, actor: string, now: Date = new Date()): void {
    if (keep !== null) {
      const kept = ids.includes(keep) ? this.getMemory(keep) : null;
      if (!kept || kept.status === 'superseded') throw new Error('要留的那条已经不在了，请重新看一遍');
      const gone = ids.find((id) => id !== keep)!;
      this.deprecateMemory({ id: gone, reason: `整理时留下了另一条：${kept.summary}`, supersededBy: keep, actorAgent: actor, isAgentCall: false }, now);
      return;
    }
    this.withLock(() => {
      const db = this.prepare(now);
      const state = this.tidyState();
      this.saveTidy({ ...state, agreed: joined(state.agreed, [pairKey({ id: ids[0] }, { id: ids[1] })]) });
      this.refreshShallowFromDb(db, now);
    });
    this.autoSync();
  }

  // ---------- 人格管理（Agent 无权经 MCP 修改，仅人类管理） ----------

  listPersonaPresets(): readonly PersonaPreset[] {
    return PERSONA_PRESETS;
  }

  listPersonas(): PersonaRecord[] {
    this.init();
    const config = this.readConfig();
    const files = fs.existsSync(this.paths.personasDir)
      ? fs
          .readdirSync(this.paths.personasDir, { withFileTypes: true })
          .filter((e) => e.isFile() && !e.name.startsWith('.') && e.name.endsWith('.md'))
          .map((e) => e.name)
          .sort()
      : [];

    const assignedMap = new Map<string, string[]>();
    for (const [agent, cfg] of Object.entries(config.agents)) {
      const p = personaNameOf(cfg);
      const list = assignedMap.get(p) ?? [];
      list.push(agent);
      assignedMap.set(p, list);
    }

    return files.map((file) => {
      const slug = path.basename(file, '.md');
      const filePath = path.join(this.paths.personasDir, file);
      const raw = fs.readFileSync(filePath, 'utf8');
      const { frontmatter, body } = parsePersonaFile(raw);
      const stat = fs.statSync(filePath);
      const name = typeof frontmatter.name === 'string' && frontmatter.name.trim() ? frontmatter.name.trim() : slug;
      const description =
        typeof frontmatter.description === 'string' ? frontmatter.description.trim() : '';
      return {
        slug,
        name,
        description,
        body,
        filePath,
        isBuiltinDefault: slug === 'default',
        assignedAgents: assignedMap.get(slug) ?? [],
        updatedAt: stat.mtime.toISOString(),
      };
    });
  }

  getPersona(slug: string): PersonaRecord | null {
    const clean = validateSlug(slug, '人格标识');
    return this.listPersonas().find((p) => p.slug === clean) ?? null;
  }

  savePersona(input: SavePersonaInput): PersonaRecord {
    const slug = validateSlug(input.slug, '人格标识');
    const name = (input.name ?? slug).trim() || slug;
    const description = (input.description ?? '').trim();
    const body = input.body.trim();
    if (!body) {
      throw new Error('人格正文不能为空');
    }
    assertNoSecrets({ name, description, body });

    this.withLock(() => {
      this.ensureHome();
      const filePath = path.join(this.paths.personasDir, `${slug}.md`);
      writeFileAtomic(filePath, serializePersonaFile({ name, description, body }));
    });

    if (!input.skipSync) {
      this.autoSync();
    }
    return this.getPersona(slug)!;
  }

  createPersonaFromPreset(presetSlug: string, targetSlug?: string): PersonaRecord {
    const preset = findPersonaPreset(presetSlug);
    if (!preset) {
      throw new Error(`未找到人格模板: ${presetSlug}`);
    }
    const slug = validateSlug(targetSlug ?? preset.slug, '人格标识');
    return this.savePersona({
      slug,
      name: preset.name,
      description: preset.description,
      body: preset.body,
    });
  }

  duplicatePersona(fromSlug: string, newSlug: string, newName?: string): PersonaRecord {
    const src = this.getPersona(fromSlug);
    if (!src) {
      throw new Error(`未找到源人格: ${fromSlug}`);
    }
    const cleanTarget = validateSlug(newSlug, '新人格标识');
    if (this.getPersona(cleanTarget)) {
      throw new Error(`人格 "${cleanTarget}" 已存在，请换一个标识`);
    }
    return this.savePersona({
      slug: cleanTarget,
      name: newName?.trim() || `${src.name}（副本）`,
      description: src.description,
      body: src.body,
    });
  }

  deletePersona(slug: string): boolean {
    const clean = validateSlug(slug, '人格标识');
    if (clean === 'default') {
      throw new Error('默认人格 default 不可删除，但可以编辑其内容');
    }
    const deleted = this.withLock(() => {
      this.ensureHome();
      const filePath = path.join(this.paths.personasDir, `${clean}.md`);
      if (!fs.existsSync(filePath)) return false;
      assertSafeWritePath(filePath);
      fs.unlinkSync(filePath);
      // 自动把绑定了该人格的 Agent 回退到 default，避免悬空引用
      const config = this.readConfig();
      let configChanged = false;
      for (const [agent, cfg] of Object.entries(config.agents)) {
        if (personaNameOf(cfg) === clean) {
          config.agents[agent] = { ...cfg, persona: 'default' };
          configChanged = true;
        }
      }
      if (configChanged) {
        writeFileAtomic(this.paths.configPath, JSON.stringify(config, null, 2) + '\n');
      }
      return true;
    });
    if (deleted) {
      this.autoSync();
    }
    return deleted;
  }

  setAgentBinding(
    agentName: string,
    patch: AgentBindingPatch,
    opts?: { skipSync?: boolean },
  ): SyncTargetConfig {
    const canonical = normalizeAgentName(agentName);
    if (!canonical || canonical === 'unknown') {
      throw new Error('请指定有效的 Agent 名称（如 claude、codex、agy、claude-desktop）');
    }
    const updated = this.withLock(() => {
      this.ensureHome();
      const config = this.readConfig();
      const current = config.agents[canonical] ?? { enabled: true, persona: 'default' };
      const nextPersona = patch.persona !== undefined ? validateSlug(patch.persona, '人格标识') : personaNameOf(current);
      if (patch.persona !== undefined) {
        const personaFile = path.join(this.paths.personasDir, `${nextPersona}.md`);
        if (!fs.existsSync(personaFile)) {
          throw new Error(`人格文件不存在: ${nextPersona}`);
        }
      }
      const nextCfg: SyncTargetConfig = {
        ...current,
        ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
        persona: nextPersona,
        ...(patch.target_path !== undefined ? { target_path: patch.target_path } : {}),
        ...(patch.mcp !== undefined ? { mcp: patch.mcp } : {}),
      };
      config.agents[canonical] = nextCfg;
      writeFileAtomic(this.paths.configPath, JSON.stringify(config, null, 2) + '\n');
      return nextCfg;
    });
    if (!opts?.skipSync) {
      this.autoSync();
    }
    return updated;
  }

  // ---------- 全局用户规则（rules/） ----------

  listRules(): RuleRecord[] {
    this.init();
    if (!fs.existsSync(this.paths.rulesDir)) return [];
    return fs
      .readdirSync(this.paths.rulesDir, { withFileTypes: true })
      .filter((e) => e.isFile() && !e.name.startsWith('.') && e.name.endsWith('.md'))
      .map((e) => e.name)
      .sort()
      .map((file) => {
        const slug = path.basename(file, '.md');
        const filePath = path.join(this.paths.rulesDir, file);
        const raw = fs.readFileSync(filePath, 'utf8');
        const { frontmatter, body } = parsePersonaFile(raw);
        const stat = fs.statSync(filePath);
        const firstHeading = body.match(/^#\s+(.+)$/m)?.[1]?.trim();
        const title =
          (typeof frontmatter.title === 'string' && frontmatter.title.trim()) ||
          (typeof frontmatter.name === 'string' && frontmatter.name.trim()) ||
          firstHeading ||
          slug;
        return {
          slug,
          title,
          body,
          filePath,
          updatedAt: stat.mtime.toISOString(),
        };
      });
  }

  saveRule(slug: string, title: string, body: string, skipSync = false): RuleRecord {
    const clean = validateSlug(slug, '规则标识');
    const cleanBody = body.trim();
    if (!cleanBody) {
      throw new Error('规则正文不能为空');
    }
    assertNoSecrets({ title, body: cleanBody });
    this.withLock(() => {
      this.ensureHome();
      const filePath = path.join(this.paths.rulesDir, `${clean}.md`);
      writeFileAtomic(
        filePath,
        serializePersonaFile({ name: title.trim() || clean, body: cleanBody }),
      );
    });
    if (!skipSync) {
      this.autoSync();
    }
    return this.listRules().find((r) => r.slug === clean)!;
  }

  deleteRule(slug: string): boolean {
    const clean = validateSlug(slug, '规则标识');
    const deleted = this.withLock(() => {
      this.ensureHome();
      const filePath = path.join(this.paths.rulesDir, `${clean}.md`);
      if (!fs.existsSync(filePath)) return false;
      assertSafeWritePath(filePath);
      fs.unlinkSync(filePath);
      return true;
    });
    if (deleted) {
      this.autoSync();
    }
    return deleted;
  }

  // ---------- 统计与可视化视图数据 ----------

  getStats(now: Date = new Date()): MemoryStats {
    this.init();
    const all = this.listMemories();
    const todayPrefix = formatLocalTimestamps(now).effectiveFrom;
    const byZone: Record<MemoryZone, number> = { private: 0, work: 0 };
    const byType: Record<MemoryType, number> = {
      fact: 0,
      decision: 0,
      practice: 0,
      pitfall: 0,
      preference: 0,
    };
    const projectCounts = new Map<string, number>();
    const agentCounts = new Map<string, number>();
    const byId = new Map<string, MemoryRecord>();

    let active = 0;
    let superseded = 0;
    let disputed = 0;
    let todayCount = 0;

    for (const m of all) {
      byId.set(m.id, m);
      byZone[m.zone] = (byZone[m.zone] ?? 0) + 1;
      byType[m.type] = (byType[m.type] ?? 0) + 1;
      if (m.status === 'active') active++;
      else if (m.status === 'superseded') superseded++;
      else if (m.status === 'disputed') disputed++;
      if (m.created_at.startsWith(todayPrefix)) todayCount++;

      const proj = m.project.trim() || '通用';
      projectCounts.set(proj, (projectCounts.get(proj) ?? 0) + 1);
      const agent = normalizeAgentName(m.source_agent);
      agentCounts.set(agent, (agentCounts.get(agent) ?? 0) + 1);
    }

    const shallowText = fs.existsSync(this.paths.shallowPath)
      ? fs.readFileSync(this.paths.shallowPath, 'utf8')
      : '';

    const missed = readJsonLines<MissedMemoryEvent>(this.paths.missedLogPath);
    const reads = readJsonLines<{ ids?: string[] }>(this.paths.readsLogPath);
    const corrupt = readJsonLines<unknown>(this.paths.corruptLogPath);

    const readCounts = new Map<string, number>();
    for (const row of reads) {
      if (!Array.isArray(row.ids)) continue;
      for (const id of row.ids) {
        readCounts.set(id, (readCounts.get(id) ?? 0) + 1);
      }
    }

    const topReads = [...readCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([id, count]) => {
        const rec = byId.get(id);
        return {
          id,
          summary: rec?.summary ?? id,
          project: rec?.project ?? '',
          reads: count,
        };
      });

    return {
      total: all.length,
      active,
      superseded,
      disputed,
      todayCount,
      byZone,
      byType,
      byProject: [...projectCounts.entries()]
        .map(([project, count]) => ({ project, count }))
        .sort((a, b) => b.count - a.count),
      byAgent: [...agentCounts.entries()]
        .map(([agent, count]) => ({ agent, count }))
        .sort((a, b) => b.count - a.count),
      shallowChars: shallowText.length,
      shallowLimit: SHALLOW_MAX_CHARS,
      missedTotal: missed.length,
      recentMissed: missed.slice(-15).reverse(),
      topReads,
      corruptCount: corrupt.length,
    };
  }

  /** 计算单条记忆的当前信任分（含实时新鲜度）。 */
  trustScoreOf(record: MemoryRecord, now: Date = new Date()): number {
    return computeTrustScore(record, now);
  }

  close(): void {
    this.db?.close();
    this.db = null;
  }
}
