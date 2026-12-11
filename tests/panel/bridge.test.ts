import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChorusStore } from '../../src/core/store.js';
import { effectiveRun, loadConfig, selectRoute } from '../../src/core/config.js';
import { runBridge } from '../../src/panel/bridge.js';
import { NativeUsage } from '../../src/panel/native-usage.js';
import { ProviderQuotas } from '../../src/panel/provider-quotas.js';
import type { NativeUsageView, OverviewView, ProviderQuotasView, QuotaWindow, SettingsView, TaskDetailView } from '../../src/panel/types.js';
import { seedPanelDemo, type SeedResult } from './seed.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const TMP = path.join(ROOT, '.chorus-dev', 'tmp');

type Msg = { type: string; id?: number | null; result?: unknown; error?: { code: string; message: string; field?: string }; [k: string]: unknown };

let dir: string;
let home: string;
let seed: SeedResult;

beforeEach(() => {
  mkdirSync(TMP, { recursive: true });
  dir = mkdtempSync(path.join(TMP, 'bridge-'));
  home = path.join(dir, 'home');
  seed = seedPanelDemo(home, new Date(Date.now() - 60_000));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

// 进程内起一个 bridge：输入输出换成内存管道，按行收消息
function startBridge(at = home) {
  const input = new PassThrough();
  const output = new PassThrough();
  const msgs: Msg[] = [];
  let buf = '';
  output.setEncoding('utf8');
  output.on('data', (chunk: string) => {
    buf += chunk;
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      msgs.push(JSON.parse(buf.slice(0, i)) as Msg);
      buf = buf.slice(i + 1);
    }
  });
  const done = runBridge({ home: at, input, output, pollMs: 20, version: 'test' });
  const waitFor = (pred: (m: Msg) => boolean, timeoutMs = 4000): Promise<Msg> =>
    new Promise((resolve, reject) => {
      const t0 = Date.now();
      const check = () => {
        const hit = msgs.find(pred);
        if (hit) return resolve(hit);
        if (Date.now() - t0 > timeoutMs) return reject(new Error(`等不到消息，已收到：${msgs.map((m) => m.type).join(',')}`));
        setTimeout(check, 10);
      };
      check();
    });
  let nextId = 1;
  const send = (line: string) => input.write(`${line}\n`);
  const call = async (method: string, params?: unknown): Promise<Msg> => {
    const id = nextId++;
    send(JSON.stringify(params === undefined ? { id, method } : { id, method, params }));
    return waitFor((m) => (m.type === 'result' || m.type === 'error') && m.id === id);
  };
  const close = async () => {
    input.end();
    await done;
  };
  return { msgs, call, send, waitFor, close, done };
}

it('returns the ordered provider snapshots with native usage and routing', async () => {
  const quota: QuotaWindow = {
    vendor: 'codex', key: 'codex:primary', label: 'Codex', minutes: 300, usedPercent: 40,
    resetsAt: new Date(Date.now() + 60_000).toISOString(), reportedAt: Date.now(),
  };
  const scan = vi.spyOn(NativeUsage.prototype, 'refresh').mockResolvedValue();
  const windows = vi.spyOn(NativeUsage.prototype, 'getQuotas').mockReturnValue([quota]);
  const refresh = vi.spyOn(ProviderQuotas.prototype, 'refresh');
  const b = startBridge();
  try {
    expect(refresh).toHaveBeenCalledTimes(1);
    const first = (await b.call('providerQuotas')).result as ProviderQuotasView;
    expect(first.routing).toEqual(loadConfig(home).routing);
    expect(first.providers.map(p => [p.vendor, p.status])).toEqual([
      ['codex', 'ok'], ['claude', 'unavailable'], ['agy', 'unavailable'],
    ]);
    expect(first.providers[0]).toEqual({
      vendor: 'codex', status: 'ok', plan: null, note: null, updatedAt: quota.reportedAt, windows: [quota],
    });
    expect((await b.call('providerQuotas', { force: true })).result).toEqual(first);
    expect(refresh).toHaveBeenCalledWith(true);
    const native = (await b.call('nativeUsage', { vendor: 'claude' })).result as NativeUsageView;
    expect(native.providerQuotas).toEqual(first.providers);
    expect(native.quotas).toEqual([quota]);
    expect(native.daily[0]?.byVendor).toEqual({ codex: 0, claude: 0, agy: 0 });
    expect(native.sessions).toEqual([]);
    expect(scan).toHaveBeenCalledTimes(3);
    expect((await b.call('providerQuotas', { force: 'true' })).error).toMatchObject({ code: 'invalid_input', field: 'force' });
  } finally {
    await b.close();
    scan.mockRestore();
    windows.mockRestore();
    refresh.mockRestore();
  }
});

describe('桌面应用的数据通道（bridge）', () => {
  it('启动先发 ready（协议版本、数据目录），随后推一次 changed，带计数和「需要你」列表', async () => {
    const b = startBridge();
    try {
      const ready = await b.waitFor((m) => m.type === 'ready');
      expect(ready).toMatchObject({ protocol: 1, version: 'test', home: path.resolve(home), isDefaultHome: false });
      expect(String(ready.cliScript)).toMatch(/dist[\\/]cli[\\/]index\.js$/);
      const changed = await b.waitFor((m) => m.type === 'changed');
      const counts = changed.counts as { attention: number; running: number };
      const attention = changed.attention as { key: string; kind: string }[];
      expect(counts.attention).toBe(attention.length);
      expect(attention[0]).toMatchObject({ key: `approval:${seed.pendingApprovalId}`, kind: 'approval' });
    } finally {
      await b.close();
    }
  });

  it('只读方法都能调，形状和原来的面板接口一致', async () => {
    const b = startBridge();
    try {
      const overview = (await b.call('overview')).result as OverviewView;
      expect(overview.attention.length).toBeGreaterThan(0);
      expect(overview.home).toBe(path.resolve(home));
      const tasks = (await b.call('tasks', { status: 'all' })).result as { taskId: string }[];
      expect(tasks.map((t) => t.taskId)).toContain(seed.tasks.checkout);
      const task = (await b.call('task', { taskId: seed.tasks.checkout })).result as TaskDetailView;
      expect(task.taskId).toBe(seed.tasks.checkout);
      const page = (await b.call('dispatches', { limit: 2 })).result as { items: { dispatchId: number }[]; nextBefore: number | null };
      expect(page.items).toHaveLength(2);
      expect(page.nextBefore).not.toBeNull();
      const detail = (await b.call('dispatch', { dispatchId: page.items[0]!.dispatchId })).result as { dispatch: { dispatchId: number } };
      expect(detail.dispatch.dispatchId).toBe(page.items[0]!.dispatchId);
      expect(((await b.call('activity', { limit: 3 })).result as { items: unknown[] }).items).toHaveLength(3);
      expect(((await b.call('usage', { days: 7 })).result as { days: number }).days).toBe(7);
      const rev = (await b.call('rev')).result as { rev: string; counts: { attention: number } };
      expect(rev.counts.attention).toBe(overview.attention.length);
    } finally {
      await b.close();
    }
  });

  it('没有批准、派遣这类方法；坏请求只回错误，不会把进程弄崩', async () => {
    const b = startBridge();
    try {
      for (const method of ['approve', 'deny', 'dispatch_create', 'abandon', 'constructor', '__proto__', 'toString']) {
        const r = await b.call(method, { approvalId: seed.pendingApprovalId });
        expect(r.type).toBe('error');
        expect(r.error!.message).toMatch(/没有这个方法/);
      }
      b.send('不是 JSON');
      expect((await b.waitFor((m) => m.type === 'error' && m.id === null)).error!.message).toMatch(/JSON/);
      expect((await b.call('task', { taskId: '../../etc' })).error).toMatchObject({ code: 'invalid_input', field: 'taskId' });
      expect((await b.call('dispatches', { limit: -1 })).error).toMatchObject({ field: 'limit' });
      expect((await b.call('tasks', [])).error!.message).toMatch(/params/);
      // 出过错之后照常工作
      expect((await b.call('rev')).type).toBe('result');
      // 审批还在等人批：通道没有任何办法替人批
      const store = ChorusStore.open({ home });
      try {
        expect(store.getApproval(seed.pendingApprovalId).status).toBe('pending');
      } finally {
        store.close();
      }
    } finally {
      await b.close();
    }
  });

  it('改设置：校验失败带字段；成功后写 config.json 和改动历史（via=desktop），不写主库', async () => {
    const b = startBridge();
    try {
      const bad = await b.call('updateSettings', { patch: { approvals: { ttlMinutes: 1 } } });
      expect(bad.error).toMatchObject({ field: 'approvals.ttlMinutes' });
      const ok = await b.call('updateSettings', { patch: { approvals: { ttlMinutes: 90 } } });
      const view = ok.result as SettingsView;
      expect(view.values.approvals.ttlMinutes).toBe(90);
      expect(view.recentChanges[0]).toMatchObject({ event: 'settings_changed', detail: { via: 'desktop', changes: [{ key: 'approvals.ttlMinutes', from: 60, to: 90 }] } });
      expect(JSON.parse(readFileSync(path.join(home, 'config.json'), 'utf8')).approvals.ttlMinutes).toBe(90);
      const store = ChorusStore.open({ home });
      try {
        expect(store.auditLog({ event: 'settings_changed' })).toHaveLength(0);
      } finally {
        store.close();
      }
    } finally {
      await b.close();
    }
  });

  it('保存模型档位，派遣解析得到对应 Agent、模型和 effort', async () => {
    const bridge = startBridge();
    try {
      const invalid = await bridge.call('updateModelRoutes', { routes: { deep: { vendor: 'claude', effort: 'minimal' } } });
      expect(invalid.error).toMatchObject({ field: 'routing.deep.effort' });
      const valid = await bridge.call('updateModelRoutes', { routes: { deep: { vendor: 'claude', model: 'claude-test', effort: 'high' } } });
      expect(valid.result).toMatchObject({ deep: { vendor: 'claude', model: 'claude-test', effort: 'high' } });
      const cfg = loadConfig(home);
      const route = selectRoute(cfg, undefined, 'deep');
      expect(effectiveRun(cfg, route.vendor, route)).toMatchObject({ model: 'claude-test', effort: 'high' });
      expect(effectiveRun(cfg, route.vendor, { ...route, effort: 'medium' }).effort).toBe('medium');
      expect(() => effectiveRun(cfg, route.vendor, { effort: 'not-valid' })).toThrow();
    } finally {
      await bridge.close();
    }
  });

  it('别的进程写了库：推一条新的 changed', async () => {
    const b = startBridge();
    try {
      const first = await b.waitFor((m) => m.type === 'changed');
      const store = ChorusStore.open({ home });
      try {
        store.postEntry({ taskId: seed.tasks.checkout, kind: 'milestone', body: '外部进程写了一条', author: 'test' });
      } finally {
        store.close();
      }
      const second = await b.waitFor((m) => m.type === 'changed' && m.rev !== first.rev);
      expect(second.rev).not.toBe(first.rev);
    } finally {
      await b.close();
    }
  });

  it('数据目录还没建库：一切为空，也不替用户建库', async () => {
    const empty = path.join(dir, 'empty-home');
    const b = startBridge(empty);
    try {
      const changed = await b.waitFor((m) => m.type === 'changed');
      expect(changed.counts).toEqual({ attention: 0, running: 0 });
      const overview = (await b.call('overview')).result as OverviewView;
      expect(overview.tasks).toEqual([]);
      expect(overview.starterActions.length).toBeGreaterThan(0);
      expect(existsSync(path.join(empty, 'chorus.db'))).toBe(false);
    } finally {
      await b.close();
    }
  });

  it('真实的 chorus bridge 子进程：标准输出只有协议行；关掉标准输入就自己退出', async () => {
    const child = spawn(process.execPath, ['--import', 'tsx', path.join(ROOT, 'src', 'cli', 'index.ts'), 'bridge', '--home', home], {
      cwd: ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (c: string) => (out += c));
    const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
    const t0 = Date.now();
    while (!out.includes('"type":"changed"') && Date.now() - t0 < 15_000) await new Promise((r) => setTimeout(r, 50));
    child.stdin.write(`${JSON.stringify({ id: 7, method: 'rev' })}\n`);
    while (!out.includes('"id":7') && Date.now() - t0 < 15_000) await new Promise((r) => setTimeout(r, 50));
    child.stdin.end();
    expect(await exited).toBe(0);
    const lines = out.trim().split('\n');
    const parsed = lines.map((l) => JSON.parse(l) as Msg);
    expect(parsed[0]!.type).toBe('ready');
    expect(parsed.some((m) => m.type === 'result' && m.id === 7)).toBe(true);
  }, 30_000);
});
