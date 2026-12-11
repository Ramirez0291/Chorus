import { lstatSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { createAdapter, listAdapters } from '../adapters/index.js';
import { runProcess } from '../adapters/process.js';
import { configPath, DEFAULT_CONFIG, LOCKED_RULES, loadConfig, readConfigChanges, SETTING_FIELDS } from '../core/config.js';
import { auditLabel } from './labels.js';
import { detectCliPrefix } from './commands.js';
import type { AdapterInfo, AuditView, PanelVendor, SettingsView, StorageInfo } from './types.js';

// 设置页要的环境信息：三家 CLI 装没装、什么版本，数据目录占了多少。
// 探测 CLI 要起子进程：只从 PATH 里按绝对路径启动（runProcess 内部 resolveBin），不走 shell；
// 结果缓存 10 分钟，并发请求共用同一次探测。

const ADAPTER_TTL_MS = 10 * 60_000;
let adapterCache: { at: number; list: AdapterInfo[] } | null = null;
let adapterProbe: Promise<AdapterInfo[]> | null = null;

async function versionOf(bin: string): Promise<string | null> {
  const r = await runProcess({ bin, args: ['--version'], timeoutMs: 5000 });
  if (r.exitCode !== 0) return null;
  const line = (r.stdout || r.stderr || '').trim().split(/\r?\n/)[0] ?? '';
  return line.slice(0, 80) || null;
}

async function probeAdapters(): Promise<AdapterInfo[]> {
  return Promise.all(
    listAdapters().map(async (vendor) => {
      const a = createAdapter(vendor);
      let available = false;
      try {
        available = await a.isAvailable();
      } catch {
        available = false;
      }
      return { vendor: vendor as PanelVendor, bin: vendor, available, version: available ? await versionOf(vendor) : null, capabilities: { ...a.capabilities } };
    }),
  );
}

export async function adapterInfo(force = false): Promise<AdapterInfo[]> {
  if (!force && adapterCache && Date.now() - adapterCache.at < ADAPTER_TTL_MS) return adapterCache.list;
  if (!adapterProbe) {
    adapterProbe = probeAdapters()
      .then((list) => {
        adapterCache = { at: Date.now(), list };
        return list;
      })
      .finally(() => {
        adapterProbe = null;
      });
  }
  return adapterProbe;
}

// 存储统计：入口目录本身也不能是链接或 junction；整个统计共用一个条目预算；结果缓存 60 秒
// （设置页每次打开都要，不必每次都同步遍历，2026-12-09 Codex 复查指出）
const STORAGE_TTL_MS = 60_000;
const STORAGE_BUDGET = 20_000;
const storageCache = new Map<string, { at: number; info: StorageInfo }>();

function realDir(p: string): boolean {
  try {
    const s = lstatSync(p);
    return s.isDirectory() && !s.isSymbolicLink();
  } catch {
    return false;
  }
}

function list(dir: string, budget: { left: number }): string[] {
  if (!realDir(dir) || budget.left <= 0) return [];
  try {
    const names = readdirSync(dir).slice(0, budget.left);
    budget.left -= names.length;
    return names;
  } catch {
    return [];
  }
}

function dirBytes(dir: string, budget: { left: number }): number {
  let total = 0;
  for (const name of list(dir, budget)) {
    const p = path.join(dir, name);
    try {
      const s = lstatSync(p);
      if (s.isSymbolicLink()) continue;
      total += s.isDirectory() ? dirBytes(p, budget) : s.size;
    } catch {
      /* 刚被删掉的文件 */
    }
  }
  return total;
}

function countWorktrees(dir: string, budget: { left: number }): number {
  let n = 0;
  for (const task of list(dir, budget)) {
    const p = path.join(dir, task);
    n += list(p, budget).filter((d) => realDir(path.join(p, d))).length;
  }
  return n;
}

export function storageInfo(home: string): StorageInfo {
  const hit = storageCache.get(home);
  if (hit && Date.now() - hit.at < STORAGE_TTL_MS) return hit.info;
  const db = path.join(home, 'chorus.db');
  const size = (f: string) => {
    try {
      const s = lstatSync(f);
      return s.isFile() ? s.size : 0;
    } catch {
      return 0;
    }
  };
  const budget = { left: STORAGE_BUDGET };
  const info: StorageInfo = {
    home,
    configPath: configPath(home),
    dbBytes: size(db) + size(`${db}-wal`),
    logsBytes: dirBytes(path.join(home, 'logs'), budget),
    worktrees: countWorktrees(path.join(home, 'worktrees'), budget),
    runSpecs: list(path.join(home, 'runs'), budget).filter((f) => f.endsWith('.json')).length,
  };
  storageCache.set(home, { at: Date.now(), info });
  return info;
}

// 设置改动和设置一起存在 config.json 的 history 里；转成审计视图的形状给前端，id 用序号
export function recentSettingsChanges(home: string, limit = 10): AuditView[] {
  return readConfigChanges(home, limit).map((r) => {
    const detail = { via: r.via, changes: r.changes };
    const { label, tone } = auditLabel('settings_changed', detail, null);
    return { id: r.seq, ts: r.ts, taskId: null, dispatchId: null, event: 'settings_changed', label, tone, detail };
  });
}

export async function settingsView(home: string): Promise<SettingsView> {
  const values = loadConfig(home);
  return {
    values,
    defaults: JSON.parse(JSON.stringify(DEFAULT_CONFIG)),
    fields: SETTING_FIELDS,
    locked: LOCKED_RULES,
    adapters: await adapterInfo(),
    storage: storageInfo(home),
    recentChanges: recentSettingsChanges(home),
    effectiveCliPrefix: detectCliPrefix(values.panel.cliPrefix),
  };
}
