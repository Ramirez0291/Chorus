// runner 端到端：假适配器 + 真 git 仓库 + 真 worktree
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ChorusStore } from '../../src/core/store.js';
import type { Adapter, AdapterRunInput, AdapterRunResult } from '../../src/core/types.js';
import { branchName, runDispatch, scanOrphans } from '../../src/runner.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const TMP = path.join(ROOT, '.chorus-dev', 'tmp');

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

function report(obj: Record<string, unknown>): string {
  return `做完了。\n<chorus-report>\n${JSON.stringify(obj)}\n</chorus-report>`;
}

type Behavior = (input: AdapterRunInput, call: number) => Promise<Partial<AdapterRunResult>> | Partial<AdapterRunResult>;

function fakeAdapter(behavior: Behavior): Adapter & { calls: AdapterRunInput[] } {
  const calls: AdapterRunInput[] = [];
  return {
    vendor: 'codex',
    capabilities: { observable: true, askable: false, approvable: false, interruptible: true, resumable: true },
    calls,
    isAvailable: async () => true,
    async run(input) {
      calls.push(input);
      input.onSpawn?.(424242);
      const r = await behavior(input, calls.length);
      return {
        outcome: 'completed',
        nativeSessionId: input.resumeSessionId ?? `sess-${calls.length}`,
        resumed: !!input.resumeSessionId,
        finalText: report({ status: 'done', summary: 'ok' }),
        exitCode: 0,
        stderrTail: '',
        pid: 424242,
        ...r,
      };
    },
  };
}

let dir: string;
let home: string;
let repo: string;
let store: ChorusStore;

beforeEach(() => {
  mkdirSync(TMP, { recursive: true });
  dir = mkdtempSync(path.join(TMP, 'runner-'));
  home = path.join(dir, 'home');
  repo = path.join(dir, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'chorus-test');
  git(repo, 'config', 'user.email', 'chorus-test@example.invalid');
  writeFileSync(path.join(repo, 'price.css'), '.price { display: none; }\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');
  store = ChorusStore.open({ home });
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('runner', () => {
  it('进程清理出错时标为结果未知，不会永远显示运行中', async () => {
    const { taskId } = store.createTask({ title:'t', goal:'g', repoPath:repo });
    const adapter = fakeAdapter(() => { throw Error('stop failed'); });
    const result = await runDispatch(store, {taskId, vendor:'agy', mode:'read'}, {adapterFor: () => adapter, home});
    expect(result.dispatch).toMatchObject({status:'unknown', error:expect.stringContaining('stop failed')});
  });

  it.each(['cancel','missing','question'])('写入时 %s 不提交工作区', async scenario => {
    const {taskId} = store.createTask({ title:'t', goal:'g', repoPath:repo });
    let committed = false;
    const adapter = fakeAdapter(() => ({ finalText: scenario === 'missing' ? 'no report' : report({status:scenario === 'cancel' ? 'done' : 'question'}) }));
    const result = await runDispatch(store, {taskId, vendor:'codex', mode:'write'}, {
      adapterFor: () => adapter, home,
      worktree: {
        isGitRepo: async () => true,
        createWorktree: async () => ({path:repo,branch:'test',baseCommit:'abc'}),
        worktreeDiff: async () => {
          if (scenario === 'cancel') store.abandonDispatch(taskId, store.getTask(taskId).activeDispatchId!);
          return {stat:'',patch:'',filesChanged:1};
        },
        commitAll: async () => { committed = true; return 'sha'; },
      }
    });
    expect(result.dispatch.status).toBe(scenario === 'cancel' ? 'abandoned' : 'unknown');
    expect(committed).toBe(false);
  });
  it('读派遣：回报写上布告板、产生通知、确认交付推进游标（自己写的条目不回放）', async () => {
    const task = store.createTask({ title: '审查', goal: '看看 price.css', repoPath: repo });
    store.postEntry({ taskId: task.taskId, kind: 'contract', body: '窄屏下价格必须可见', author: 'rami' });
    const adapter = fakeAdapter(() => ({
      finalText: report({ status: 'done', summary: '发现 display:none', milestones: ['定位到 .price'], questions: ['要不要兼容 IE？'] }),
    }));
    const r = await runDispatch(store, { taskId: task.taskId, vendor: 'codex', mode: 'read' }, { adapterFor: () => adapter, home });
    expect(r.dispatch.status).toBe('succeeded');
    expect(adapter.calls[0]!.cwd).toBe(path.resolve(repo));
    expect(adapter.calls[0]!.prompt).toContain('窄屏下价格必须可见');
    const brief = store.taskBrief(task.taskId);
    expect(brief.milestones[0]?.author).toBe(`codex#d${r.dispatch.dispatchId}`);
    expect(brief.openQuestions).toHaveLength(1);
    expect(store.pullNotifications().map((n) => n.kind).sort()).toEqual(['completed', 'question']);
    const sess = store.getProviderSession(task.taskId, 'codex');
    expect(sess?.nativeSessionId).toBe('sess-1');
    expect(sess?.lastSyncedBoardSeq).toBe(store.lastSeq(task.taskId));
    expect(existsSync(path.join(home, 'logs', `d${r.dispatch.dispatchId}.final.md`))).toBe(true);
  });

  it('第二次找同一家：续原生会话，只推增量约束', async () => {
    const task = store.createTask({ title: 't', goal: 'g', repoPath: repo });
    store.postEntry({ taskId: task.taskId, kind: 'contract', body: '旧约束A', author: 'rami' });
    const adapter = fakeAdapter(() => ({}));
    await runDispatch(store, { taskId: task.taskId, vendor: 'codex', mode: 'read' }, { adapterFor: () => adapter, home });
    store.postEntry({ taskId: task.taskId, kind: 'contract', body: '长币种标签也不能截断', author: 'agy' });
    const r2 = await runDispatch(store, { taskId: task.taskId, vendor: 'codex', mode: 'read' }, { adapterFor: () => adapter, home });
    expect(r2.handoffMode).toBe('resume');
    expect(r2.resumed).toBe(true);
    expect(adapter.calls[1]!.resumeSessionId).toBe('sess-1');
    expect(adapter.calls[1]!.prompt).toContain('长币种标签也不能截断');
    expect(adapter.calls[1]!.prompt).not.toContain('旧约束A');
  });

  it('原生会话续不上：丢游标，同一次派遣里用新会话重来', async () => {
    const task = store.createTask({ title: 't', goal: 'g', repoPath: repo });
    store.confirmDelivery({ taskId: task.taskId, vendor: 'codex', workdir: repo, nativeSessionId: 'dead', uptoSeq: 0 });
    const adapter = fakeAdapter((input) =>
      input.resumeSessionId ? { outcome: 'failed', resumed: false, nativeSessionId: null, finalText: '', exitCode: 1, stderrTail: 'no rollout found' } : {},
    );
    const r = await runDispatch(store, { taskId: task.taskId, vendor: 'codex', mode: 'read' }, { adapterFor: () => adapter, home });
    expect(adapter.calls).toHaveLength(2);
    expect(adapter.calls[1]!.resumeSessionId).toBeNull();
    expect(r.dispatch.status).toBe('succeeded');
    expect(r.handoffMode).toBe('fresh');
    expect(r.notes.join('\n')).toContain('续不上');
    expect(store.auditLog({ taskId: task.taskId, event: 'resume_failed' })).toHaveLength(1);
  });

  it('失败原因很长时头尾都留着；通知只取开头，也看得到原因', async () => {
    const task = store.createTask({ title: 't', goal: 'g', repoPath: repo });
    const stderrTail = `开头写着原因\n${'啰嗦 '.repeat(1000)}\n最后一行`;
    const adapter = fakeAdapter(() => ({ outcome: 'failed', finalText: '', exitCode: 1, stderrTail }));
    const { dispatch } = await runDispatch(store, { taskId: task.taskId, vendor: 'codex', mode: 'read' }, { adapterFor: () => adapter, home });
    expect(dispatch.status).toBe('failed');
    expect(dispatch.error).toContain('开头写着原因');
    expect(dispatch.error).toMatch(/最后一行$/);
    expect(dispatch.error!.length).toBeLessThan(900);
    expect(store.pullNotifications().map((n) => n.message).join()).toContain('开头写着原因');
  });

  it('写派遣：独立 worktree，门禁通过才在自己的分支上提交；下一次接着上一次的分支', async () => {
    const task = store.createTask({ title: 't', goal: 'g', repoPath: repo, gates: ['node -e "process.exit(0)"'] });
    const adapter = fakeAdapter((input, call) => {
      if (call === 1) writeFileSync(path.join(input.cwd, 'price.css'), '.price { display: inline; }\n');
      else writeFileSync(path.join(input.cwd, 'currency.css'), '.cur { white-space: nowrap; }\n');
      return {};
    });
    const r1 = await runDispatch(store, { taskId: task.taskId, vendor: 'codex', mode: 'write' }, { adapterFor: () => adapter, home });
    expect(r1.dispatch.status).toBe('succeeded');
    expect(path.resolve(adapter.calls[0]!.cwd)).not.toBe(path.resolve(repo));
    expect(r1.gateResults[0]?.passed).toBe(true);
    const b1 = branchName(task.taskId, r1.dispatch.dispatchId);
    expect(git(repo, 'show', `${b1}:price.css`)).toContain('inline');
    // 主分支没被动
    expect(readFileSync(path.join(repo, 'price.css'), 'utf8')).toContain('none');
    expect(store.taskBrief(task.taskId).artifacts[0]?.refs).toContain(b1);

    const r2 = await runDispatch(store, { taskId: task.taskId, vendor: 'codex', mode: 'write' }, { adapterFor: () => adapter, home });
    const b2 = branchName(task.taskId, r2.dispatch.dispatchId);
    expect(git(repo, 'show', `${b2}:price.css`)).toContain('inline');
    expect(git(repo, 'show', `${b2}:currency.css`)).toContain('nowrap');
  });

  it('门禁不过就打回：派遣失败、不提交；连续三次失败熔断', async () => {
    const task = store.createTask({ title: 't', goal: 'g', repoPath: repo, gates: ['node -e "process.exit(2)"'] });
    const adapter = fakeAdapter((input) => {
      writeFileSync(path.join(input.cwd, 'price.css'), 'broken');
      return {};
    });
    for (let i = 0; i < 3; i++) {
      const r = await runDispatch(store, { taskId: task.taskId, vendor: 'codex', mode: 'write' }, { adapterFor: () => adapter, home });
      expect(r.dispatch.status).toBe('failed');
      expect(r.dispatch.error).toContain('gate_blocked');
      expect(() => git(repo, 'rev-parse', '--verify', branchName(task.taskId, r.dispatch.dispatchId) + '~1')).toThrow();
    }
    await expect(runDispatch(store, { taskId: task.taskId, vendor: 'codex', mode: 'write' }, { adapterFor: () => adapter, home })).rejects.toMatchObject({
      code: 'circuit_open',
    });
  });

  it('运行中被放弃：worker 被中断，结果不入库', async () => {
    const task = store.createTask({ title: 't', goal: 'g', repoPath: repo });
    const adapter = fakeAdapter(
      (input) =>
        new Promise((resolve) => {
          // 模拟主窗口在别处 abandon
          const d = store.getTask(task.taskId).activeDispatchId!;
          setTimeout(() => store.abandonDispatch(task.taskId, d, '人工叫停'), 20);
          input.signal!.addEventListener('abort', () =>
            resolve({ outcome: 'interrupted', finalText: report({ status: 'done', summary: '诈尸', milestones: ['不该出现'] }) }),
          );
        }),
    );
    const r = await runDispatch(store, { taskId: task.taskId, vendor: 'codex', mode: 'read' }, { adapterFor: () => adapter, home, abandonPollMs: 10 });
    expect(r.dispatch.status).toBe('abandoned');
    expect(store.taskBrief(task.taskId).milestones).toHaveLength(0);
    expect(store.getProviderSession(task.taskId, 'codex')).toBeNull();
    // 迟到的回报被围栏拒绝，并留下审计
    expect(store.auditLog({ taskId: task.taskId, event: 'stale_dispatch' })).toHaveLength(1);
  });

  it('只读审查在最新一次成功改动的 worktree 里进行', async () => {
    const task = store.createTask({ title: 't', goal: 'g', repoPath: repo });
    const writer = fakeAdapter((input) => {
      writeFileSync(path.join(input.cwd, 'price.css'), '.price { display: inline; }\n');
      return {};
    });
    const w = await runDispatch(store, { taskId: task.taskId, vendor: 'codex', mode: 'write' }, { adapterFor: () => writer, home });
    const reader = fakeAdapter(() => ({}));
    await runDispatch(store, { taskId: task.taskId, vendor: 'agy', mode: 'read' }, { adapterFor: () => reader, home });
    expect(path.resolve(reader.calls[0]!.cwd)).toBe(path.resolve(w.dispatch.worktreePath!));
  });

  it('超时 → 失败；幂等键重发不跑第二遍', async () => {
    const task = store.createTask({ title: 't', goal: 'g', repoPath: repo });
    const adapter = fakeAdapter(() => ({ outcome: 'timeout', finalText: '', exitCode: null }));
    const r = await runDispatch(store, { taskId: task.taskId, vendor: 'codex', mode: 'read', idemKey: 'req-1' }, { adapterFor: () => adapter, home });
    expect(r.dispatch.status).toBe('failed');
    expect(r.dispatch.error).toContain('timeout');
    const again = await runDispatch(store, { taskId: task.taskId, vendor: 'codex', mode: 'read', idemKey: 'req-1' }, { adapterFor: () => adapter, home });
    expect(again.reused).toBe(true);
    expect(adapter.calls).toHaveLength(1);
  });

  it('孤儿扫描：runner 进程已不在的 running 派遣标成 unknown', () => {
    const task = store.createTask({ title: 't', goal: 'g' });
    const d = store.createDispatch({ taskId: task.taskId, vendor: 'agy', mode: 'read' }).dispatch;
    store.markRunning(task.taskId, d.dispatchId, { pid: 2_147_000_000 });
    expect(scanOrphans(store)).toEqual([d.dispatchId]);
    expect(store.getDispatch(d.dispatchId).status).toBe('unknown');
  });
});
