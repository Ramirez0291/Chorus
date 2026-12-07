// SPEC 8.2：Codex 经 Chorus 真机只读审查（d1）找出的问题，修完后的回归测试。
// 跨进程竞态本身没法在单线程里稳定复现，这里用两条独立连接按“坏的先后顺序”走一遍，验证守卫在写入那一刻生效。
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ChorusStore } from '../../src/core/store.js';
import type { Adapter, AdapterRunResult } from '../../src/core/types.js';
import { executeDispatch } from '../../src/runner.js';

const TMP = path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..'), '.chorus-dev', 'tmp');
let dir: string;
let a: ChorusStore;
let b: ChorusStore;

beforeEach(() => {
  mkdirSync(TMP, { recursive: true });
  dir = mkdtempSync(path.join(TMP, 'review-'));
  // 同一个库文件开两条连接，模拟 CLI 和后台 runner 两个进程
  a = ChorusStore.open({ home: dir });
  b = ChorusStore.open({ home: dir });
});

afterEach(() => {
  a.close();
  b.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('Codex 审查回归', () => {
  it('#1 审批只裁决一次：另一进程已拒绝后，这边的批准不会覆盖', () => {
    const t = a.createTask({ title: 't', goal: 'g' });
    const ap = a.requestApproval({ taskId: t.taskId, kind: 'human_permission', action: 'git push', scope: 'origin' });
    b.decideApproval(ap.approvalId, 'denied', { actor: 'human', name: 'rami', via: 'cli-tty' });
    expect(() => a.decideApproval(ap.approvalId, 'approved', { actor: 'human', name: 'rami', via: 'cli-tty' })).toThrow(
      expect.objectContaining({ code: 'invalid_state' }),
    );
    expect(a.getApproval(ap.approvalId).status).toBe('denied');
  });

  it('#2 被替换的派遣不能被写回 running', () => {
    const t = a.createTask({ title: 't', goal: 'g' });
    const old = a.createDispatch({ taskId: t.taskId, vendor: 'codex', mode: 'read' }).dispatch;
    b.createDispatch({ taskId: t.taskId, vendor: 'codex', mode: 'read', replace: true });
    expect(() => a.markRunning(t.taskId, old.dispatchId, { pid: 1 })).toThrow(expect.objectContaining({ code: 'stale_dispatch' }));
    expect(a.getDispatch(old.dispatchId).status).toBe('abandoned');
  });

  it('#3 旧 runner 不能覆盖或删除新派遣的会话', () => {
    const t = a.createTask({ title: 't', goal: 'g' });
    const old = a.createDispatch({ taskId: t.taskId, vendor: 'codex', mode: 'read' }).dispatch;
    a.reportDispatch(t.taskId, old.dispatchId, { outcome: 'succeeded' });
    const fresh = b.createDispatch({ taskId: t.taskId, vendor: 'codex', mode: 'read' }).dispatch;
    b.confirmDelivery({ taskId: t.taskId, vendor: 'codex', workdir: 'w', nativeSessionId: 'new-sess', uptoSeq: 5, dispatchId: fresh.dispatchId });
    expect(() =>
      a.confirmDelivery({ taskId: t.taskId, vendor: 'codex', workdir: 'w', nativeSessionId: 'old-sess', uptoSeq: 9, dispatchId: old.dispatchId }),
    ).toThrow(expect.objectContaining({ code: 'stale_dispatch' }));
    expect(() => a.dropProviderSession(t.taskId, 'codex', 'default', { dispatchId: old.dispatchId })).toThrow(
      expect.objectContaining({ code: 'stale_dispatch' }),
    );
    expect(a.getProviderSession(t.taskId, 'codex')).toMatchObject({ nativeSessionId: 'new-sess', lastSyncedBoardSeq: 5 });
    expect(a.auditLog({ taskId: t.taskId, event: 'stale_dispatch' }).length).toBe(2);
  });

  it('#4 同一条派遣只能被领取一次', () => {
    const t = a.createTask({ title: 't', goal: 'g' });
    const d = a.createDispatch({ taskId: t.taskId, vendor: 'codex', mode: 'read' }).dispatch;
    a.claimDispatch(t.taskId, d.dispatchId, { pid: 111 });
    expect(() => b.claimDispatch(t.taskId, d.dispatchId, { pid: 222 })).toThrow(expect.objectContaining({ code: 'invalid_state' }));
    expect(a.getDispatch(d.dispatchId).pid).toBe(111);
  });

  it('#4 runner 层：重复启动的第二个 runner 不跑 worker、不动派遣状态', async () => {
    const t = a.createTask({ title: 't', goal: 'g', repoPath: dir });
    const d = a.createDispatch({ taskId: t.taskId, vendor: 'codex', mode: 'read' }).dispatch;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let calls = 0;
    const adapter: Adapter = {
      vendor: 'codex',
      capabilities: { observable: false, askable: false, approvable: false, interruptible: true, resumable: true },
      isAvailable: async () => true,
      async run(): Promise<AdapterRunResult> {
        calls++;
        await gate;
        return { outcome: 'completed', nativeSessionId: 's', resumed: false, finalText: '<chorus-report>{"status":"done","summary":"ok"}</chorus-report>', exitCode: 0, stderrTail: '', pid: 1 };
      },
    };
    const deps = { adapterFor: () => adapter, home: dir, abandonPollMs: 10_000 };
    const first = executeDispatch(a, d.dispatchId, {}, deps);
    await new Promise((r) => setTimeout(r, 50));
    const second = await executeDispatch(b, d.dispatchId, {}, deps);
    expect(second.notes.join()).toContain('另一个 runner');
    expect(b.getDispatch(d.dispatchId).status).toBe('running');
    release();
    expect((await first).dispatch.status).toBe('succeeded');
    expect(calls).toBe(1);
  });

  it('#6 熔断基线只进不退', () => {
    const t = a.createTask({ title: 't', goal: 'g' });
    a.db.prepare('UPDATE tasks SET circuit_reset_after = 99 WHERE task_id = ?').run(t.taskId);
    a.resetCircuit(t.taskId);
    expect(a.getTask(t.taskId).circuitResetAfter).toBe(99);
  });
});
