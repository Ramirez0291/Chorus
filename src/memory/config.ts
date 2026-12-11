import fs from 'node:fs';
import path from 'node:path';
import { parsePersonaFile } from './parser.js';
import {
  normalizeAgentName,
  type MemoryConfig,
  type SyncTargetConfig,
} from './schema.js';

export function createDefaultMemoryConfig(): MemoryConfig {
  return {
    format_version: 1,
    author: process.env.CHORUS_HUMAN || process.env.USERNAME || process.env.USER || 'user',
    language: 'zh-CN',
    auto_sync_cli: true,
    agents: {
      claude: { enabled: true, persona: 'default' },
      codex: { enabled: true, persona: 'default' },
      agy: { enabled: true, persona: 'default' },
      'claude-desktop': { enabled: true, persona: 'default', target_path: null },
    },
  };
}

/** 归一化 agents 键名（兼容 mem0sys 的 claude-code -> claude）。 */
export function normalizeAgentsMap(
  rawAgents: Record<string, SyncTargetConfig> | undefined,
): Record<string, SyncTargetConfig> {
  const merged: Record<string, SyncTargetConfig> = { ...createDefaultMemoryConfig().agents };
  if (!rawAgents) return merged;
  for (const [key, val] of Object.entries(rawAgents)) {
    const canonical = normalizeAgentName(key);
    if (!val || typeof val !== 'object') continue;
    merged[canonical] = {
      ...(merged[canonical] ?? { enabled: true, persona: 'default' }),
      ...val,
      persona: val.persona?.trim() || 'default',
    };
  }
  return merged;
}

/**
 * 读取 memory-config.json，缺失字段用默认值补齐。
 * JSON 损坏时直接抛错，避免静默覆盖用户配置。
 */
export function readMemoryConfig(configPath: string): MemoryConfig {
  const defaults = createDefaultMemoryConfig();
  if (!fs.existsSync(configPath)) {
    return defaults;
  }
  const parsed = JSON.parse(
    fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, ''),
  ) as Partial<MemoryConfig>;
  return {
    ...defaults,
    ...parsed,
    agents: normalizeAgentsMap(parsed.agents),
  };
}

export function personaNameOf(agentConfig: SyncTargetConfig | undefined): string {
  return agentConfig?.persona?.trim() || 'default';
}

function stripForInstructions(raw: string): string {
  return parsePersonaFile(raw).body.replace(/<!--[\s\S]*?-->/g, '').trim();
}

export function loadPersonaBody(personasDir: string, personaName: string): string {
  const personaPath = path.join(personasDir, `${personaName}.md`);
  return fs.existsSync(personaPath) ? stripForInstructions(fs.readFileSync(personaPath, 'utf8')) : '';
}

export function loadRulesBody(rulesDir: string): string {
  if (!fs.existsSync(rulesDir)) {
    return '';
  }
  return fs
    .readdirSync(rulesDir)
    .filter((name) => name.endsWith('.md'))
    .sort()
    .map((name) => stripForInstructions(fs.readFileSync(path.join(rulesDir, name), 'utf8')))
    .filter(Boolean)
    .join('\n\n');
}
