import { existsSync } from 'node:fs';
import path from 'node:path';
import { runProcess } from '../adapters/process.js';
import { claudeHookState } from '../hook.js';
import { MemoryStore } from '../memory/store.js';
import { tally, troubleOf } from '../memory/tidy.js';
import { adapterInfo } from '../panel/env.js';
import type { DoctorCheckView, DoctorReportView } from '../panel/types.js';

export interface RunDoctorOptions {
  home: string;
  now?: Date;
  syncTargets?: Record<string, string | null>;
  skipAdapterProbe?: boolean;
}

async function checkGitVersion(): Promise<{ ok: boolean; version: string | null }> {
  try {
    const res = await runProcess({ bin: 'git', args: ['--version'], timeoutMs: 4000 });
    if (res.exitCode !== 0) return { ok: false, version: null };
    const line = (res.stdout || res.stderr || '').trim().split(/\r?\n/)[0] ?? '';
    return { ok: true, version: line || 'git' };
  } catch {
    return { ok: false, version: null };
  }
}

/**
 * 全面检查本机环境、三家 Agent CLI、记忆库健康度与人格/指令同步状态。
 * 同时给 `chorus doctor` 和桌面应用「环境诊断与一键接入」提供结构化数据。
 */
export async function runDoctor(opts: RunDoctorOptions): Promise<DoctorReportView> {
  const home = path.resolve(opts.home);
  const now = opts.now ?? new Date();
  const checks: DoctorCheckView[] = [];

  // 1. Node.js 版本
  const major = Number(process.versions.node.split('.')[0] ?? 0);
  checks.push({
    id: 'runtime-node',
    category: 'runtime',
    title: 'Node.js 运行时',
    status: major >= 24 ? 'ok' : 'fail',
    detail: `当前版本 v${process.versions.node}（要求 >= 24.0.0，内置 node:sqlite）`,
    fixHint: major >= 24 ? null : '请安装 Node.js 24 或更高版本。',
  });

  // 2. Git 可用性
  const git = await checkGitVersion();
  checks.push({
    id: 'runtime-git',
    category: 'runtime',
    title: 'Git 与 Worktree 支持',
    status: git.ok ? 'ok' : 'warn',
    detail: git.ok ? `已就绪（${git.version}）` : '未在 PATH 中找到 git，写任务无法创建隔离 worktree',
    fixHint: git.ok ? null : '安装 Git 并确保 git 在系统 PATH 中。',
  });

  // 3. 三家 CLI 适配器
  if (!opts.skipAdapterProbe) {
    const adapters = await adapterInfo();
    const availableCount = adapters.filter((a) => a.available).length;
    for (const a of adapters) {
      checks.push({
        id: `agent-cli-${a.vendor}`,
        category: 'agents',
        title: `${a.vendor === 'claude' ? 'Claude Code' : a.vendor === 'codex' ? 'Codex' : 'Antigravity'} CLI`,
        status: a.available ? 'ok' : availableCount > 0 ? 'warn' : 'fail',
        detail: a.available
          ? `已安装（${a.version ?? a.bin}）`
          : `未在 PATH 中找到 \`${a.bin}\``,
        fixHint: a.available ? null : `若计划调度 ${a.vendor}，请安装并登录对应的原生 CLI。`,
      });
    }
    if (adapters.some((a) => a.vendor === 'claude' && a.available)) {
      const bell = claudeHookState(home);
      checks.push({
        id: 'claude-doorbell',
        category: 'agents',
        title: 'Claude Code 门铃',
        status: bell === 'installed' ? 'ok' : 'warn',
        detail:
          bell === 'installed'
            ? '已装好：派出去的活有动静，空闲的主窗口会自己醒来'
            : bell === 'outdated'
              ? '装过，但现在不会响（Node、Chorus 或数据目录换了地方，或者设置里停用了全部钩子）'
              : '还没装：派出去的活做完后，要你问一句，主窗口才会去看',
        fixHint: bell === 'installed' ? null : '运行 chorus hook claude（会改 Claude Code 的 settings.json，先备份）',
      });
    }
  }

  // 4. 记忆库与人格同步状态
  const memStore = new MemoryStore({
    chorusHome: home,
    autoSyncCli: false,
    syncTargets: opts.syncTargets,
  });
  let mcpGuides: DoctorReportView['mcpGuides'] = [];
  let memoryDir = memStore.homeDir;
  try {
    const initialized = existsSync(memStore.paths.configPath);
    const stats = memStore.getStats(now);
    const personas = memStore.listPersonas();
    const rules = memStore.listRules();
    const previews = memStore.previewSync();
    mcpGuides = previews.map((p) => p.mcpSetup);
    memoryDir = memStore.homeDir;

    checks.push({
      id: 'memory-library',
      category: 'memory',
      title: '集中本地记忆库',
      status: stats.corruptCount > 0 ? 'warn' : 'ok',
      detail: `${initialized ? '已初始化' : '已自动就绪'} · 共 ${stats.total} 条记忆（有效 ${stats.active}，今日 +${stats.todayCount}）· ${personas.length} 个人格 · ${rules.length} 条全局规则 · 浅层 ${stats.shallowChars}/${stats.shallowLimit} 字${stats.corruptCount > 0 ? ` · ${stats.corruptCount} 个损坏文件被跳过` : ''}`,
      fixHint: stats.corruptCount > 0 ? '可检查 logs/corrupt-files.jsonl 或在记忆页点击「重建检索索引」。' : null,
    });

    const tidied = memStore.tidyState();
    const open = memStore.suggestions(now);
    const trouble = troubleOf(tidied);
    checks.push({
      id: 'memory-tidy',
      category: 'memory',
      title: '记忆每天整理',
      status: trouble || open.some((s) => s.kind === 'conflict') ? 'warn' : 'ok',
      detail: [
        tidied.finishedAt ? `最近一次 ${tidied.finishedAt.slice(0, 16).replace('T', ' ')}，合并了 ${tidied.merged} 条` : '还没整理过，主窗口开工或打开桌面应用时会自动整理',
        trouble,
        open.length ? `${tally(open)}，等你拿主意` : null,
      ].filter(Boolean).join(' · '),
      fixHint: tidied.failed ? '运行 chorus memory tidy 手动整理一次，看报什么错。' : open.length ? '运行 chorus memory tidy 一对一对看，或者打开记忆页的「整理建议」。' : null,
    });

    for (const p of previews) {
      if (p.syncState === 'mcp_only') {
        checks.push({
          id: `sync-${p.agent}`,
          category: 'sync',
          title: `${p.displayName} 人格与记忆接入`,
          status: p.mcp ? 'ok' : 'warn',
          detail: `人格：${p.persona} · ${p.mcp ? '已登记 MCP（通过 memory_bootstrap 加载）' : '尚未登记 MCP，可在「人格」页复制配置与引导词'}`,
          fixHint: p.mcp ? null : `运行 chorus setup --agent ${p.agent} 查看配置步骤`,
        });
        continue;
      }

      if (p.syncState === 'disabled') {
        checks.push({
          id: `sync-${p.agent}`,
          category: 'sync',
          title: `${p.displayName} 指令同步`,
          status: 'ok',
          detail: '已手动关闭同步（按你的偏好保持停用）',
          fixHint: null,
        });
        continue;
      }

      if (p.syncState === 'skipped_non_default') {
        checks.push({
          id: `sync-${p.agent}`,
          category: 'sync',
          title: `${p.displayName} 指令同步`,
          status: 'ok',
          detail: `人格：${p.persona} · 当前为非默认数据目录，已保护跳过真实全局指令文件`,
          fixHint: null,
        });
        continue;
      }

      const isHealthy = p.syncState === 'synced' && !p.hasLegacyBlocks;
      checks.push({
        id: `sync-${p.agent}`,
        category: 'sync',
        title: `${p.displayName} 指令同步`,
        status: isHealthy ? 'ok' : 'warn',
        detail:
          p.syncState === 'synced'
            ? `已同步（人格：${p.persona}，目标：${p.targetPath}）${p.hasLegacyBlocks ? ' · 存在旧版 mem0sys/v0 块' : ''}`
            : p.syncState === 'outdated'
              ? `人格或浅层快照有更新待同步（人格：${p.persona}，目标：${p.targetPath}）`
              : `尚未写入托管块（人格：${p.persona}，目标：${p.targetPath}）`,
        fixHint: isHealthy
          ? null
          : p.hasLegacyBlocks
            ? '运行 `chorus sync --remove-legacy` 或在桌面端「人格」页点击「清理旧块并同步」'
            : '运行 `chorus sync` 或在桌面端「人格」页点击「立即同步全部」',
      });
    }
  } finally {
    memStore.close();
  }

  const summary = {
    ok: checks.filter((c) => c.status === 'ok').length,
    warn: checks.filter((c) => c.status === 'warn').length,
    fail: checks.filter((c) => c.status === 'fail').length,
  };

  return {
    generatedAt: now.toISOString(),
    home,
    memoryDir,
    summary,
    checks,
    mcpGuides,
  };
}
