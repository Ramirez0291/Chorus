// 对应 SPEC 3.2（任务）与 3.3（派遣与围栏）的盲测验收用例。

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { ChorusStore } from '../../src/core/store.js';
import {
  ChorusError,
  CIRCUIT_THRESHOLD,
  type ErrorCode,
} from '../../src/core/types.js';

function expectChorusError(fn: () => unknown, code: ErrorCode): ChorusError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(ChorusError);
    expect((err as ChorusError).code).toBe(code);
    return err as ChorusError;
  }
  throw new Error(`Expected ChorusError(${code}), but no error was thrown`);
}

describe('fencing & dispatch state machine (SPEC 3.2, 3.3)', () => {
  let clock: Date;
  let store: ChorusStore;

  const advanceSeconds = (sec: number): void => {
    clock = new Date(clock.getTime() + sec * 1000);
  };

  beforeEach(() => {
    clock = new Date('2026-01-01T00:00:00.000Z');
    store = ChorusStore.open({ dbPath: ':memory:', now: () => clock });
  });

  afterEach(() => {
    store.close();
  });

  function createOpenTask(title = '实现围栏', goal = '验证派遣状态机') {
    return store.createTask({ title, goal });
  }

  function runAndFinishDispatch(
    taskId: string,
    outcome: 'succeeded' | 'failed',
    extra?: { idemKey?: string; replace?: boolean },
  ) {
    const { dispatch } = store.createDispatch({
      taskId,
      vendor: 'codex',
      mode: 'write',
      ...extra,
    });
    store.markRunning(taskId, dispatch.dispatchId, { pid: 1000 + dispatch.dispatchId });
    return store.reportDispatch(taskId, dispatch.dispatchId, {
      outcome,
      summary: outcome === 'succeeded' ? 'ok' : null,
      error: outcome === 'failed' ? 'boom' : null,
    });
  }

  describe('任务基础操作（SPEC 3.2）', () => {
    it('createTask 使用默认字段创建 open 任务并可通过 getTask 查到', () => {
      const task = store.createTask({ title: 'T1', goal: 'G1' });

      expect(task.taskId).toBeTruthy();
      expect(task.title).toBe('T1');
      expect(task.goal).toBe('G1');
      expect(task.gates).toEqual([]);
      expect(task.coordinator).toBe('unknown');
      expect(task.status).toBe('open');
      expect(task.activeDispatchId).toBeNull();
      expect(task.createdAt).toBe(clock.toISOString());

      const fetched = store.getTask(task.taskId);
      expect(fetched).toEqual(task);
    });

    it('createTask 对空 title 或空 goal 抛 invalid_input，getTask 不存在抛 not_found', () => {
      expectChorusError(() => store.createTask({ title: '', goal: 'valid' }), 'invalid_input');
      expectChorusError(() => store.createTask({ title: 'valid', goal: '' }), 'invalid_input');
      expectChorusError(() => store.getTask('t_missing00'), 'not_found');
    });

    it('listTasks 按 createdAt 倒序返回，并支持 status 过滤', () => {
      const t1 = store.createTask({ title: 'T1', goal: 'G1' });
      advanceSeconds(10);
      const t2 = store.createTask({ title: 'T2', goal: 'G2' });
      advanceSeconds(10);
      const t3 = store.createTask({ title: 'T3', goal: 'G3' });

      store.setTaskStatus(t2.taskId, 'done');

      const all = store.listTasks();
      expect(all.map((t) => t.taskId)).toEqual([t3.taskId, t2.taskId, t1.taskId]);

      const openOnly = store.listTasks({ status: 'open' });
      expect(openOnly.map((t) => t.taskId)).toEqual([t3.taskId, t1.taskId]);

      const doneOnly = store.listTasks({ status: 'done' });
      expect(doneOnly.map((t) => t.taskId)).toEqual([t2.taskId]);
    });

    it('claimCoordination 修改 coordinator 并写 coordination_claimed 审计', () => {
      const task = createOpenTask();
      advanceSeconds(5);

      const claimed = store.claimCoordination(task.taskId, 'claude-win-1');
      expect(claimed.coordinator).toBe('claude-win-1');
      expect(store.getTask(task.taskId).coordinator).toBe('claude-win-1');

      const logs = store.auditLog({ taskId: task.taskId, event: 'coordination_claimed' });
      expect(logs.length).toBeGreaterThanOrEqual(1);
    });
  });

  describe('派遣状态机、replace、幂等与任务状态检查（SPEC 3.3）', () => {
    it('派遣可按 pending -> running -> succeeded / failed 流转，listDispatches 按 id 升序', () => {
      const task = createOpenTask();

      const r1 = store.createDispatch({ taskId: task.taskId, vendor: 'codex', mode: 'read' });
      expect(r1.reused).toBe(false);
      expect(r1.dispatch.status).toBe('pending');
      expect(r1.dispatch.profile).toBe('default');
      expect(store.getTask(task.taskId).activeDispatchId).toBe(r1.dispatch.dispatchId);

      const createdAudit = store.auditLog({ taskId: task.taskId, event: 'dispatch_created' });
      expect(createdAudit.length).toBe(1);

      advanceSeconds(5);
      const running = store.markRunning(task.taskId, r1.dispatch.dispatchId, {
        pid: 4321,
        worktreePath: '/tmp/wt-1',
      });
      expect(running.status).toBe('running');
      expect(running.pid).toBe(4321);
      expect(running.worktreePath).toBe('/tmp/wt-1');
      expect(running.startedAt).toBe(clock.toISOString());

      advanceSeconds(10);
      const succeeded = store.reportDispatch(task.taskId, r1.dispatch.dispatchId, {
        outcome: 'succeeded',
        summary: '审查完成',
        nativeSessionId: 'sess-codex-1',
      });
      expect(succeeded.status).toBe('succeeded');
      expect(succeeded.summary).toBe('审查完成');
      expect(succeeded.nativeSessionId).toBe('sess-codex-1');
      expect(succeeded.endedAt).toBe(clock.toISOString());

      const r2 = store.createDispatch({ taskId: task.taskId, vendor: 'agy', mode: 'write' });
      store.markRunning(task.taskId, r2.dispatch.dispatchId);
      const failed = store.reportDispatch(task.taskId, r2.dispatch.dispatchId, {
        outcome: 'failed',
        error: 'tests failed',
      });
      expect(failed.status).toBe('failed');
      expect(failed.error).toBe('tests failed');

      const list = store.listDispatches(task.taskId);
      expect(list.map((d) => d.dispatchId)).toEqual([
        r1.dispatch.dispatchId,
        r2.dispatch.dispatchId,
      ]);
      expect(store.getDispatch(r2.dispatch.dispatchId).status).toBe('failed');
    });

    it('存在非终态活动派遣时默认抛 dispatch_active；replace: true 会将旧派遣改为 abandoned', () => {
      const task = createOpenTask();
      const first = store.createDispatch({ taskId: task.taskId, vendor: 'codex', mode: 'write' });
      store.markRunning(task.taskId, first.dispatch.dispatchId, { pid: 100 });

      expectChorusError(
        () => store.createDispatch({ taskId: task.taskId, vendor: 'agy', mode: 'write' }),
        'dispatch_active',
      );
      expectChorusError(
        () =>
          store.createDispatch({
            taskId: task.taskId,
            vendor: 'agy',
            mode: 'write',
            replace: false,
          }),
        'dispatch_active',
      );

      const second = store.createDispatch({
        taskId: task.taskId,
        vendor: 'agy',
        mode: 'write',
        replace: true,
      });

      expect(second.reused).toBe(false);
      expect(second.dispatch.dispatchId).not.toBe(first.dispatch.dispatchId);
      expect(second.dispatch.status).toBe('pending');
      expect(store.getDispatch(first.dispatch.dispatchId).status).toBe('abandoned');
      expect(store.getTask(task.taskId).activeDispatchId).toBe(second.dispatch.dispatchId);

      const abandonedLogs = store.auditLog({ taskId: task.taskId, event: 'abandoned' });
      expect(abandonedLogs.length).toBeGreaterThanOrEqual(1);
    });

    it('任务非 open（done 或 cancelled）时创建派遣抛 invalid_state', () => {
      const tDone = createOpenTask('DoneTask', 'G');
      store.setTaskStatus(tDone.taskId, 'done');
      expectChorusError(
        () => store.createDispatch({ taskId: tDone.taskId, vendor: 'codex', mode: 'read' }),
        'invalid_state',
      );

      const tCancelled = createOpenTask('CancelledTask', 'G');
      store.setTaskStatus(tCancelled.taskId, 'cancelled');
      expectChorusError(
        () => store.createDispatch({ taskId: tCancelled.taskId, vendor: 'codex', mode: 'read' }),
        'invalid_state',
      );
    });

    it('idemKey 幂等：重复调用返回同一条派遣、reused 为 true、不产生新 id，且优先于 dispatch_active / invalid_state / circuit_open', () => {
      const task = createOpenTask();

      // 1. 活动派遣仍在 pending，同 idemKey 优先于 dispatch_active
      const first = store.createDispatch({
        taskId: task.taskId,
        vendor: 'codex',
        mode: 'write',
        idemKey: 'idem-active',
      });
      expect(first.reused).toBe(false);

      const dupWhileActive = store.createDispatch({
        taskId: task.taskId,
        vendor: 'codex',
        mode: 'write',
        idemKey: 'idem-active',
      });
      expect(dupWhileActive.reused).toBe(true);
      expect(dupWhileActive.dispatch.dispatchId).toBe(first.dispatch.dispatchId);
      expect(store.listDispatches(task.taskId)).toHaveLength(1);

      // 2. 触发熔断打开（连续 3 次 failed），再用已有 idemKey 仍优先返回旧派遣而非 circuit_open
      store.markRunning(task.taskId, first.dispatch.dispatchId);
      store.reportDispatch(task.taskId, first.dispatch.dispatchId, {
        outcome: 'failed',
        error: 'fail 1',
      });
      runAndFinishDispatch(task.taskId, 'failed');
      runAndFinishDispatch(task.taskId, 'failed');
      expect(store.isCircuitOpen(task.taskId)).toBe(true);

      const dupWhileCircuitOpen = store.createDispatch({
        taskId: task.taskId,
        vendor: 'codex',
        mode: 'write',
        idemKey: 'idem-active',
      });
      expect(dupWhileCircuitOpen.reused).toBe(true);
      expect(dupWhileCircuitOpen.dispatch.dispatchId).toBe(first.dispatch.dispatchId);
      expect(store.listDispatches(task.taskId)).toHaveLength(3);

      // 3. 任务关闭后，再用已有 idemKey 仍优先返回旧派遣而非 invalid_state
      store.setTaskStatus(task.taskId, 'done');
      const dupWhileClosed = store.createDispatch({
        taskId: task.taskId,
        vendor: 'codex',
        mode: 'write',
        idemKey: 'idem-active',
      });
      expect(dupWhileClosed.reused).toBe(true);
      expect(dupWhileClosed.dispatch.dispatchId).toBe(first.dispatch.dispatchId);
      expect(store.listDispatches(task.taskId)).toHaveLength(3);
    });

    it('abandonDispatch 可将非终态派遣改为 abandoned 并写审计，对终态派遣抛 invalid_state', () => {
      const task = createOpenTask();

      // pending -> abandoned
      const d1 = store.createDispatch({ taskId: task.taskId, vendor: 'codex', mode: 'read' });
      const abandoned1 = store.abandonDispatch(task.taskId, d1.dispatch.dispatchId, 'manual stop');
      expect(abandoned1.status).toBe('abandoned');

      // 再次 abandon 已终态的派遣 -> invalid_state
      expectChorusError(
        () => store.abandonDispatch(task.taskId, d1.dispatch.dispatchId),
        'invalid_state',
      );

      // succeeded -> abandon 抛 invalid_state
      const d2 = runAndFinishDispatch(task.taskId, 'succeeded');
      expectChorusError(() => store.abandonDispatch(task.taskId, d2.dispatchId), 'invalid_state');

      // failed -> abandon 抛 invalid_state
      const d3 = runAndFinishDispatch(task.taskId, 'failed');
      expectChorusError(() => store.abandonDispatch(task.taskId, d3.dispatchId), 'invalid_state');

      // unknown -> abandoned 允许
      const d4 = store.createDispatch({ taskId: task.taskId, vendor: 'agy', mode: 'read' });
      store.markUnknown(task.taskId, d4.dispatch.dispatchId, 'lost contact');
      const abandoned4 = store.abandonDispatch(task.taskId, d4.dispatch.dispatchId, 'give up');
      expect(abandoned4.status).toBe('abandoned');

      const auditEvents = store.auditLog({ taskId: task.taskId, event: 'abandoned' });
      expect(auditEvents.length).toBeGreaterThanOrEqual(2);
    });
  });

  describe('围栏断言（assertFence）与审计（SPEC 3.3）', () => {
    it('assertFence 在活动非终态派遣上通过；在旧派遣和终态派遣上抛 stale_dispatch 并写审计', () => {
      const task = createOpenTask();
      const d1 = store.createDispatch({ taskId: task.taskId, vendor: 'codex', mode: 'write' });

      // pending 活动派遣通过
      expect(() => store.assertFence(task.taskId, d1.dispatch.dispatchId)).not.toThrow();

      // running 活动派遣通过
      store.markRunning(task.taskId, d1.dispatch.dispatchId);
      expect(() => store.assertFence(task.taskId, d1.dispatch.dispatchId)).not.toThrow();

      // 上报后进入终态，assertFence 失败并写 stale_dispatch 审计
      store.reportDispatch(task.taskId, d1.dispatch.dispatchId, {
        outcome: 'succeeded',
        summary: 'done',
      });
      expectChorusError(
        () => store.assertFence(task.taskId, d1.dispatch.dispatchId),
        'stale_dispatch',
      );

      const logsAfterTerminal = store.auditLog({ taskId: task.taskId, event: 'stale_dispatch' });
      expect(logsAfterTerminal).toHaveLength(1);

      // 同一派遣第二次 reportDispatch 也会 stale_dispatch
      expectChorusError(
        () =>
          store.reportDispatch(task.taskId, d1.dispatch.dispatchId, {
            outcome: 'succeeded',
            summary: 'duplicate report',
          }),
        'stale_dispatch',
      );
      expect(store.auditLog({ taskId: task.taskId, event: 'stale_dispatch' })).toHaveLength(2);
    });
  });

  describe('markUnknown 与 reconcileDispatch（SPEC 3.3）', () => {
    it('markUnknown 将活动派遣置为 unknown，reconcileDispatch 可将其转为 succeeded 或 failed 并写审计', () => {
      const task = createOpenTask();

      const d1 = store.createDispatch({ taskId: task.taskId, vendor: 'codex', mode: 'write' });
      store.markRunning(task.taskId, d1.dispatch.dispatchId);
      const u1 = store.markUnknown(task.taskId, d1.dispatch.dispatchId, 'process detached');
      expect(u1.status).toBe('unknown');
      expect(u1.error).toBe('process detached');

      const rec1 = store.reconcileDispatch(
        task.taskId,
        d1.dispatch.dispatchId,
        'succeeded',
        'manual check ok',
      );
      expect(rec1.status).toBe('succeeded');

      const d2 = store.createDispatch({ taskId: task.taskId, vendor: 'agy', mode: 'write' });
      const u2 = store.markUnknown(task.taskId, d2.dispatch.dispatchId, 'no start ack');
      expect(u2.status).toBe('unknown');

      const rec2 = store.reconcileDispatch(
        task.taskId,
        d2.dispatch.dispatchId,
        'failed',
        'confirmed crashed',
      );
      expect(rec2.status).toBe('failed');

      const reconciledLogs = store.auditLog({ taskId: task.taskId, event: 'reconciled' });
      expect(reconciledLogs).toHaveLength(2);
    });

    it('reconcileDispatch 只能从 unknown 转出，其他状态均抛 invalid_state', () => {
      const task = createOpenTask();

      // pending
      const dPending = store.createDispatch({ taskId: task.taskId, vendor: 'codex', mode: 'read' });
      expectChorusError(
        () => store.reconcileDispatch(task.taskId, dPending.dispatch.dispatchId, 'succeeded'),
        'invalid_state',
      );

      // running
      store.markRunning(task.taskId, dPending.dispatch.dispatchId);
      expectChorusError(
        () => store.reconcileDispatch(task.taskId, dPending.dispatch.dispatchId, 'failed'),
        'invalid_state',
      );

      // succeeded
      store.reportDispatch(task.taskId, dPending.dispatch.dispatchId, { outcome: 'succeeded' });
      expectChorusError(
        () => store.reconcileDispatch(task.taskId, dPending.dispatch.dispatchId, 'failed'),
        'invalid_state',
      );

      // failed
      const dFailed = runAndFinishDispatch(task.taskId, 'failed');
      expectChorusError(
        () => store.reconcileDispatch(task.taskId, dFailed.dispatchId, 'succeeded'),
        'invalid_state',
      );

      // abandoned
      const dAbandon = store.createDispatch({ taskId: task.taskId, vendor: 'agy', mode: 'read' });
      store.abandonDispatch(task.taskId, dAbandon.dispatch.dispatchId);
      expectChorusError(
        () => store.reconcileDispatch(task.taskId, dAbandon.dispatch.dispatchId, 'succeeded'),
        'invalid_state',
      );
    });
  });

  describe('熔断器（SPEC 3.3）', () => {
    it('连续 3 次 failed 打开熔断并拒绝后续 createDispatch', () => {
      const task = createOpenTask();
      expect(CIRCUIT_THRESHOLD).toBe(3);
      expect(store.isCircuitOpen(task.taskId)).toBe(false);

      runAndFinishDispatch(task.taskId, 'failed');
      expect(store.isCircuitOpen(task.taskId)).toBe(false);

      runAndFinishDispatch(task.taskId, 'failed');
      expect(store.isCircuitOpen(task.taskId)).toBe(false);

      runAndFinishDispatch(task.taskId, 'failed');
      expect(store.isCircuitOpen(task.taskId)).toBe(true);

      expectChorusError(
        () => store.createDispatch({ taskId: task.taskId, vendor: 'claude', mode: 'read' }),
        'circuit_open',
      );
    });

    it('succeeded 打断连续失败计数', () => {
      const task = createOpenTask();

      runAndFinishDispatch(task.taskId, 'failed');
      runAndFinishDispatch(task.taskId, 'failed');
      runAndFinishDispatch(task.taskId, 'succeeded');
      expect(store.isCircuitOpen(task.taskId)).toBe(false);

      runAndFinishDispatch(task.taskId, 'failed');
      runAndFinishDispatch(task.taskId, 'failed');
      expect(store.isCircuitOpen(task.taskId)).toBe(false);

      runAndFinishDispatch(task.taskId, 'failed');
      expect(store.isCircuitOpen(task.taskId)).toBe(true);
    });

    it('abandoned 既不计入失败次数也不打断连续失败计数', () => {
      const task = createOpenTask();

      runAndFinishDispatch(task.taskId, 'failed');
      runAndFinishDispatch(task.taskId, 'failed');

      // 插入一条 abandoned 派遣
      const mid = store.createDispatch({ taskId: task.taskId, vendor: 'codex', mode: 'write' });
      store.abandonDispatch(task.taskId, mid.dispatch.dispatchId, 'cancelled');
      // 仍是 2 次连续失败，未达阈值
      expect(store.isCircuitOpen(task.taskId)).toBe(false);

      // 再来 1 次 failed，跳过 abandoned 后连续失败数达到 3 -> 熔断打开
      runAndFinishDispatch(task.taskId, 'failed');
      expect(store.isCircuitOpen(task.taskId)).toBe(true);
    });

    it('resetCircuit 写审计并重置熔断，之后需重新累计连续 3 次失败才打开', () => {
      const task = createOpenTask();

      runAndFinishDispatch(task.taskId, 'failed');
      runAndFinishDispatch(task.taskId, 'failed');
      runAndFinishDispatch(task.taskId, 'failed');
      expect(store.isCircuitOpen(task.taskId)).toBe(true);

      store.resetCircuit(task.taskId);
      expect(store.isCircuitOpen(task.taskId)).toBe(false);

      const resetLogs = store.auditLog({ taskId: task.taskId, event: 'circuit_reset' });
      expect(resetLogs).toHaveLength(1);

      // 重置后可以重新派单，并且需要重新连续失败 3 次才会再次打开
      runAndFinishDispatch(task.taskId, 'failed');
      expect(store.isCircuitOpen(task.taskId)).toBe(false);

      runAndFinishDispatch(task.taskId, 'failed');
      expect(store.isCircuitOpen(task.taskId)).toBe(false);

      runAndFinishDispatch(task.taskId, 'failed');
      expect(store.isCircuitOpen(task.taskId)).toBe(true);
    });
  });

  describe('诈尸场景（SPEC 3.3）', () => {
    it('派遣 A 超时被 replace 成派遣 B 后，A 的 reportDispatch / markRunning / postEntry 全部被拒，B 正常执行', () => {
      const task = createOpenTask('核心修复', '验证旧派遣诈尸无法污染状态');

      const { dispatch: dispatchA } = store.createDispatch({
        taskId: task.taskId,
        vendor: 'codex',
        mode: 'write',
      });
      store.markRunning(task.taskId, dispatchA.dispatchId, { pid: 1001 });

      advanceSeconds(600);

      // 超时重派，用 B 替换 A
      const { dispatch: dispatchB } = store.createDispatch({
        taskId: task.taskId,
        vendor: 'agy',
        mode: 'write',
        replace: true,
      });

      expect(store.getDispatch(dispatchA.dispatchId).status).toBe('abandoned');
      expect(store.getTask(task.taskId).activeDispatchId).toBe(dispatchB.dispatchId);

      // 诈尸 A 尝试各种写操作，全部被围栏拦下
      expectChorusError(
        () =>
          store.reportDispatch(task.taskId, dispatchA.dispatchId, {
            outcome: 'succeeded',
            summary: 'A 迟到的成功结果',
          }),
        'stale_dispatch',
      );

      expectChorusError(
        () => store.markRunning(task.taskId, dispatchA.dispatchId, { pid: 1001 }),
        'stale_dispatch',
      );

      expectChorusError(
        () =>
          store.postEntry({
            taskId: task.taskId,
            dispatchId: dispatchA.dispatchId,
            kind: 'milestone',
            body: 'A 迟到的里程碑',
            author: 'codex',
          }),
        'stale_dispatch',
      );

      // A 状态未被篡改，布告板没有写入脏数据，且写了 3 条 stale_dispatch 审计
      expect(store.getDispatch(dispatchA.dispatchId).status).toBe('abandoned');
      expect(store.entriesSince(task.taskId, 0)).toHaveLength(0);
      expect(store.auditLog({ taskId: task.taskId, event: 'stale_dispatch' })).toHaveLength(3);

      // 派遣 B 不受影响，可正常启动、写布告板、上报完成
      const bRunning = store.markRunning(task.taskId, dispatchB.dispatchId, { pid: 2002 });
      expect(bRunning.status).toBe('running');

      const bEntry = store.postEntry({
        taskId: task.taskId,
        dispatchId: dispatchB.dispatchId,
        kind: 'milestone',
        body: 'B 正常提交进展',
        author: 'agy',
      });
      expect(bEntry.dispatchId).toBe(dispatchB.dispatchId);

      const bDone = store.reportDispatch(task.taskId, dispatchB.dispatchId, {
        outcome: 'succeeded',
        summary: 'B 成功完成任务',
        nativeSessionId: 'agy-conv-42',
      });
      expect(bDone.status).toBe('succeeded');
      expect(bDone.summary).toBe('B 成功完成任务');
    });
  });
});
