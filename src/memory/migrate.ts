import fs from 'node:fs';
import path from 'node:path';
import { readMemoryConfig } from './config.js';
import { writeFileAtomic } from './fs-safe.js';
import { parseMemoryFile, parsePersonaFile } from './parser.js';
import { isSameOrInside } from './paths.js';
import {
  formatLocalTimestamps,
  normalizeAgentName,
  type EvidenceLevel,
  type MemoryStatus,
  type MemoryType,
  type MemoryZone,
} from './schema.js';
import { SecretDetectedError, assertNoSecrets } from './secret-guard.js';
import { MemoryStore } from './store.js';

export type ImportSourceKind = 'auto' | 'mem0sys' | 'v0';

export interface ImportMemoryOptions {
  sourceDir: string;
  sourceKind?: ImportSourceKind;
  chorusHome?: string;
  memoryDir?: string;
  dryRun?: boolean;
  now?: Date;
}

export interface ImportMemoryReport {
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
  importedIds: string[];
}

const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

function listMarkdownFilesRecursive(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) listMarkdownFilesRecursive(full, out);
    else if (entry.isFile() && entry.name.endsWith('.md')) out.push(full);
  }
  return out;
}

function listMarkdownFilesShallow(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && !e.name.startsWith('.') && e.name.endsWith('.md'))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((e) => path.join(dir, e.name));
}

function detectSourceKind(sourceDir: string, requested: ImportSourceKind = 'auto'): 'mem0sys' | 'v0' {
  if (requested !== 'auto') return requested;
  if (
    fs.existsSync(path.join(sourceDir, 'memories')) ||
    fs.existsSync(path.join(sourceDir, 'personas')) ||
    fs.existsSync(path.join(sourceDir, 'config.json'))
  ) {
    return 'mem0sys';
  }
  return 'v0';
}

function importRulesDir(
  sourceDir: string,
  store: MemoryStore,
  dryRun: boolean,
  report: ImportMemoryReport,
): void {
  const files = listMarkdownFilesShallow(path.join(sourceDir, 'rules'));
  if (files.length === 0) return;
  if (!dryRun) store.init();

  for (const filePath of files) {
    const relPath = path.relative(sourceDir, filePath).replace(/\\/g, '/');
    const slug = path.basename(filePath, '.md');
    const raw = fs.readFileSync(filePath, 'utf8');
    try {
      assertNoSecrets(raw);
    } catch (err) {
      if (err instanceof SecretDetectedError) {
        report.skippedSecrets.push({ relPath, rules: err.matchedRules });
        continue;
      }
      throw err;
    }
    const targetPath = path.join(store.paths.rulesDir, `${slug}.md`);
    if (fs.existsSync(targetPath)) {
      report.ruleConflicts.push(relPath);
      continue;
    }
    if (!dryRun) {
      writeFileAtomic(targetPath, raw);
    }
    report.importedRules.push(slug);
  }
}

function importFromMem0sysStore(
  sourceDir: string,
  store: MemoryStore,
  dryRun: boolean,
  now: Date,
  report: ImportMemoryReport,
): void {
  const existingIds = new Set(store.listMemories().map((m) => m.id));

  for (const zone of ['private', 'work'] as const) {
    const files = listMarkdownFilesRecursive(path.join(sourceDir, 'memories', zone));
    for (const filePath of files) {
      const relPath = path.relative(sourceDir, filePath).replace(/\\/g, '/');
      const raw = fs.readFileSync(filePath, 'utf8');
      const parsed = parseMemoryFile(raw, { id: path.basename(filePath, '.md'), zone });

      if (existingIds.has(parsed.id)) {
        report.skippedDuplicates.push(relPath);
        continue;
      }

      try {
        assertNoSecrets({
          summary: parsed.summary,
          content: parsed.content,
          evidence_excerpt: parsed.evidence_excerpt,
          project: parsed.project,
          tags: parsed.tags,
          extra_fields: parsed.extra_fields,
        });
      } catch (err) {
        if (err instanceof SecretDetectedError) {
          report.skippedSecrets.push({ relPath, rules: err.matchedRules });
          continue;
        }
        throw err;
      }

      if (!dryRun) {
        const saved = store.writeMemory({
          id: parsed.id,
          summary: parsed.summary || parsed.id,
          content: parsed.content || parsed.summary || parsed.id,
          type: parsed.type,
          zone: parsed.zone,
          status: parsed.status,
          project: parsed.project,
          tags: parsed.tags,
          author: parsed.author,
          source_agent: normalizeAgentName(parsed.source_agent),
          evidence_level: parsed.evidence_level,
          confirmations: parsed.confirmations,
          confirmed_sessions: parsed.confirmed_sessions,
          created_at: parsed.created_at,
          effective_from: parsed.effective_from,
          evidence_excerpt: parsed.evidence_excerpt,
          session_pointer: parsed.session_pointer,
          extra_fields: parsed.extra_fields,
          asIs: true,
          now,
          skipSync: true,
        });
        report.importedIds.push(saved.id);
      }
      report.importedCount += 1;
      existingIds.add(parsed.id);
    }
  }

  importRulesDir(sourceDir, store, dryRun, report);

  // 导入 personas/*.md 与 config.json 里的 Agent 人格绑定
  const personasFiles = listMarkdownFilesShallow(path.join(sourceDir, 'personas'));
  if (!dryRun && personasFiles.length > 0) {
    store.init();
  }
  for (const filePath of personasFiles) {
    const slug = path.basename(filePath, '.md');
    const relPath = path.relative(sourceDir, filePath).replace(/\\/g, '/');
    const raw = fs.readFileSync(filePath, 'utf8');
    try {
      assertNoSecrets(raw);
    } catch (err) {
      if (err instanceof SecretDetectedError) {
        report.skippedSecrets.push({ relPath, rules: err.matchedRules });
        continue;
      }
      throw err;
    }
    const targetPath = path.join(store.paths.personasDir, `${slug}.md`);
    if (fs.existsSync(targetPath)) {
      report.personaConflicts.push(slug);
      continue;
    }
    if (!dryRun) {
      writeFileAtomic(targetPath, raw);
    }
    report.importedPersonas.push(slug);
  }

  // 合并源 config.json 里的 agent 人格绑定（只更新引用了新导入人格的条目，不覆盖已自定义配置）
  const srcConfigPath = path.join(sourceDir, 'config.json');
  if (!dryRun && fs.existsSync(srcConfigPath)) {
    try {
      const srcCfg = readMemoryConfig(srcConfigPath);
      const dstCfg = store.readConfig();
      let changed = false;
      for (const [agent, cfg] of Object.entries(srcCfg.agents)) {
        const personaPath = path.join(store.paths.personasDir, `${cfg.persona}.md`);
        if (fs.existsSync(personaPath) && dstCfg.agents[agent]?.persona === 'default' && cfg.persona !== 'default') {
          dstCfg.agents[agent] = {
            ...(dstCfg.agents[agent] ?? { enabled: true, persona: 'default' }),
            persona: cfg.persona,
          };
          changed = true;
        }
      }
      if (changed) {
        store.saveConfig(dstCfg);
      }
    } catch {
      // 忽略源 config.json 解析问题
    }
  }
}

function toScalarString(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (value instanceof Date) return formatLocalTimestamps(value).effectiveFrom;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return undefined;
}

function toStringList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((item) => String(item).trim()).filter(Boolean);
  if (typeof value === 'string') return value.trim() ? [value.trim()] : [];
  return [];
}

function safeParseFrontmatter(raw: string): { frontmatter: Record<string, unknown>; body: string } {
  try {
    return parsePersonaFile(raw);
  } catch {
    return {
      frontmatter: {},
      body: raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim(),
    };
  }
}

function resolveEffectiveDate(updatedValue: unknown, fallbackDateStr: string): string {
  const raw = toScalarString(updatedValue)?.trim();
  if (raw && ISO_DATE_REGEX.test(raw)) return raw;
  if (raw && /^\d{4}-\d{2}-\d{2}T/.test(raw)) return raw.slice(0, 10);
  return fallbackDateStr;
}

function parseV0Sources(sources: string[]): { evidenceLevel: EvidenceLevel; sourceAgent: string } {
  let evidenceLevel: EvidenceLevel = 'imported';
  if (sources.length > 0) {
    const kinds = sources.map((entry) => {
      const lower = entry.toLowerCase();
      if (lower.includes('external')) return 'external';
      if (lower.includes('user-said')) return 'user-said';
      if (lower.includes('inferred')) return 'inferred';
      return 'unknown';
    });
    if (kinds.includes('external')) evidenceLevel = 'external';
    else if (kinds.every((k) => k === 'user-said')) evidenceLevel = 'user_said';
    else if (kinds.every((k) => k === 'inferred')) evidenceLevel = 'agent_inferred';
  }
  let sourceAgent = 'v0-import';
  for (const entry of sources) {
    const m = entry.match(/\bvia\s+([A-Za-z0-9_-]+)/i);
    if (m?.[1]) sourceAgent = normalizeAgentName(m[1]);
  }
  return { evidenceLevel, sourceAgent };
}

function importFromV0Store(
  sourceDir: string,
  store: MemoryStore,
  dryRun: boolean,
  now: Date,
  report: ImportMemoryReport,
): void {
  const fallbackDate = formatLocalTimestamps(now).effectiveFrom;
  const existingRelPaths = new Set<string>();
  for (const record of store.listMemories()) {
    const rel = record.extra_fields?.v0_rel_path;
    if (typeof rel === 'string' && rel.trim()) {
      existingRelPaths.add(rel.trim());
    }
  }

  const wikiBuckets: Array<{ dir: string; zone: MemoryZone; tagPrefix: string; isProject: boolean }> = [
    { dir: path.join(sourceDir, 'wiki', 'people'), zone: 'private', tagPrefix: 'people', isProject: false },
    { dir: path.join(sourceDir, 'wiki', 'projects'), zone: 'work', tagPrefix: 'project', isProject: true },
    { dir: path.join(sourceDir, 'wiki', 'topics'), zone: 'private', tagPrefix: 'topics', isProject: false },
  ];

  for (const bucket of wikiBuckets) {
    for (const filePath of listMarkdownFilesShallow(bucket.dir)) {
      const relPath = path.relative(sourceDir, filePath).replace(/\\/g, '/');
      if (existingRelPaths.has(relPath)) {
        report.skippedDuplicates.push(relPath);
        continue;
      }

      const slug = path.basename(filePath, '.md');
      const raw = fs.readFileSync(filePath, 'utf8');
      const { frontmatter: fm, body } = safeParseFrontmatter(raw);
      const title = toScalarString(fm.title)?.trim();
      const summary = toScalarString(fm.summary)?.trim() || title || slug;
      let content = body.trim();
      if (title && !content.startsWith(`# ${title}`)) {
        content = content ? `# ${title}\n\n${content}` : `# ${title}`;
      }
      if (!content) content = summary;

      const status: MemoryStatus =
        toScalarString(fm.status)?.trim() === 'deprecated' ? 'superseded' : 'active';
      const effective_from = resolveEffectiveDate(fm.updated, fallbackDate);
      const sources = toStringList(fm.sources);
      const parsedSources = parseV0Sources(sources);
      const project = bucket.isProject ? slug : '';
      const tags = [bucket.tagPrefix, slug];
      const evidence_excerpt =
        sources.length > 0 ? `v0 sources: ${sources.join('; ')}` : `v0 import: ${relPath}`;

      try {
        assertNoSecrets({ summary, content, evidence_excerpt, project, tags });
      } catch (err) {
        if (err instanceof SecretDetectedError) {
          report.skippedSecrets.push({ relPath, rules: err.matchedRules });
          continue;
        }
        throw err;
      }

      if (!dryRun) {
        const saved = store.writeMemory({
          summary,
          content,
          type: 'fact' satisfies MemoryType,
          zone: bucket.zone,
          status,
          project,
          tags,
          source_agent: parsedSources.sourceAgent,
          evidence_level: parsedSources.evidenceLevel,
          confirmations: 1,
          effective_from,
          evidence_excerpt,
          session_pointer: null,
          extra_fields: {
            v0_rel_path: relPath,
            v0_slug: slug,
            v0_sources: sources,
          },
          asIs: true,
          now,
          skipSync: true,
        });
        report.importedIds.push(saved.id);
      }
      report.importedCount += 1;
      existingRelPaths.add(relPath);
    }
  }

  importRulesDir(sourceDir, store, dryRun, report);
  report.skippedInbox = listMarkdownFilesRecursive(path.join(sourceDir, 'inbox')).map((f) =>
    path.relative(sourceDir, f).replace(/\\/g, '/'),
  );

  // 导入 v0 agents/<agent>/persona.md
  const agentsDir = path.join(sourceDir, 'agents');
  if (fs.existsSync(agentsDir)) {
    const HTML_COMMENT_REGEX = /<!--[\s\S]*?-->/g;
    const dirs = fs
      .readdirSync(agentsDir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .sort((a, b) => a.name.localeCompare(b.name));

    const pending: Array<{ agent: string; raw: string; targetPath: string }> = [];
    for (const entry of dirs) {
      const agent = normalizeAgentName(entry.name);
      const personaFile = path.join(agentsDir, entry.name, 'persona.md');
      if (!fs.existsSync(personaFile)) continue;
      const raw = fs.readFileSync(personaFile, 'utf8');
      const { frontmatter, body } = safeParseFrontmatter(raw);
      const cleanedBody = body.replace(HTML_COMMENT_REGEX, '').trim();
      if (toScalarString(frontmatter.status)?.trim() !== 'active' || cleanedBody.length === 0) continue;

      try {
        assertNoSecrets(raw);
      } catch (err) {
        if (err instanceof SecretDetectedError) {
          report.skippedSecrets.push({
            relPath: path.relative(sourceDir, personaFile).replace(/\\/g, '/'),
            rules: err.matchedRules,
          });
          continue;
        }
        throw err;
      }

      const targetPath = path.join(store.paths.personasDir, `${agent}.md`);
      if (fs.existsSync(targetPath)) {
        report.personaConflicts.push(agent);
        continue;
      }
      pending.push({ agent, raw, targetPath });
      report.importedPersonas.push(agent);
    }

    if (!dryRun && pending.length > 0) {
      store.init();
      const config = store.readConfig();
      for (const item of pending) {
        writeFileAtomic(item.targetPath, item.raw);
        const existing = config.agents[item.agent];
        config.agents[item.agent] = existing
          ? { ...existing, persona: item.agent }
          : { enabled: false, persona: item.agent };
      }
      store.saveConfig(config);
    }
  }
}

/**
 * 从已有 mem0sys 数据目录（如 ~/.mem0sys）或旧版 v0 记忆库（如 E:\memory）单向只读导入到 Chorus 记忆库。
 * 自动检测源格式，全程执行密钥扫描拦截，永不修改源目录，不自动触发外部指令文件同步。
 */
export function importMemoryLibrary(options: ImportMemoryOptions): ImportMemoryReport {
  const sourceDir = path.resolve(options.sourceDir);
  if (!fs.existsSync(sourceDir)) {
    throw new Error(`导入源目录不存在: ${sourceDir}`);
  }

  const dryRun = options.dryRun ?? false;
  const now = options.now ?? new Date();
  const detectedKind = detectSourceKind(sourceDir, options.sourceKind ?? 'auto');

  const store = new MemoryStore({
    chorusHome: options.chorusHome,
    memoryDir: options.memoryDir,
    autoSyncCli: false,
  });

  if (isSameOrInside(store.homeDir, sourceDir) || isSameOrInside(sourceDir, store.homeDir)) {
    throw new Error(`导入源目录与目标记忆目录不能重叠: ${sourceDir}`);
  }

  const report: ImportMemoryReport = {
    detectedKind,
    sourceDir,
    memoryDir: store.homeDir,
    dryRun,
    importedCount: 0,
    importedRules: [],
    ruleConflicts: [],
    skippedInbox: [],
    skippedDuplicates: [],
    skippedSecrets: [],
    importedPersonas: [],
    personaConflicts: [],
    importedIds: [],
  };

  try {
    if (detectedKind === 'mem0sys') {
      importFromMem0sysStore(sourceDir, store, dryRun, now, report);
    } else {
      importFromV0Store(sourceDir, store, dryRun, now, report);
    }
    return report;
  } finally {
    store.close();
  }
}
