import { randomBytes } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { ChorusConfig, LockedRule, ModelRoute, RouteTier, SettingField } from '../panel/types.js';
import { ChorusError, type Vendor } from './types.js';

// 用户级设置：<home>/config.json。只放派遣默认值和复制命令的偏好，不放任何凭证。
// 桌面应用自己的界面偏好（主题、通知、托盘）存在应用自己的目录里，不在这里。
// 优先级：命令行参数 > config.json > 内置默认。

export const DEFAULT_CONFIG: ChorusConfig = {
  version: 1,
  // maxPerPlan 和一份计划最多的步骤数一样：每步都跑一遍正好够，多出来的往返要用户点头
  dispatch: { timeout: '20m', maxTokens: 12000, models: { codex: '', agy: '', claude: '' }, autoRelay: true, maxPerPlan: 12 },
  routing: {
    quick: { vendor: 'codex', model: '', effort: 'low' },
    balanced: { vendor: 'codex', model: '', effort: 'medium' },
    deep: { vendor: 'codex', model: '', effort: 'high' },
  },
  approvals: { ttlMinutes: 60 },
  memory: {
    injectIntoHandoff: true,
    injectPersonaIntoHandoff: true,
    handoffMaxMemories: 5,
    tidyVendor: '',
  },
  panel: { cliPrefix: 'auto' },
};

const VENDOR_KEYS: Vendor[] = ['codex', 'agy', 'claude'];
export const ROUTE_TIERS = ['quick', 'balanced', 'deep'] as const satisfies readonly RouteTier[];
export const EFFORTS: Record<Vendor, readonly string[]> = {
  codex: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  claude: ['low', 'medium', 'high', 'xhigh', 'max'],
  agy: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
};

export function configPath(home: string): string {
  return path.join(home, 'config.json');
}


export function parseDurationMs(text: string): number | null {
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(text.trim());
  if (!m) return null;
  const unit = m[2] ?? 'ms';
  return Math.round(Number(m[1]) * { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[unit]!);
}

type Check = (v: unknown) => string | null;

const integer = (min: number, max: number): Check => (v) =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? null : `要填 ${min} 到 ${max} 之间的整数`;
const oneOf = (values: string[]): Check => (v) => (typeof v === 'string' && values.includes(v) ? null : `只能是 ${values.join(' / ')}`);
const duration: Check = (v) => {
  if (typeof v !== 'string') return '要填时长，如 20m、90s、1h';
  const ms = parseDurationMs(v);
  if (ms === null) return '看不懂这个时长，例：20m、90s、1h';
  return ms >= 30_000 && ms <= 6 * 3_600_000 ? null : '超时要在 30s 到 6h 之间';
};
// 模型名会作为命令行参数传给 CLI：不允许以 - 开头，杜绝借模型名塞进越权参数
const modelName: Check = (v) =>
  typeof v === 'string' && (v === '' || /^[A-Za-z0-9][A-Za-z0-9._:/@+[\]-]{0,79}$/.test(v)) ? null : '模型名只能含字母、数字和 . _ : / @ + - [ ]，且不能以 - 开头';

const booleanCheck: Check = (v) => (typeof v === 'boolean' ? null : '只能是 true 或 false');

const CHECKS: Record<string, Check> = {
  'dispatch.timeout': duration,
  'dispatch.maxTokens': integer(2000, 60000),
  'dispatch.autoRelay': booleanCheck,
  'dispatch.maxPerPlan': integer(1, 100),
  ...Object.fromEntries(VENDOR_KEYS.map((v) => [`dispatch.models.${v}`, modelName])),
  ...Object.fromEntries(ROUTE_TIERS.flatMap((tier) => [
    [`routing.${tier}.vendor`, oneOf(VENDOR_KEYS)],
    [`routing.${tier}.model`, modelName],
    [`routing.${tier}.effort`, oneOf(['', ...new Set(Object.values(EFFORTS).flat())])],
  ])),
  'approvals.ttlMinutes': integer(5, 1440),
  'memory.injectIntoHandoff': booleanCheck,
  'memory.injectPersonaIntoHandoff': booleanCheck,
  'memory.handoffMaxMemories': integer(0, 10),
  'memory.tidyVendor': oneOf(['', ...VENDOR_KEYS]),
  // 只能从固定的几种里选，设置项改不出别的命令文本来（2026-12-09 Codex 安全审查指出）
  'panel.cliPrefix': oneOf(['auto', 'chorus', 'node']),
};

export const SETTING_FIELDS: SettingField[] = [
  { key: 'dispatch.timeout', group: 'dispatch', label: '默认超时', help: '派遣没写 --timeout 时用它。到点会杀掉整棵进程树，派遣记为失败。', type: 'duration', placeholder: '20m' },
  { key: 'dispatch.maxTokens', group: 'dispatch', label: '交接包预算', help: '布告板条目的估算 token 上限，硬约束不计入、永不裁剪。agy 的交接包超过 3 万字符会失败。', type: 'integer', min: 2000, max: 60000 },
  { key: 'dispatch.autoRelay', group: 'dispatch', label: '自动接力', help: '上一步做完，就绪的只读步骤自己启动；被点名提问的 worker 自己醒来回答。写入步骤永远等你或主窗口来启动。', type: 'boolean' },
  { key: 'dispatch.maxPerPlan', group: 'dispatch', label: '每份计划的派遣上限', help: '一份协作计划一共派到这么多次，就不再自动启动，改为通知主窗口。你和主窗口亲手启动的不受限。', type: 'integer', min: 1, max: 100 },
  { key: 'dispatch.models.codex', group: 'dispatch', label: 'Codex 默认模型', help: '留空就用 Codex CLI 自己的默认。', type: 'string', placeholder: 'CLI 默认' },
  { key: 'dispatch.models.agy', group: 'dispatch', label: 'agy 默认模型', help: '留空就用 agy 自己的默认。', type: 'string', placeholder: 'CLI 默认' },
  { key: 'dispatch.models.claude', group: 'dispatch', label: 'Claude 默认模型', help: '留空就用 Claude Code 自己的默认。建议写全名，别名可能指向旧版本。', type: 'string', placeholder: 'CLI 默认' },
  { key: 'approvals.ttlMinutes', group: 'approvals', label: '审批有效期（分钟）', help: 'worker 提出的审批多久后过期。过期只会变成 expired，永远不等于批准。', type: 'integer', min: 5, max: 1440 },
  { key: 'memory.injectIntoHandoff', group: 'memory', label: '交接包自动附带相关软记忆', help: '新会话派遣时自动检索工作区有效记忆附在交接包底部（与硬约束严格分离，绝不带入私人区和外部低可信记忆）。', type: 'boolean' },
  { key: 'memory.injectPersonaIntoHandoff', group: 'memory', label: '交接包附带目标 Agent 人格', help: '新会话派遣时将目标 Agent 在「人格」页绑定的人格设定一并注入，确保无头执行也符合角色要求。', type: 'boolean' },
  { key: 'memory.handoffMaxMemories', group: 'memory', label: '交接包最多附带软记忆条数', help: '每次新会话派遣最多附加几条工作区相关软记忆（0 表示不附带）。', type: 'integer', min: 0, max: 10 },
  {
    key: 'memory.tidyVendor',
    group: 'memory',
    label: '每天整理时问哪家模型',
    help: '记忆每天自动整理一次，字面很像、分不清是不是重复的，可以请一家看看。一天最多派一个只读任务，用的是那家的额度；只发工作区的条目，它只提建议，留哪条由你定。',
    type: 'enum',
    options: [
      { value: '', label: '不问，我自己看' },
      { value: 'codex', label: 'Codex' },
      { value: 'claude', label: 'Claude Code' },
      { value: 'agy', label: 'Antigravity' },
    ],
  },
  {
    key: 'panel.cliPrefix',
    group: 'panel',
    label: '命令前缀',
    help: '复制命令时用的开头。自动：PATH 里有 chorus 就用 chorus，否则用 node 加脚本的绝对路径。',
    type: 'enum',
    options: [
      { value: 'auto', label: '自动' },
      { value: 'chorus', label: 'chorus（已 npm link）' },
      { value: 'node', label: 'node + 脚本路径' },
    ],
  },
];

export const LOCKED_RULES: LockedRule[] = [
  { title: '审批只能人在终端里批', detail: 'human_permission 必须由你在自己打开的终端里输入审批 id 确认；Agent 经 MCP 或在它自己的 shell 里代批都会被拒，桌面应用也没有批准按钮。' },
  { title: '过期永远不等于批准', detail: '审批到期只会变成 expired，任何超时都不会被当成同意。' },
  { title: '不带越权参数', detail: '适配器拒绝 --dangerously-bypass-approvals-and-sandbox、--yolo 这类跳过权限的参数。' },
  { title: '不传 API key', detail: '启动 worker 时不传 *_API_KEY 环境变量，你自己设过的也会先去掉，不会悄悄从订阅切到按量计费。' },
  { title: '写任务一律独立 worktree', detail: '每次写派遣在 chorus/<任务>/d<n> 分支上改，合并权留给人。' },
  { title: '旧派遣的回报不算数', detail: '被替换或放弃的派遣，迟到的回报一律判 stale_dispatch 并记入审计。' },
  { title: '记忆写入强制密钥拦截', detail: '所有记忆和人格保存前都会经过 12 条确定性密钥规则扫描，命中 API Key、私钥、密码一律拒写。' },
  { title: '私人区隔离与数据边界', detail: '私人区记忆绝不自动注入代码派遣；所有返回给 Agent 的记忆包裹在 <chorus-memory> 数据边界内，防提示词注入。' },
];

function getAt(o: unknown, key: string): unknown {
  return key.split('.').reduce<unknown>((cur, k) => (cur && typeof cur === 'object' ? (cur as Record<string, unknown>)[k] : undefined), o);
}

function setAt(o: Record<string, unknown>, key: string, value: unknown): void {
  const parts = key.split('.');
  let cur = o;
  for (const k of parts.slice(0, -1)) {
    if (!cur[k] || typeof cur[k] !== 'object') cur[k] = {};
    cur = cur[k] as Record<string, unknown>;
  }
  cur[parts[parts.length - 1]!] = value;
}

function clone(c: ChorusConfig): ChorusConfig {
  return JSON.parse(JSON.stringify(c)) as ChorusConfig;
}

// 读设置：文件不存在或某一项不合法，就用那一项的默认值，不让坏文件拖垮派遣
export function loadConfig(home: string): ChorusConfig {
  const cfg = clone(DEFAULT_CONFIG);
  const file = configPath(home);
  if (!existsSync(file)) return cfg;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return cfg;
  }
  for (const [key, check] of Object.entries(CHECKS)) {
    const v = getAt(raw, key);
    if (v !== undefined && check(v) === null) setAt(cfg as unknown as Record<string, unknown>, key, v);
  }
  for (const route of Object.values(cfg.routing)) {
    if (route.effort && !EFFORTS[route.vendor].includes(route.effort)) route.effort = '';
  }
  return cfg;
}

export interface ConfigChange {
  key: string;
  from: unknown;
  to: unknown;
}

// 改设置：只认白名单里的键，任何一项不合法就整体拒绝。
// 改动历史和设置一起存在 config.json 里（最近 HISTORY_MAX 条），一次原子改名同时落地：
// 不会出现“设置生效了却没有记录”，也没有单独的日志文件可以被预置成链接（2026-12-09 Codex 复查指出）。
export function applyConfigPatch(home: string, patch: unknown, meta: { via: string } = { via: 'unknown' }): { config: ChorusConfig; changes: ConfigChange[] } {
  return withConfigLock(home, () => applyUnlocked(home, patch, meta));
}

const HISTORY_MAX = 50;

export interface ConfigChangeRecord {
  seq: number;
  ts: string;
  via: string;
  changes: ConfigChange[];
}

function readHistory(home: string): ConfigChangeRecord[] {
  const file = configPath(home);
  if (!existsSync(file)) return [];
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as { history?: unknown };
    if (!Array.isArray(raw.history)) return [];
    return raw.history.filter(
      (r): r is ConfigChangeRecord =>
        !!r && typeof r === 'object' && typeof (r as ConfigChangeRecord).seq === 'number' && typeof (r as ConfigChangeRecord).ts === 'string' && Array.isArray((r as ConfigChangeRecord).changes),
    );
  } catch {
    return [];
  }
}

function applyUnlocked(home: string, patch: unknown, meta: { via: string }): { config: ChorusConfig; changes: ConfigChange[] } {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new ChorusError('invalid_input', 'patch 必须是对象');
  const leaves: [string, unknown][] = [];
  const walk = (o: Record<string, unknown>, prefixKey: string) => {
    for (const [k, v] of Object.entries(o)) {
      const key = prefixKey ? `${prefixKey}.${k}` : k;
      if (v && typeof v === 'object' && !Array.isArray(v)) walk(v as Record<string, unknown>, key);
      else leaves.push([key, v]);
    }
  };
  walk(patch as Record<string, unknown>, '');
  const current = loadConfig(home);
  const next = clone(current);
  const changes: ConfigChange[] = [];
  for (const [key, value] of leaves) {
    const check = Object.hasOwn(CHECKS, key) ? CHECKS[key] : undefined;
    if (!check) throw Object.assign(new ChorusError('invalid_input', `没有这个设置项：${key}`), { field: key });
    const why = check(value);
    if (why) throw Object.assign(new ChorusError('invalid_input', `${key}：${why}`), { field: key });
    const from = getAt(current, key);
    if (from !== value) {
      setAt(next as unknown as Record<string, unknown>, key, value);
      changes.push({ key, from, to: value });
    }
  }
  for (const tier of ROUTE_TIERS) {
    const { vendor, effort } = next.routing[tier];
    if (effort && !EFFORTS[vendor].includes(effort)) {
      throw Object.assign(new ChorusError('invalid_input', `${vendor} 不支持 effort ${effort}`), { field: `routing.${tier}.effort` });
    }
  }
  if (changes.length) {
    const history = readHistory(home);
    const seq = (history[history.length - 1]?.seq ?? 0) + 1;
    history.push({ seq, ts: new Date().toISOString(), via: meta.via, changes });
    atomicWrite(configPath(home), JSON.stringify({ ...next, history: history.slice(-HISTORY_MAX) }, null, 2) + '\n');
  }
  return { config: next, changes };
}

// 最近的设置改动，新的在前
export function readConfigChanges(home: string, limit = 10): ConfigChangeRecord[] {
  return readHistory(home).slice(-limit).reverse();
}

// 同目录、随机名、独占创建的临时文件，再改名覆盖：不会跟随预先放好的链接去截断别的文件；
// 改名替换的是 config.json 这个路径本身，即使它被换成了链接，也不会写到链接目标里去
function atomicWrite(file: string, text: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
  writeFileSync(tmp, text, { encoding: 'utf8', flag: 'wx' });
  renameWithRetry(tmp, file);
}

/** @internal Atomically replace the destination, cleaning up the temporary file on failure. */
export function renameWithRetry(tmp: string, file: string, renameFn = renameSync, platform = process.platform): void {
  for (let attempt = 1; ; attempt++) {
    try {
      renameFn(tmp, file);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (platform === 'win32' && attempt < 10 && (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY')) {
        sleepSync(Math.min(attempt * 15, 120));
        continue;
      }
      try { unlinkSync(tmp); } catch { /* Keep the original rename error. */ }
      throw error;
    }
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function readLock(lock: string): string | null {
  try {
    return readFileSync(lock, 'utf8');
  } catch {
    return null;
  }
}

// 只有内容是空的或坏的锁才按时间判残留（创建后还没来得及写入持有者就崩了）
const LOCK_MALFORMED_STALE_MS = 10_000;

// 跨进程锁：锁文件里写着持有者的 pid 和随机数。
// 只有持有者进程确实不在了才清掉它的锁；释放时只删内容仍是自己的锁，不会误删别人新拿到的锁
// （原来按 10 秒时间戳判残留，慢 I/O 时会删掉仍有效的锁，2026-12-09 Codex 复查指出）。
export function withConfigLock<T>(home: string, fn: () => T): T {
  mkdirSync(home, { recursive: true });
  const lock = `${configPath(home)}.lock`;
  const mine = `${process.pid}:${randomBytes(8).toString('hex')}`;
  let held = false;
  for (let i = 0; i < 100 && !held; i++) {
    try {
      const fd = openSync(lock, 'wx');
      try {
        writeFileSync(fd, mine, 'utf8');
      } finally {
        closeSync(fd);
      }
      held = true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      const owner = readLock(lock);
      const pid = owner ? Number(owner.split(':')[0]) : NaN;
      let stale = false;
      if (Number.isInteger(pid) && pid > 0) stale = !alive(pid);
      else {
        try {
          stale = Date.now() - statSync(lock).mtimeMs > LOCK_MALFORMED_STALE_MS;
        } catch {
          stale = false;
        }
      }
      // 再读一次确认还是那把锁，才删
      if (stale && readLock(lock) === owner) {
        try {
          unlinkSync(lock);
        } catch {
          /* 别人刚清掉 */
        }
        continue;
      }
      sleepSync(20);
    }
  }
  if (!held) throw new ChorusError('invalid_state', '设置文件被另一个进程占用，稍后再试');
  try {
    return fn();
  } finally {
    if (readLock(lock) === mine) {
      try {
        unlinkSync(lock);
      } catch {
        /* 已不在 */
      }
    }
  }
}

export interface EffectiveRun {
  timeoutMs: number;
  maxTokens: number;
  model: string | undefined;
  effort: string | undefined;
  approvalTtlMinutes: number;
}

// 把一次派遣的参数补齐：命令行给了就用命令行的，否则用设置里的默认
export function effectiveRun(cfg: ChorusConfig, vendor: Vendor, given: { timeoutMs?: number; maxTokens?: number; model?: string; effort?: string }): EffectiveRun {
  const badModel = given.model === undefined ? null : modelName(given.model);
  if (badModel) throw new ChorusError('invalid_input', badModel);
  if (given.effort && !EFFORTS[vendor].includes(given.effort)) {
    throw new ChorusError('invalid_input', `${vendor} 的 effort 只能选 ${EFFORTS[vendor].join(' / ')}`);
  }
  return {
    timeoutMs: given.timeoutMs ?? parseDurationMs(cfg.dispatch.timeout) ?? 20 * 60_000,
    maxTokens: given.maxTokens ?? cfg.dispatch.maxTokens,
    model: given.model || cfg.dispatch.models[vendor] || undefined,
    effort: given.effort || undefined,
    approvalTtlMinutes: cfg.approvals.ttlMinutes,
  };
}

export function selectRoute(cfg: ChorusConfig, vendor?: string, tier?: string): ModelRoute {
  if (tier !== undefined) {
    if (vendor !== undefined) throw new ChorusError('invalid_input', '请选一个派遣档位，或直接指定 Agent');
    const match = ROUTE_TIERS.find((t) => t === tier);
    if (!match) throw new ChorusError('invalid_input', '派遣档位只能选 quick / balanced / deep');
    return cfg.routing[match];
  }
  const match = VENDOR_KEYS.find((v) => v === vendor);
  if (!match) throw new ChorusError('invalid_input', '请选择 Agent（codex / claude / agy）或派遣档位');
  return { vendor: match, model: '', effort: '' };
}
