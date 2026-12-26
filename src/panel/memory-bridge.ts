import { existsSync } from 'node:fs';
import path from 'node:path';
import { runDoctor } from '../core/doctor.js';
import { topicOf } from '../core/topic.js';
import { ChorusError } from '../core/types.js';
import { importMemoryLibrary, type ImportSourceKind } from '../memory/migrate.js';
import { isCustomNonDefaultMemoryHome } from '../memory/paths.js';
import {
  computeTrustScore,
  MEMORY_STATUSES,
  MEMORY_TYPES,
  MEMORY_ZONES,
  type MemoryRecord,
  type MemoryStatus,
  type MemoryType,
  type MemoryZone,
} from '../memory/schema.js';
import { MemoryStore } from '../memory/store.js';
import { agentDisplayName } from '../memory/sync-instructions.js';
import { troubleOf } from '../memory/tidy.js';
import { detectedClients, registerClient } from './connect.js';
import type {
  DoctorReportView,
  ImportMemoryReportView,
  MemoryItemView,
  MemoryOverviewView,
  MemoryTidyView,
  PersonasOverviewView,
  SyncResultItemView,
} from './types.js';

type Params = Record<string, unknown>;

function reqStr(p: Params, key: string, max = 20_000): string {
  const v = p[key];
  if (typeof v !== 'string' || v.trim() === '') {
    throw Object.assign(new ChorusError('invalid_input', `${key} 不能为空`), { field: key });
  }
  if (v.length > max) {
    throw Object.assign(new ChorusError('invalid_input', `${key} 长度不能超过 ${max} 字符`), { field: key });
  }
  return v;
}

function optStr(p: Params, key: string, max = 20_000): string | undefined {
  const v = p[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string') {
    throw Object.assign(new ChorusError('invalid_input', `${key} 必须是字符串`), { field: key });
  }
  if (v.length > max) {
    throw Object.assign(new ChorusError('invalid_input', `${key} 长度不能超过 ${max} 字符`), { field: key });
  }
  return v;
}

function optBool(p: Params, key: string): boolean | undefined {
  const v = p[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'boolean') {
    throw Object.assign(new ChorusError('invalid_input', `${key} 必须是布尔值`), { field: key });
  }
  return v;
}

function optStrArray(p: Params, key: string): string[] | undefined {
  const v = p[key];
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) {
    throw Object.assign(new ChorusError('invalid_input', `${key} 必须是字符串数组`), { field: key });
  }
  return v.map((s) => s.trim()).filter(Boolean);
}

function toMemoryItemView(record: MemoryRecord, now: Date): MemoryItemView {
  return {
    id: record.id,
    summary: record.summary,
    content: record.content,
    evidenceExcerpt: record.evidence_excerpt,
    type: record.type,
    zone: record.zone,
    status: record.status,
    project: record.project,
    tags: record.tags,
    author: record.author,
    sourceAgent: record.source_agent,
    evidenceLevel: record.evidence_level,
    confirmations: record.confirmations,
    trustScore: computeTrustScore(record, now),
    createdAt: record.created_at,
    effectiveFrom: record.effective_from,
    supersededAt: record.superseded_at,
    supersededBy: record.superseded_by,
    supersededReason: record.superseded_reason ?? null,
    filePath: record.file_path ?? null,
  };
}

export class MemoryBridgeController {
  private readonly store: MemoryStore;
  private readonly home: string;
  private readonly now: () => Date;

  constructor(home: string, now: () => Date, syncTargets?: Record<string, string | null>) {
    this.home = path.resolve(home);
    this.now = now;
    this.store = new MemoryStore({ chorusHome: this.home, syncTargets });
  }

  close(): void {
    this.store.close();
  }

  overview(p: Params = {}): MemoryOverviewView {
    const now = this.now();
    this.store.init();
    const cfg = this.store.readConfig();
    const stats = this.store.getStats(now);
    const allRecords = this.store.listMemories();
    const projects = Array.from(
      new Set(allRecords.map((m) => m.project.trim()).filter(Boolean)),
    ).sort((a, b) => a.localeCompare(b));

    const items = this.queryItems(p, now);
    const today = this.store.listMemories({ todayOnly: true, now }).map((m) => toMemoryItemView(m, now));

    return {
      memoryDir: this.store.homeDir,
      author: cfg.author,
      autoSyncCli: cfg.auto_sync_cli,
      stats: {
        total: stats.total,
        active: stats.active,
        superseded: stats.superseded,
        disputed: stats.disputed,
        todayCount: stats.todayCount,
        privateCount: stats.byZone.private,
        workCount: stats.byZone.work,
        byType: stats.byType,
        byProject: stats.byProject,
        byAgent: stats.byAgent,
        shallowChars: stats.shallowChars,
        shallowLimit: stats.shallowLimit,
        missedTotal: stats.missedTotal,
        recentMissed: stats.recentMissed,
        topReads: stats.topReads,
        corruptCount: stats.corruptCount,
      },
      projects,
      today,
      items,
      shallow: this.store.readShallow(),
    };
  }

  queryItems(p: Params, now: Date = this.now()): MemoryItemView[] {
    const query = optStr(p, 'query', 500)?.trim() ?? '';
    const zone = optStr(p, 'zone', 32);
    const type = optStr(p, 'type', 32);
    const status = optStr(p, 'status', 32);
    const project = optStr(p, 'project', 120);
    const todayOnly = optBool(p, 'todayOnly') ?? false;
    const includeSuperseded =
      optBool(p, 'includeSuperseded') ?? (status === 'superseded' || status === 'all');

    if (zone && zone !== 'all' && !(MEMORY_ZONES as readonly string[]).includes(zone)) {
      throw Object.assign(new ChorusError('invalid_input', 'zone 只能是 work / private'), { field: 'zone' });
    }
    if (type && type !== 'all' && !(MEMORY_TYPES as readonly string[]).includes(type)) {
      throw Object.assign(new ChorusError('invalid_input', 'type 不合法'), { field: 'type' });
    }
    if (status && status !== 'all' && !(MEMORY_STATUSES as readonly string[]).includes(status)) {
      throw Object.assign(new ChorusError('invalid_input', 'status 不合法'), { field: 'status' });
    }

    if (query) {
      const hits = this.store.searchMemories(
        {
          query,
          zone: zone && zone !== 'all' ? (zone as MemoryZone) : undefined,
          type: type && type !== 'all' ? (type as MemoryType) : undefined,
          project: project && project !== 'all' ? project : undefined,
          include_superseded: includeSuperseded,
          limit: 25,
        },
        { recordRead: false, agent: 'desktop', now },
      );
      const out: MemoryItemView[] = [];
      for (const hit of hits) {
        if (status && status !== 'all' && hit.status !== status) continue;
        const full = this.store.getMemory(hit.id);
        if (full) {
          if (todayOnly && !full.created_at.startsWith(now.toISOString().slice(0, 10))) continue;
          out.push(toMemoryItemView(full, now));
        }
      }
      return out;
    }

    const records = this.store.listMemories({
      zone: zone && zone !== 'all' ? (zone as MemoryZone) : undefined,
      type: type && type !== 'all' ? (type as MemoryType) : undefined,
      status: status && status !== 'all' ? (status as MemoryStatus) : undefined,
      project: project && project !== 'all' ? project : undefined,
      todayOnly,
      now,
    });
    return records.slice(0, 200).map((m) => toMemoryItemView(m, now));
  }

  /** 派这个任务时会带上哪几条。只是看看，不算读过 */
  async relevantForTask(task: { title: string; goal: string; repoPath: string | null }, limit = 5): Promise<MemoryItemView[]> {
    if (!existsSync(this.store.paths.workDir)) return [];
    const now = this.now();
    const hits = this.store.findRelevantWorkMemories(await topicOf(task), limit, { recordRead: false, now });
    const out: MemoryItemView[] = [];
    for (const h of hits) {
      const full = this.store.getMemory(h.id);
      if (full) out.push(toMemoryItemView(full, now));
    }
    return out;
  }

  getMemory(p: Params): MemoryItemView {
    const id = reqStr(p, 'id', 120);
    const rec = this.store.getMemory(id);
    if (!rec) throw new ChorusError('not_found', `未找到记忆 ${id}`);
    return toMemoryItemView(rec, this.now());
  }

  createMemory(p: Params): MemoryItemView {
    const summary = reqStr(p, 'summary', 500);
    const content = optStr(p, 'content', 20_000)?.trim() || summary;
    const type = (optStr(p, 'type', 32) ?? 'fact') as MemoryType;
    if (!MEMORY_TYPES.includes(type)) {
      throw Object.assign(new ChorusError('invalid_input', '无效的记忆类型'), { field: 'type' });
    }
    const zone = (optStr(p, 'zone', 32) ?? 'work') as MemoryZone;
    if (!MEMORY_ZONES.includes(zone)) {
      throw Object.assign(new ChorusError('invalid_input', '无效的记忆分区'), { field: 'zone' });
    }
    const now = this.now();
    const rec = this.store.writeMemory({
      summary,
      content,
      type,
      zone,
      project: optStr(p, 'project', 120) ?? '',
      tags: optStrArray(p, 'tags') ?? [],
      evidence_excerpt: optStr(p, 'evidenceExcerpt', 5000)?.trim() || '桌面应用手动录入',
      evidence_level: 'user_confirmed',
      source_agent: 'desktop',
      now,
    });
    return toMemoryItemView(rec, now);
  }

  updateMemory(p: Params): MemoryItemView {
    const id = reqStr(p, 'id', 120);
    const type = optStr(p, 'type', 32);
    const zone = optStr(p, 'zone', 32);
    if (type && !(MEMORY_TYPES as readonly string[]).includes(type)) {
      throw Object.assign(new ChorusError('invalid_input', '无效的记忆类型'), { field: 'type' });
    }
    if (zone && !(MEMORY_ZONES as readonly string[]).includes(zone)) {
      throw Object.assign(new ChorusError('invalid_input', '无效的记忆分区'), { field: 'zone' });
    }
    const now = this.now();
    const rec = this.store.updateMemory(
      id,
      {
        summary: optStr(p, 'summary', 500),
        content: optStr(p, 'content', 20_000),
        evidence_excerpt: optStr(p, 'evidenceExcerpt', 5000),
        type: type as MemoryType | undefined,
        zone: zone as MemoryZone | undefined,
        project: optStr(p, 'project', 120),
        tags: optStrArray(p, 'tags'),
      },
      now,
    );
    return toMemoryItemView(rec, now);
  }

  confirmMemory(p: Params): MemoryItemView {
    const id = reqStr(p, 'id', 120);
    const now = this.now();
    return toMemoryItemView(this.store.confirmMemory(id, now), now);
  }

  moveZone(p: Params): MemoryItemView {
    const id = reqStr(p, 'id', 120);
    const zone = reqStr(p, 'zone', 32) as MemoryZone;
    if (!MEMORY_ZONES.includes(zone)) {
      throw Object.assign(new ChorusError('invalid_input', 'zone 只能是 work / private'), { field: 'zone' });
    }
    const now = this.now();
    return toMemoryItemView(this.store.moveZone(id, zone, now), now);
  }

  deprecateMemory(p: Params): MemoryItemView {
    const id = reqStr(p, 'id', 120);
    const reason = optStr(p, 'reason', 500)?.trim() || '桌面端手动标为失效';
    const supersededBy = optStr(p, 'supersededBy', 120);
    const now = this.now();
    const rec = this.store.deprecateMemory(
      { id, reason, supersededBy, actorAgent: 'desktop', isAgentCall: false },
      now,
    );
    return toMemoryItemView(rec, now);
  }

  restoreMemory(p: Params): MemoryItemView {
    const id = reqStr(p, 'id', 120);
    const now = this.now();
    return toMemoryItemView(this.store.restoreMemory(id, now), now);
  }

  markDisputed(p: Params): MemoryItemView {
    const id = reqStr(p, 'id', 120);
    const reason = optStr(p, 'reason', 500);
    const now = this.now();
    return toMemoryItemView(this.store.markDisputed(id, reason, now), now);
  }

  deleteMemory(p: Params): { deleted: boolean; id: string } {
    const id = reqStr(p, 'id', 120);
    const deleted = this.store.deleteMemory(id, this.now());
    if (!deleted) throw new ChorusError('not_found', `未找到记忆 ${id}`);
    return { deleted, id };
  }

  /** 桌面应用开着也算开工：今天还没整理就整理一次。只跑规则，从这里不会去问模型 */
  tidyIfDue(): void {
    this.store.tidyIfDue(this.now());
  }

  tidy(): MemoryTidyView {
    const state = this.store.tidyState();
    return {
      finishedAt: state.finishedAt,
      merged: state.merged,
      trouble: troubleOf(state),
      pairs: this.store.suggestions(this.now()).map(({ kind, why, items }) => ({
        kind,
        why,
        items: items.map((m) => ({
          id: m.id,
          summary: m.summary,
          content: m.content,
          project: m.project,
          zone: m.zone,
          evidenceLevel: m.evidence_level,
          confirmations: m.confirmations,
          createdAt: m.created_at,
        })),
      })),
    };
  }

  /** 本人在桌面上拿了主意：留 keep，另一条标失效；没给 keep 是两条都留着，以后不再提 */
  settle(p: Params): MemoryTidyView {
    const [a, b, ...more] = optStrArray(p, 'ids') ?? [];
    if (!a || !b || more.length) throw Object.assign(new ChorusError('invalid_input', 'ids 要正好两条'), { field: 'ids' });
    this.store.settle([a, b], optStr(p, 'keep', 120) ?? null, 'desktop', this.now());
    return this.tidy();
  }

  rebuildIndex(): { indexed: number } {
    return { indexed: this.store.rebuildIndex(this.now()) };
  }

  refreshShallow(): { shallow: string; chars: number } {
    const shallow = this.store.refreshShallow(this.now());
    return { shallow, chars: shallow.length };
  }

  updateMemorySettings(p: Params): { author: string; autoSyncCli: boolean } {
    const author = optStr(p, 'author', 64);
    const autoSyncCli = optBool(p, 'autoSyncCli');
    const updated = this.store.updateConfig({
      ...(author !== undefined && author.trim() ? { author: author.trim() } : {}),
      ...(autoSyncCli !== undefined ? { auto_sync_cli: autoSyncCli } : {}),
    });
    return { author: updated.author, autoSyncCli: updated.auto_sync_cli };
  }

  importFromFolder(p: Params): ImportMemoryReportView {
    const sourceDir = reqStr(p, 'sourceDir', 1024);
    const sourceKind = (optStr(p, 'sourceKind', 32) ?? 'auto') as ImportSourceKind;
    if (!['auto', 'mem0sys', 'v0'].includes(sourceKind)) {
      throw Object.assign(new ChorusError('invalid_input', 'sourceKind 只能是 auto / mem0sys / v0'), {
        field: 'sourceKind',
      });
    }
    const dryRun = optBool(p, 'dryRun') ?? false;
    const report = importMemoryLibrary({
      sourceDir,
      sourceKind,
      chorusHome: this.home,
      dryRun,
      now: this.now(),
    });
    return {
      detectedKind: report.detectedKind,
      sourceDir: report.sourceDir,
      memoryDir: report.memoryDir,
      dryRun: report.dryRun,
      importedCount: report.importedCount,
      importedRules: report.importedRules,
      ruleConflicts: report.ruleConflicts,
      skippedInbox: report.skippedInbox,
      skippedDuplicates: report.skippedDuplicates,
      skippedSecrets: report.skippedSecrets,
      importedPersonas: report.importedPersonas,
      personaConflicts: report.personaConflicts,
    };
  }

  // ---------- 人格与全局规则 ----------

  async connectClient(p: Params) {
    if (isCustomNonDefaultMemoryHome(this.store.homeDir)) throw Error('自定义目录不会修改全局配置');
    const agent = detectedClients().find(v => v === p.agent);
    if (!agent || p.confirm !== true) throw Error('请确认需要连接的本机客户端');
    await registerClient(agent, this.home);
    this.store.setAgentBinding(agent, { mcp:true }, { skipSync:true });
    return { registered:true };
  }

  personasOverview(): PersonasOverviewView {
    this.store.init();
    const cfg = this.store.readConfig();
    return {
      memoryDir: this.store.homeDir,
      autoSyncCli: cfg.auto_sync_cli,
      isDefaultMemoryHome: !isCustomNonDefaultMemoryHome(this.store.homeDir),
      agents: this.store.previewSync(),
      personas: this.store.listPersonas(),
      presets: [...this.store.listPersonaPresets()],
      rules: this.store.listRules(),
    };
  }

  savePersona(p: Params): PersonasOverviewView {
    const slug = reqStr(p, 'slug', 64);
    const name = optStr(p, 'name', 120);
    const description = optStr(p, 'description', 500);
    const body = reqStr(p, 'body', 50_000);
    this.store.savePersona({ slug, name, description, body });
    return this.personasOverview();
  }

  createPersonaFromPreset(p: Params): PersonasOverviewView {
    const presetSlug = reqStr(p, 'presetSlug', 64);
    const targetSlug = optStr(p, 'targetSlug', 64);
    this.store.createPersonaFromPreset(presetSlug, targetSlug);
    return this.personasOverview();
  }

  duplicatePersona(p: Params): PersonasOverviewView {
    const fromSlug = reqStr(p, 'fromSlug', 64);
    const newSlug = reqStr(p, 'newSlug', 64);
    const newName = optStr(p, 'newName', 120);
    this.store.duplicatePersona(fromSlug, newSlug, newName);
    return this.personasOverview();
  }

  deletePersona(p: Params): PersonasOverviewView {
    const slug = reqStr(p, 'slug', 64);
    this.store.deletePersona(slug);
    return this.personasOverview();
  }

  updateAgentPersona(p: Params): PersonasOverviewView {
    const agent = reqStr(p, 'agent', 64);
    const persona = optStr(p, 'persona', 64);
    const enabled = optBool(p, 'enabled');
    const mcp = optBool(p, 'mcp');
    const rawTarget = p.targetPath;
    let target_path: string | null | undefined = undefined;
    if (rawTarget === null) {
      target_path = null;
    } else if (typeof rawTarget === 'string') {
      target_path = rawTarget.trim() === '' ? undefined : rawTarget.trim();
    }
    this.store.setAgentBinding(agent, { persona, enabled, mcp, target_path });
    return this.personasOverview();
  }

  syncPersonas(p: Params = {}): { results: SyncResultItemView[]; overview: PersonasOverviewView } {
    const dryRun = optBool(p, 'dryRun') ?? false;
    const removeLegacy = optBool(p, 'removeLegacy') ?? false;
    const agents = optStrArray(p, 'agents');
    const rawResults = this.store.syncInstructions({ dryRun, removeLegacy, agents });
    return {
      results: rawResults.map((r) => ({
        agent: r.agent,
        displayName: agentDisplayName(r.agent),
        targetPath: r.targetPath,
        action: r.action,
        reason: r.reason ?? null,
        backupPath: r.backupPath ?? null,
        warnings: r.warnings ?? [],
      })),
      overview: this.personasOverview(),
    };
  }

  saveRule(p: Params): PersonasOverviewView {
    const slug = reqStr(p, 'slug', 64);
    const title = optStr(p, 'title', 120) ?? slug;
    const body = reqStr(p, 'body', 50_000);
    this.store.saveRule(slug, title, body);
    return this.personasOverview();
  }

  deleteRule(p: Params): PersonasOverviewView {
    const slug = reqStr(p, 'slug', 64);
    this.store.deleteRule(slug);
    return this.personasOverview();
  }

  async doctor(): Promise<DoctorReportView> {
    return runDoctor({ home: this.home, now: this.now() });
  }
}
