import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { runDoctor } from '../core/doctor.js';
import { atTerminal } from '../core/proc.js';
import { ChorusError } from '../core/types.js';
import { claudeHookState } from '../hook.js';
import { importMemoryLibrary, type ImportSourceKind } from '../memory/migrate.js';
import { isCustomNonDefaultMemoryHome } from '../memory/paths.js';
import {
  CANONICAL_AGENTS,
  MEMORY_TYPES,
  MEMORY_ZONES,
  normalizeAgentName,
  type MemoryStatus,
  type MemoryType,
  type MemoryZone,
} from '../memory/schema.js';
import { MemoryStore } from '../memory/store.js';
import { agentDisplayName, buildMcpSetupGuide } from '../memory/sync-instructions.js';
import { tidyCommand } from './tidy-cli.js';

export interface MemoryCliValues {
  json?: boolean;
  agent?: string;
  'dry-run'?: boolean;
  'remove-legacy'?: boolean;
  'claude-target'?: string;
  'codex-target'?: string;
  'agy-target'?: string;
  from?: string;
  format?: string;
  summary?: string;
  content?: string;
  evidence?: string;
  type?: string;
  zone?: string;
  project?: string;
  tag?: string[];
  status?: string;
  today?: boolean;
  'include-superseded'?: boolean;
  limit?: string;
  reason?: string;
  'superseded-by'?: string;
  topic?: string;
  name?: string;
  description?: string;
  body?: string;
  file?: string;
  preset?: string;
  persona?: string;
  enabled?: string;
  sync?: boolean;
  title?: string;
  ask?: string;
}

function need<T>(v: T | undefined, name: string): T {
  if (v === undefined || v === null || v === '') {
    throw new ChorusError('invalid_input', `缺少 ${name}`);
  }
  return v;
}

function out(jsonMode: boolean | undefined, data: unknown, human?: () => string): void {
  if (jsonMode || !human) console.log(JSON.stringify(data, null, 2));
  else console.log(human());
}

function withMemoryStore<T>(home: string, fn: (store: MemoryStore) => T): T {
  const store = new MemoryStore({ chorusHome: home });
  try {
    return fn(store);
  } finally {
    store.close();
  }
}

const whoami = (values: MemoryCliValues): string => values.agent ?? (atTerminal() ? 'human' : 'cli');

// 本人确认过的条目只有本人能动，和审批一个规矩
function ownerOnly(store: MemoryStore, id: string): MemoryStore {
  if (!atTerminal() && store.getMemory(id)?.evidence_level === 'user_confirmed') {
    throw new ChorusError('human_only', `${id} 是本人确认过的，只有本人能改：在自己打开的终端里运行这条命令，或者打开桌面应用的记忆页`);
  }
  return store;
}

function buildSyncTargets(values: MemoryCliValues): Record<string, string | null> | undefined {
  const targets: Record<string, string | null> = {};
  if (values['claude-target'] !== undefined) targets.claude = values['claude-target'];
  if (values['codex-target'] !== undefined) targets.codex = values['codex-target'];
  if (values['agy-target'] !== undefined) targets.agy = values['agy-target'];
  return Object.keys(targets).length > 0 ? targets : undefined;
}

export async function runMemoryCliCommand(
  cmd: string,
  sub: string | undefined,
  rest: string[],
  values: MemoryCliValues,
  home: string,
): Promise<number | null> {
  if (cmd === 'doctor') {
    const report = await runDoctor({ home, syncTargets: buildSyncTargets(values) });
    out(values.json, report, () => {
      const icon = (s: 'ok' | 'warn' | 'fail') => (s === 'ok' ? '[OK]  ' : s === 'warn' ? '[WARN]' : '[FAIL]');
      const lines = [
        `Chorus 环境与记忆健康检查（数据目录：${report.home}）`,
        `结果：${report.summary.ok} 项正常 · ${report.summary.warn} 项建议处理 · ${report.summary.fail} 项异常`,
        '',
      ];
      for (const c of report.checks) {
        lines.push(`${icon(c.status)} ${c.title}：${c.detail}`);
        if (c.fixHint) lines.push(`       → ${c.fixHint}`);
      }
      return lines.join('\n');
    });
    return report.summary.fail > 0 ? 1 : 0;
  }

  if (cmd === 'setup') {
    const targets = buildSyncTargets(values);
    const result = withMemoryStore(home, (store) => {
      store.init();
      const isCustom = isCustomNonDefaultMemoryHome(store.homeDir);
      const requestedAgents = values.agent
        ? [normalizeAgentName(values.agent)]
        : [...CANONICAL_AGENTS];

      for (const a of requestedAgents) {
        const current = store.readConfig().agents[a];
        store.setAgentBinding(a, { mcp: true, enabled: current?.enabled ?? true }, { skipSync: true });
      }

      const syncResults = values.sync
        ? store.syncInstructions({
            targets,
            removeLegacy: values['remove-legacy'],
            dryRun: values['dry-run'],
          })
        : [];

      const guides = requestedAgents.map((a) => buildMcpSetupGuide(a, home, isCustom));
      return {
        home,
        memoryDir: store.homeDir,
        registeredAgents: requestedAgents,
        guides,
        syncResults,
      };
    });

    out(values.json, result, () => {
      const lines = [
        `Chorus 已初始化并登记 MCP（数据目录：${result.home}）`,
        `记忆与人格目录：${result.memoryDir}`,
        '',
      ];
      for (const g of result.guides) {
        lines.push(`=== ${g.displayName} ===`);
        lines.push(g.title);
        lines.push(g.snippet);
        if (g.bootstrapPrompt) {
          lines.push('', '首次引导词（粘贴到 Claude 桌面端个人偏好）：', g.bootstrapPrompt);
        }
        lines.push(g.note, '');
      }
      if (result.syncResults.length > 0) {
        lines.push('=== 指令同步结果 ===');
        for (const r of result.syncResults) {
          lines.push(
            `- ${agentDisplayName(r.agent)}: ${r.action}${r.targetPath ? ` (${r.targetPath})` : ''}${r.reason ? ` - ${r.reason}` : ''}`,
          );
        }
      } else {
        lines.push('下一步：运行 `chorus sync` 把人格和浅层记忆同步到各 Agent 指令文件（清理旧 mem0sys 块加 `--remove-legacy`）。');
      }
      if (result.registeredAgents.includes('claude') && claudeHookState(home) !== 'installed') {
        lines.push('要让派出去的活有动静时叫醒空闲的 Claude Code 窗口：运行 `chorus hook claude`（会改它的 settings.json，先备份）。');
      }
      return lines.join('\n');
    });
    return 0;
  }

  if (cmd === 'sync') {
    const targets = buildSyncTargets(values);
    const results = withMemoryStore(home, (store) =>
      store.syncInstructions({
        targets,
        dryRun: values['dry-run'],
        removeLegacy: values['remove-legacy'],
        agents: values.agent ? [values.agent] : undefined,
      }),
    );
    out(values.json, results, () =>
      results
        .map((r) => {
          const head = `${agentDisplayName(r.agent)} (${r.agent}): ${r.action}${r.targetPath ? ` (${r.targetPath})` : ''}${r.reason ? ` - ${r.reason}` : ''}${r.backupPath ? ` [备份: ${r.backupPath}]` : ''}`;
          const warns = (r.warnings ?? []).map((w) => `  warning: ${w}`);
          return [head, ...warns].join('\n');
        })
        .join('\n'),
    );
    return 0;
  }

  if (cmd === 'memory') {
    switch (sub) {
      case 'init': {
        const memDir = withMemoryStore(home, (s) => {
          s.init();
          return s.homeDir;
        });
        out(values.json, { memoryDir: memDir }, () => `已初始化 Chorus 记忆库：${memDir}`);
        return 0;
      }

      case 'write': {
        const summary = need(values.summary, '--summary');
        const content = values.content?.trim() || summary;
        const type = (values.type ?? 'fact') as MemoryType;
        if (!MEMORY_TYPES.includes(type)) {
          throw new ChorusError('invalid_input', `--type 只能是 ${MEMORY_TYPES.join(' / ')}`);
        }
        const zone = (values.zone ?? 'work') as MemoryZone;
        if (!MEMORY_ZONES.includes(zone)) {
          throw new ChorusError('invalid_input', `--zone 只能是 ${MEMORY_ZONES.join(' / ')}`);
        }
        const { record, outcome, note } = withMemoryStore(home, (s) =>
          s.remember({
            summary,
            content,
            type,
            zone,
            project: values.project ?? '',
            tags: values.tag ?? [],
            evidence_excerpt: values.evidence?.trim() || '命令行手动录入',
            // 本人亲手敲的才算本人确认。Agent 的 shell 里写的，和 memory_write 一样最高算本人口述
            evidence_level: atTerminal() ? 'user_confirmed' : 'user_said',
            source_agent: whoami(values),
          }),
        );
        out(values.json, record, () =>
          outcome === 'created'
            ? `已写入记忆 ${record.id}（${record.zone}/${record.type}）`
            : outcome === 'confirmed'
              ? `已经有同样的一条，给它加了一次确认：${record.id}（确认 ${record.confirmations} 次）`
              : `已经有同样的一条，没有新建，也没有改它：${record.id}（${note}）`,
        );
        return 0;
      }

      case 'list': {
        const items = withMemoryStore(home, (s) => {
          s.init();
          return s.listMemories({
            zone: values.zone as MemoryZone | undefined,
            type: values.type as MemoryType | undefined,
            status: values.status as MemoryStatus | undefined,
            project: values.project,
            todayOnly: values.today,
          });
        });
        out(values.json, items, () =>
          items
            .map(
              (m) =>
                `[${m.id}] (${m.zone}/${m.type}/${m.status}${m.project ? ` · ${m.project}` : ''}) ${m.summary}`,
            )
            .join('\n') || '（暂无记忆）',
        );
        return 0;
      }

      case 'search': {
        const query = [rest[0] ? rest.join(' ') : ''].join('').trim();
        if (!query) throw new ChorusError('invalid_input', '请提供检索关键词：chorus memory search <query>');
        const hits = withMemoryStore(home, (s) =>
          s.searchMemories(
            {
              query,
              project: values.project,
              zone: values.zone as MemoryZone | undefined,
              type: values.type as MemoryType | undefined,
              include_superseded: values['include-superseded'],
              limit: values.limit ? Number(values.limit) : undefined,
            },
            { agent: values.agent ?? 'cli' },
          ),
        );
        out(values.json, hits, () =>
          [
            ...(hits[0]?.partial ? ['没有一条全对上，这些只对上了一部分词：'] : []),
            ...hits.map(
              (h) =>
                `[${h.id}] (${h.zone}/${h.type}, trust=${h.trust_score}${h.project ? `, ${h.project}` : ''}) ${h.summary}${h.replaced_by ? `（可能已经过时，见 ${h.replaced_by.id}）` : ''}`,
            ),
          ].join('\n') || '（没有匹配的记忆。换个说法试试，几种说法可以用 | 隔开："手机端 金额 | 窄屏 价格"）',
        );
        return 0;
      }

      case 'get': {
        const id = need(rest[0], '<id>');
        const rec = withMemoryStore(home, (s) => s.getMemory(id));
        if (!rec) throw new ChorusError('not_found', `未找到记忆 ${id}`);
        out(values.json, rec, () =>
          [
            `# ${rec.summary}（${rec.id}）`,
            `区：${rec.zone} · 类型：${rec.type} · 状态：${rec.status} · 来源：${rec.source_agent} (${rec.evidence_level})`,
            rec.project ? `项目：${rec.project}` : '',
            rec.tags.length ? `标签：${rec.tags.join(', ')}` : '',
            '',
            rec.content,
            rec.evidence_excerpt ? `\n## 证据摘录\n${rec.evidence_excerpt}` : '',
          ]
            .filter(Boolean)
            .join('\n'),
        );
        return 0;
      }

      case 'confirm': {
        const id = need(rest[0], '<id>');
        if (!atTerminal()) throw new ChorusError('human_only', '本人确认要亲手做：在自己打开的终端里运行这条命令，或者在桌面应用的记忆页点「本人确认」');
        const rec = withMemoryStore(home, (s) => s.confirmMemory(id));
        out(values.json, rec, () => `${rec.id} 已标记为本人确认（user_confirmed）`);
        return 0;
      }

      case 'deprecate': {
        const id = need(rest[0], '<id>');
        const rec = withMemoryStore(home, (s) =>
          ownerOnly(s, id).deprecateMemory({
            id,
            reason: values.reason?.trim() || '命令行标为失效',
            supersededBy: values['superseded-by'],
            actorAgent: whoami(values),
            isAgentCall: false,
          }),
        );
        out(values.json, rec, () => `${rec.id} → superseded（${rec.superseded_at}）`);
        return 0;
      }

      case 'restore': {
        const id = need(rest[0], '<id>');
        const rec = withMemoryStore(home, (s) => ownerOnly(s, id).restoreMemory(id));
        out(values.json, rec, () => `${rec.id} 已恢复为 active`);
        return 0;
      }

      case 'move': {
        const id = need(rest[0], '<id>');
        const zone = need(values.zone, '--zone') as MemoryZone;
        if (!MEMORY_ZONES.includes(zone)) {
          throw new ChorusError('invalid_input', `--zone 只能是 ${MEMORY_ZONES.join(' / ')}`);
        }
        const rec = withMemoryStore(home, (s) => ownerOnly(s, id).moveZone(id, zone));
        out(values.json, rec, () => `${rec.id} 已移动到 ${rec.zone} 区`);
        return 0;
      }

      case 'delete': {
        const id = need(rest[0], '<id>');
        const ok = withMemoryStore(home, (s) => ownerOnly(s, id).deleteMemory(id));
        if (!ok) throw new ChorusError('not_found', `未找到记忆 ${id}`);
        out(values.json, { deleted: true, id }, () => `已删除记忆 ${id}`);
        return 0;
      }

      case 'missed': {
        const topic = values.topic?.trim() || rest.join(' ').trim();
        if (!topic) throw new ChorusError('invalid_input', '请提供主题：chorus memory missed --topic "..."');
        const ev = withMemoryStore(home, (s) =>
          s.recordMissed({ topic, reason: values.reason, agent: values.agent ?? 'human' }),
        );
        out(values.json, ev, () => `已记录漏记事件：${ev.topic}`);
        return 0;
      }

      case 'shallow': {
        const snap = withMemoryStore(home, (s) => s.readShallow());
        out(values.json, { shallow: snap, chars: snap.length }, () => snap);
        return 0;
      }

      case 'stats': {
        const stats = withMemoryStore(home, (s) => s.getStats());
        out(values.json, stats, () =>
          [
            `总计：${stats.total} 条（有效 ${stats.active} / 有争议 ${stats.disputed} / 已失效 ${stats.superseded}）`,
            `今日新增：${stats.todayCount} · 工作区：${stats.byZone.work} · 私人区：${stats.byZone.private}`,
            `浅层快照：${stats.shallowChars} / ${stats.shallowLimit} 字符 · 漏记次数：${stats.missedTotal}`,
          ].join('\n'),
        );
        return 0;
      }

      case 'tidy': {
        const store = new MemoryStore({ chorusHome: home });
        try {
          return await tidyCommand(store, home, { dryRun: values['dry-run'], ask: values.ask, json: values.json });
        } finally {
          store.close();
        }
      }

      case 'rebuild-index': {
        const count = withMemoryStore(home, (s) => s.rebuildIndex());
        out(values.json, { indexed: count }, () => `已全量重建记忆检索索引：共 ${count} 条`);
        return 0;
      }

      case 'import': {
        const sourceDir = need(values.from ?? rest[0], '--from <目录>');
        const sourceKind = (values.format ?? 'auto') as ImportSourceKind;
        if (!['auto', 'mem0sys', 'v0'].includes(sourceKind)) {
          throw new ChorusError('invalid_input', '--format 只能是 auto / mem0sys / v0');
        }
        const report = importMemoryLibrary({
          sourceDir,
          sourceKind,
          chorusHome: home,
          dryRun: values['dry-run'],
        });
        out(values.json, report, () =>
          [
            `导入完成${report.dryRun ? '（dry-run 预演）' : ''} [识别格式：${report.detectedKind}]`,
            `  源目录：${report.sourceDir}`,
            `  目标库：${report.memoryDir}`,
            `  导入记忆：${report.importedCount} 条（跳过重复 ${report.skippedDuplicates.length} / 密钥拦截 ${report.skippedSecrets.length}）`,
            `  导入人格：${report.importedPersonas.length ? report.importedPersonas.join(', ') : '无'}${report.personaConflicts.length ? `（跳过同名冲突：${report.personaConflicts.join(', ')}）` : ''}`,
            `  导入规则：${report.importedRules.length ? report.importedRules.join(', ') : '无'}${report.ruleConflicts.length ? `（跳过同名冲突：${report.ruleConflicts.join(', ')}）` : ''}`,
            report.skippedInbox.length ? `  未迁 v0 inbox：${report.skippedInbox.length} 项` : '',
          ]
            .filter(Boolean)
            .join('\n'),
        );
        return 0;
      }

      default:
        throw new ChorusError(
          'invalid_input',
          `未知子命令 memory ${sub ?? ''}（可用：init / write / list / search / get / confirm / deprecate / restore / move / delete / tidy / missed / shallow / stats / rebuild-index / import）`,
        );
    }
  }

  if (cmd === 'persona') {
    switch (sub) {
      case 'list': {
        const data = withMemoryStore(home, (s) => ({
          personas: s.listPersonas(),
          agents: s.readConfig().agents,
        }));
        out(values.json, data, () => {
          const lines = ['人格列表：'];
          for (const p of data.personas) {
            const bound = p.assignedAgents.length ? ` [绑定：${p.assignedAgents.join(', ')}]` : '';
            lines.push(`- ${p.slug}  ${p.name}${bound}${p.description ? ` — ${p.description}` : ''}`);
          }
          return lines.join('\n');
        });
        return 0;
      }

      case 'presets': {
        const presets = withMemoryStore(home, (s) => s.listPersonaPresets());
        out(values.json, presets, () =>
          presets.map((p) => `- ${p.slug} (${p.roleTag})  ${p.name} — ${p.recommendedFor}`).join('\n'),
        );
        return 0;
      }

      case 'show': {
        const slug = need(rest[0], '<slug>');
        const p = withMemoryStore(home, (s) => s.getPersona(slug));
        if (!p) throw new ChorusError('not_found', `未找到人格 ${slug}`);
        out(values.json, p, () => `# ${p.name} (${p.slug})\n${p.description}\n\n${p.body}`);
        return 0;
      }

      case 'create': {
        const slug = need(rest[0], '<slug>');
        const rec = withMemoryStore(home, (s) => {
          if (values.preset) {
            return s.createPersonaFromPreset(values.preset, slug);
          }
          let body = values.body ?? '';
          if (values.file) {
            const fp = path.resolve(values.file);
            if (!existsSync(fp)) throw new ChorusError('not_found', `文件不存在: ${fp}`);
            body = readFileSync(fp, 'utf8');
          }
          return s.savePersona({
            slug,
            name: values.name ?? slug,
            description: values.description ?? '',
            body: need(body.trim(), '--body / --file / --preset'),
          });
        });
        out(values.json, rec, () => `已保存人格 ${rec.slug}（${rec.name}）`);
        return 0;
      }

      case 'duplicate': {
        const fromSlug = need(rest[0], '<from-slug>');
        const toSlug = need(rest[1], '<new-slug>');
        const rec = withMemoryStore(home, (s) => s.duplicatePersona(fromSlug, toSlug, values.name));
        out(values.json, rec, () => `已复制人格 ${fromSlug} → ${rec.slug}`);
        return 0;
      }

      case 'set': {
        const agent = need(rest[0] ?? values.agent, '<agent>');
        const enabledVal =
          values.enabled === undefined
            ? undefined
            : values.enabled === 'true' || values.enabled === '1'
              ? true
              : values.enabled === 'false' || values.enabled === '0'
                ? false
                : undefined;
        if (values.enabled !== undefined && enabledVal === undefined) {
          throw new ChorusError('invalid_input', '--enabled 只能是 true 或 false');
        }
        const cfg = withMemoryStore(home, (s) =>
          s.setAgentBinding(agent, {
            persona: rest[1] ?? values.persona,
            enabled: enabledVal,
          }),
        );
        out(values.json, { agent: normalizeAgentName(agent), config: cfg }, () =>
          `${agentDisplayName(agent)} 已绑定人格 ${cfg.persona}（同步：${cfg.enabled ? '开启' : '关闭'}）`,
        );
        return 0;
      }

      case 'delete': {
        const slug = need(rest[0], '<slug>');
        const ok = withMemoryStore(home, (s) => s.deletePersona(slug));
        if (!ok) throw new ChorusError('not_found', `未找到人格 ${slug}`);
        out(values.json, { deleted: true, slug }, () => `已删除人格 ${slug}`);
        return 0;
      }

      default:
        throw new ChorusError(
          'invalid_input',
          `未知子命令 persona ${sub ?? ''}（可用：list / presets / show / create / duplicate / set / delete）`,
        );
    }
  }

  if (cmd === 'rule') {
    switch (sub) {
      case 'list': {
        const rules = withMemoryStore(home, (s) => s.listRules());
        out(values.json, rules, () =>
          rules.map((r) => `- ${r.slug}  ${r.title}`).join('\n') || '（暂无全局规则）',
        );
        return 0;
      }
      case 'set': {
        const slug = need(rest[0], '<slug>');
        const body = need(values.body, '--body');
        const rec = withMemoryStore(home, (s) => s.saveRule(slug, values.title ?? slug, body));
        out(values.json, rec, () => `已保存全局规则 ${rec.slug}`);
        return 0;
      }
      case 'delete': {
        const slug = need(rest[0], '<slug>');
        const ok = withMemoryStore(home, (s) => s.deleteRule(slug));
        if (!ok) throw new ChorusError('not_found', `未找到规则 ${slug}`);
        out(values.json, { deleted: true, slug }, () => `已删除全局规则 ${slug}`);
        return 0;
      }
      default:
        throw new ChorusError('invalid_input', `未知子命令 rule ${sub ?? ''}（可用：list / set / delete）`);
    }
  }

  return null;
}
