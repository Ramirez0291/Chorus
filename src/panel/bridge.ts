import { createInterface } from 'node:readline';
import path from 'node:path';
import { applyConfigPatch, configPath, EFFORTS, loadConfig } from '../core/config.js';
import { defaultHome, resolveDbPath } from '../core/db.js';
import { ChorusError, VENDORS } from '../core/types.js';
import { SecretDetectedError } from '../memory/secret-guard.js';
import { CommandBuilder, cliScriptPath, detectCliPrefix } from './commands.js';
import { settingsView } from './env.js';
import { FlowService, changesText, type FlowExportFormat } from '../flow/index.js';
import { MemoryBridgeController } from './memory-bridge.js';
import { NativeUsage } from './native-usage.js';
import { ProviderQuotas } from './provider-quotas.js';
import { ReadOnlyDb } from './readonly.js';
import { recap } from './recap.js';
import { detectedClients } from './connect.js';
import type { AttentionItem, NativeUsageView, ProviderQuotasView } from './types.js';
import { PanelViews } from './views.js';

// 桌面应用的数据通道（chorus bridge）。
// 桌面应用把它当子进程启动，经标准输入输出一行一个 JSON 对话：
//   请求  {"id":1,"method":"overview","params":{...}}
//   回复  {"type":"result","id":1,"result":...} 或 {"type":"error","id":1,"error":{code,message,field?}}
//   事件  {"type":"ready",...} 启动时一次；{"type":"changed",...} 数据、设置有变化或每过半分钟一次
// 不开任何网络端口：管道只有父进程拿得到，没有登录、跨站请求、DNS rebinding 这些问题。
// 和原来的面板一样只读：数据库用只读连接打开，唯一的写操作是改设置（config.json，带改动历史）。
// 没有批准、派遣、放弃之类的方法——这些只能人在终端里做。

export const BRIDGE_PROTOCOL = 1;
const MAX_LINE_CHARS = 1_000_000;
const TASK_ID = /^[A-Za-z0-9_-]{1,64}$/;
const QUOTA_WAIT_MS = 750;
const TIDY_CHECK_MS = 60_000;

export interface BridgeOptions {
  home?: string;
  input: NodeJS.ReadableStream;
  output: NodeJS.WritableStream;
  now?: () => Date;
  /** 多久查一次库有没有新提交，默认 1 秒（只是一次 PRAGMA 和一次 stat） */
  pollMs?: number;
  version?: string;
  /** 可选覆盖信息流图的原生日志目录与缓存（测试隔离用） */
  flowSources?: { claude?: readonly string[]; agy?: readonly string[]; codex?: readonly string[] };
}

export interface ChangedEvent {
  type: 'changed';
  rev: string;
  serverTime: string;
  counts: { attention: number; running: number };
  /** 桌面应用靠它决定托盘角标和要不要弹通知，不必再单独拉一次总览 */
  attention: AttentionItem[];
}

type Params = Record<string, unknown>;

class BadRequest extends Error {
  constructor(
    message: string,
    readonly field?: string,
  ) {
    super(message);
  }
}

function plain(err: ChorusError): string {
  return err.message.startsWith(`${err.code}: `) ? err.message.slice(err.code.length + 2) : err.message;
}

function optInt(p: Params, key: string): number | undefined {
  const v = p[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'number' || !Number.isInteger(v) || v <= 0) throw new BadRequest(`${key} 要是正整数`, key);
  return v;
}

function optStr(p: Params, key: string, max = 64): string | undefined {
  const v = p[key];
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string' || v.length > max) throw new BadRequest(`${key} 要是不超过 ${max} 字的字符串`, key);
  return v;
}

export async function runBridge(opts: BridgeOptions): Promise<void> {
  const home = path.resolve(opts.home ?? defaultHome());
  const isDefaultHome = path.resolve(defaultHome()) === home;
  const now = opts.now ?? (() => new Date());
  const out = opts.output;
  const db = new ReadOnlyDb(resolveDbPath({ home }));
  const nativeUsage = new NativeUsage();
  const probeLifetime = new AbortController();
  const providerQuotas = new ProviderQuotas({ signal: probeLifetime.signal });
  const memoryCtrl = new MemoryBridgeController(home, now);
  const flowService = new FlowService({
    home,
    now: () => now().getTime(),
    cliPrefix: loadConfig(home).panel.cliPrefix,
    sources: opts.flowSources,
  });
  const views = new PanelViews(db, {
    home,
    isDefaultHome,
    now,
    commands: () => new CommandBuilder(detectCliPrefix(loadConfig(home).panel.cliPrefix), home),
  });

  let closed = false;
  // 父进程先走了（管道断开）就不再写，免得 EPIPE 把进程带崩
  out.on('error', () => {
    closed = true;
  });
  const send = (msg: unknown): void => {
    if (closed) return;
    out.write(`${JSON.stringify(msg)}\n`);
  };

  const snapshot = (rev: string) => ({ rev, serverTime: now().toISOString(), counts: views.counts() });
  const scans = new Map<number, ReturnType<FlowService['week']>>();
  const scan = (week: number) => {
    const running = scans.get(week);
    if (running) return running;
    const pending = (week === -1 ? flowService.week(0,3) : flowService.week(week)).finally(() => scans.delete(week));
    scans.set(week, pending);
    return pending;
  };

  const methods = new Map<string, (p: Params) => unknown>([
    ['overview', () => views.overview()],
    ['recap', p => recap(db, now(), Math.min(90, optInt(p, 'days') ?? 7), Math.min(1000, optInt(p, 'limit') ?? 100))],
    [
      'tasks',
      (p) => {
        const status = optStr(p, 'status') ?? 'open';
        if (!['open', 'done', 'cancelled', 'all'].includes(status)) throw new BadRequest('status 只能是 open / done / cancelled / all', 'status');
        return views.tasks(status as 'open');
      },
    ],
    [
      'task',
      (p) => {
        const taskId = optStr(p, 'taskId');
        if (!taskId || !TASK_ID.test(taskId)) throw new BadRequest('taskId 不对', 'taskId');
        return views.task(taskId);
      },
    ],
    [
      'dispatches',
      (p) =>
        views.dispatches({
          limit: optInt(p, 'limit'),
          before: optInt(p, 'before'),
          vendor: optStr(p, 'vendor'),
          status: optStr(p, 'status'),
          task: optStr(p, 'task'),
        }),
    ],
    [
      'dispatch',
      (p) => {
        const id = optInt(p, 'dispatchId');
        if (id === undefined) throw new BadRequest('缺 dispatchId', 'dispatchId');
        return views.dispatch(id);
      },
    ],
    [
      'activity',
      (p) =>
        views.activity({
          limit: optInt(p, 'limit'),
          before: optInt(p, 'before'),
          task: optStr(p, 'task'),
          dispatch: optInt(p, 'dispatch'),
          event: optStr(p, 'event'),
        }),
    ],
    ['usage', (p) => views.usage(optInt(p, 'days') ?? 14)],
    ['nativeUsage', async (p): Promise<NativeUsageView> => {
      const vendor = optStr(p, 'vendor');
      const selected = VENDORS.find((v) => v === vendor);
      if (vendor && !selected) throw new BadRequest('未知 Agent', 'vendor');
      const at = now();
      const refreshAll = Promise.all([nativeUsage.refresh(at.getTime()), providerQuotas.refresh()]);
      if (nativeUsage.indexing || providerQuotas.loading) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<void>((resolve) => { timer = setTimeout(resolve, 1800); });
        await Promise.race([refreshAll, timeout]).finally(() => clearTimeout(timer));
      }
      const report = nativeUsage.report(at, Math.min(90, Math.max(1, optInt(p, 'days') ?? 1)), selected, db);
      return { ...report, providerQuotas: providerQuotas.getSummary(report.quotas) };
    }],
    ['providerQuotas', async (p): Promise<ProviderQuotasView> => {
      if (p.force !== undefined && typeof p.force !== 'boolean') throw new BadRequest('force 必须是布尔值', 'force');
      const wait = p.force === true || providerQuotas.loading || nativeUsage.indexing;
      const refresh = Promise.all([providerQuotas.refresh(p.force === true), nativeUsage.refresh(now().getTime())]);
      if (wait) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<void>(resolve => { timer = setTimeout(resolve, QUOTA_WAIT_MS); });
        await Promise.race([refresh, timeout]).finally(() => clearTimeout(timer));
      }
      return { providers: providerQuotas.getSummary(nativeUsage.getQuotas(now().getTime())), routing: loadConfig(home).routing };
    }],
    ['modelRoutes', () => ({ routes: loadConfig(home).routing, efforts: EFFORTS })],
    ['updateModelRoutes', (p) => {
      if (!p.routes || typeof p.routes !== 'object' || Array.isArray(p.routes)) throw new BadRequest('缺少档位设置', 'routes');
      return applyConfigPatch(home, { routing: p.routes }, { via: 'desktop' }).config.routing;
    }],
    ['settings', () => settingsView(home)],
    [
      'updateSettings',
      (p) => {
        // 改动历史和设置一起写进 config.json，不打开主库
        applyConfigPatch(home, p.patch, { via: 'desktop' });
        return settingsView(home);
      },
    ],
    // ---- 集中本地记忆、Agent 人格、全局规则与环境诊断 ----
    ['memoryOverview', (p) => memoryCtrl.overview(p)],
    ['memoryList', (p) => memoryCtrl.queryItems(p)],
    ['memoryGet', (p) => memoryCtrl.getMemory(p)],
    ['memoryCreate', (p) => memoryCtrl.createMemory(p)],
    ['memoryUpdate', (p) => memoryCtrl.updateMemory(p)],
    ['memoryConfirm', (p) => memoryCtrl.confirmMemory(p)],
    ['memoryMoveZone', (p) => memoryCtrl.moveZone(p)],
    ['memoryDeprecate', (p) => memoryCtrl.deprecateMemory(p)],
    ['memoryRestore', (p) => memoryCtrl.restoreMemory(p)],
    ['memoryMarkDisputed', (p) => memoryCtrl.markDisputed(p)],
    ['memoryDelete', (p) => memoryCtrl.deleteMemory(p)],
    ['memoryTidy', () => memoryCtrl.tidy()],
    ['memorySettle', (p) => memoryCtrl.settle(p)],
    ['memoryRebuildIndex', () => memoryCtrl.rebuildIndex()],
    ['memoryRefreshShallow', () => memoryCtrl.refreshShallow()],
    ['memoryUpdateSettings', (p) => memoryCtrl.updateMemorySettings(p)],
    ['memoryImport', (p) => memoryCtrl.importFromFolder(p)],
    [
      'taskMemories',
      (p) => {
        const taskId = optStr(p, 'taskId');
        if (!taskId || !TASK_ID.test(taskId)) throw new BadRequest('taskId 不对', 'taskId');
        return memoryCtrl.relevantForTask(views.task(taskId), optInt(p, 'limit') ?? 5);
      },
    ],
    ['personasOverview', () => memoryCtrl.personasOverview()],
    ['detectedClients', () => detectedClients()],
    ['connectClient', p => {
      if (!isDefaultHome) throw new BadRequest('自定义数据目录无法自动接入');
      return memoryCtrl.connectClient(p);
    }],
    ['personaSave', (p) => memoryCtrl.savePersona(p)],
    ['personaCreateFromPreset', (p) => memoryCtrl.createPersonaFromPreset(p)],
    ['personaDuplicate', (p) => memoryCtrl.duplicatePersona(p)],
    ['personaDelete', (p) => memoryCtrl.deletePersona(p)],
    ['agentPersonaUpdate', (p) => memoryCtrl.updateAgentPersona(p)],
    ['personaSync', (p) => memoryCtrl.syncPersonas(p)],
    ['ruleSave', (p) => memoryCtrl.saveRule(p)],
    ['ruleDelete', (p) => memoryCtrl.deleteRule(p)],
    ['doctor', () => memoryCtrl.doctor()],
    // ---- 项目可交互信息流图（只读多源聚合 + 派生缓存 + 脱敏导出） ----
    ['flowProjects', (p) => flowService.listProjects({ days: optInt(p, 'days') ?? 7 })],
    ['week', p => scan(optInt(p, 'days') === 3 ? -1 : Math.min(4, optInt(p, 'week') ?? 1) - 1)],
    ['weekSource', p => flowService.weekSource(optStr(p,'ref') ?? '')],
    [
      'projectFlow',
      (p) => {
        if (p.includePrivateMemory !== undefined && typeof p.includePrivateMemory !== 'boolean') {
          throw new BadRequest('includePrivateMemory 必须是布尔值', 'includePrivateMemory');
        }
        return flowService.getProjectFlow({
          projectId: optStr(p, 'projectId', 512),
          repoPath: optStr(p, 'repoPath', 512),
          taskId: optStr(p, 'taskId', 64),
          sessionId: optStr(p, 'sessionId', 160),
          days: optInt(p, 'days') ?? 7,
          includePrivateMemory: p.includePrivateMemory === true,
        });
      },
    ],
    [
      'projectChanges',
      async (p) => {
        const repoPath = optStr(p, 'repoPath', 512);
        const projectId = optStr(p, 'projectId', 512);
        if (!repoPath && !projectId) throw new BadRequest('缺少 repoPath', 'repoPath');
        const changes = await flowService.getProjectChanges({ repoPath, projectId, days: optInt(p, 'days') });
        return p.text === true ? changesText(changes) : changes;
      },
    ],
    [
      'flowNodeDetail',
      (p) => {
        const projectId = optStr(p, 'projectId', 512);
        const nodeId = optStr(p, 'nodeId', 256);
        if (!projectId) throw new BadRequest('缺少 projectId', 'projectId');
        if (!nodeId) throw new BadRequest('缺少 nodeId', 'nodeId');
        return flowService.getNodeDetail({ projectId, nodeId, days: optInt(p, 'days') ?? 7 });
      },
    ],
    [
      'exportFlow',
      (p) => {
        const projectId = optStr(p, 'projectId', 512);
        const format = optStr(p, 'format', 16);
        if (!projectId) throw new BadRequest('缺少 projectId', 'projectId');
        if (!format || !['svg', 'html', 'mermaid', 'json'].includes(format)) {
          throw new BadRequest('format 只能是 svg / html / mermaid / json', 'format');
        }
        if (p.redact !== undefined && typeof p.redact !== 'boolean') {
          throw new BadRequest('redact 必须是布尔值', 'redact');
        }
        return flowService.exportFlow({
          projectId,
          format: format as FlowExportFormat,
          days: optInt(p, 'days') ?? 7,
          redact: p.redact !== false,
        });
      },
    ],
    ['rev', () => snapshot(views.rev(configPath(home)))],
  ]);

  const handle = async (line: string): Promise<void> => {
    if (line.trim() === '') return;
    let id: number | null = null;
    try {
      if (line.length > MAX_LINE_CHARS) throw new BadRequest('请求太长');
      let req: unknown;
      try {
        req = JSON.parse(line);
      } catch {
        throw new BadRequest('请求不是合法的 JSON');
      }
      if (!req || typeof req !== 'object' || Array.isArray(req)) throw new BadRequest('请求要是 JSON 对象');
      const r = req as { id?: unknown; method?: unknown; params?: unknown };
      if (typeof r.id !== 'number' || !Number.isInteger(r.id) || r.id < 0) throw new BadRequest('id 要是非负整数');
      id = r.id;
      const fn = typeof r.method === 'string' ? methods.get(r.method) : undefined;
      if (!fn) throw new BadRequest(`没有这个方法：${String(r.method)}`);
      if (r.params !== undefined && (r.params === null || typeof r.params !== 'object' || Array.isArray(r.params))) throw new BadRequest('params 要是 JSON 对象');
      const result = await fn((r.params as Params | undefined) ?? {});
      send({ type: 'result', id, result });
    } catch (err) {
      if (err instanceof BadRequest) {
        send({ type: 'error', id, error: err.field ? { code: 'invalid_input', message: err.message, field: err.field } : { code: 'invalid_input', message: err.message } });
      } else if (err instanceof SecretDetectedError) {
        send({ type: 'error', id, error: { code: 'secret_detected', message: err.message } });
      } else if (err instanceof ChorusError) {
        const field = (err as ChorusError & { field?: string }).field;
        send({ type: 'error', id, error: field ? { code: err.code, message: plain(err), field } : { code: err.code, message: plain(err) } });
      } else {
        process.stderr.write(`[chorus bridge] ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
        send({ type: 'error', id, error: { code: 'internal', message: err instanceof Error ? err.message : String(err) } });
      }
    }
  };

  // 库有新提交、设置文件被改、或者过了半分钟（审批倒计时会自己过期），rev 都会变：变了就推一次 changed
  let lastRev = '';
  let tidyCheckedAt = 0;
  const tick = (): void => {
    try {
      const at = now().getTime();
      if (at - tidyCheckedAt >= TIDY_CHECK_MS) {
        tidyCheckedAt = at;
        memoryCtrl.tidyIfDue();
      }
      const rev = views.rev(configPath(home));
      if (rev === lastRev) return;
      lastRev = rev;
      const s = snapshot(rev);
      const event: ChangedEvent = { type: 'changed', ...s, attention: views.attention() };
      send(event);
    } catch (err) {
      process.stderr.write(`[chorus bridge] 轮询出错：${err instanceof Error ? err.message : String(err)}\n`);
    }
  };

  send({
    type: 'ready',
    protocol: BRIDGE_PROTOCOL,
    version: opts.version ?? '0.0.0',
    home,
    isDefaultHome,
    pid: process.pid,
    node: process.execPath,
    nodeVersion: process.version,
    cliScript: cliScriptPath(),
  });
  tick();
  void providerQuotas.refresh();
  const timer = setInterval(tick, opts.pollMs ?? 1000);

  const rl = createInterface({ input: opts.input, crlfDelay: Infinity });
  const pending = new Set<Promise<void>>();
  try {
    for await (const line of rl) {
      const p = handle(line).finally(() => pending.delete(p));
      pending.add(p);
    }
    await Promise.all(pending);
  } finally {
    // 父进程关了管道（桌面应用退出）：停轮询、关库，进程自然结束
    closed = true;
    probeLifetime.abort();
    clearInterval(timer);
    rl.close();
    flowService.close();
    memoryCtrl.close();
    db.close();
  }
}
