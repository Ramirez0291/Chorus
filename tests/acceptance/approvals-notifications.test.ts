// 对应 SPEC 3.6（审批归属与超时底线）与 3.7（通知与唤醒克制）的盲测验收用例。

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { ChorusStore } from '../../src/core/store.js';
import {
  ChorusError,
  type ErrorCode,
  type NotificationKind,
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

describe('approvals & notifications (SPEC 3.6, 3.7)', () => {
  let clock: Date;
  let store: ChorusStore;
  let taskId: string;

  const advanceMinutes = (min: number): void => {
    clock = new Date(clock.getTime() + min * 60 * 1000);
  };

  beforeEach(() => {
    clock = new Date('2026-04-01T00:00:00.000Z');
    store = ChorusStore.open({ dbPath: ':memory:', now: () => clock });
    taskId = store.createTask({ title: '审批与通知测试', goal: '验证审批底线与唤醒克制' }).taskId;
  });

  afterEach(() => {
    store.close();
  });

  describe('审批归属与超时底线（SPEC 3.6）', () => {
    it('actor: agent 批准或拒绝 human_permission 抛 approval_forbidden，状态保持 pending 且写审计', () => {
      const app = store.requestApproval({
        taskId,
        kind: 'human_permission',
        action: 'delete_s3_bucket',
        scope: 'prod-assets',
      });
      expect(app.status).toBe('pending');
      // 默认 ttl 为 60 分钟
      expect(new Date(app.expiresAt).getTime() - clock.getTime()).toBe(60 * 60 * 1000);

      expectChorusError(
        () =>
          store.decideApproval(app.approvalId, 'approved', {
            actor: 'agent',
            name: 'claude-coord',
            via: 'mcp',
          }),
        'approval_forbidden',
      );

      expectChorusError(
        () =>
          store.decideApproval(app.approvalId, 'denied', {
            actor: 'agent',
            name: 'claude-coord',
            via: 'mcp',
          }),
        'approval_forbidden',
      );

      // 状态仍为 pending，未写入决定人
      const list = store.listApprovals({ taskId });
      expect(list).toHaveLength(1);
      expect(list[0]?.status).toBe('pending');
      expect(list[0]?.decidedBy).toBeNull();
      expect(list[0]?.decidedAt).toBeNull();

      // 写了 approval_forbidden 审计
      const forbiddenAudit = store.auditLog({ taskId, event: 'approval_forbidden' });
      expect(forbiddenAudit).toHaveLength(2);
    });

    it('human 可决定 human_permission，agent 可决定 ambiguity，并写入 approval_decided 审计', () => {
      const humanPerm = store.requestApproval({
        taskId,
        kind: 'human_permission',
        action: 'publish_release',
        scope: 'v0.1.0',
      });
      advanceMinutes(1);
      const ambig = store.requestApproval({
        taskId,
        kind: 'ambiguity',
        action: 'choose_port_default',
        scope: '3000',
      });

      advanceMinutes(2);
      const decidedHuman = store.decideApproval(humanPerm.approvalId, 'approved', {
        actor: 'human',
        name: 'alice',
        via: 'cli',
      });
      expect(decidedHuman.status).toBe('approved');
      expect(decidedHuman.decidedBy).toBe('alice');
      expect(decidedHuman.decidedVia).toBe('cli');
      expect(decidedHuman.decidedAt).toBe(clock.toISOString());

      const decidedAgent = store.decideApproval(ambig.approvalId, 'approved', {
        actor: 'agent',
        name: 'codex-coord',
        via: 'mcp',
      });
      expect(decidedAgent.status).toBe('approved');
      expect(decidedAgent.decidedBy).toBe('codex-coord');
      expect(decidedAgent.decidedVia).toBe('mcp');
      expect(decidedAgent.decidedAt).toBe(clock.toISOString());

      // 已决定后再次决定抛 invalid_state
      expectChorusError(
        () =>
          store.decideApproval(ambig.approvalId, 'denied', {
            actor: 'human',
            name: 'alice',
            via: 'cli',
          }),
        'invalid_state',
      );

      const decidedAudit = store.auditLog({ taskId, event: 'approval_decided' });
      expect(decidedAudit).toHaveLength(2);
    });

    it('超过 ttlMinutes 后 decideApproval 抛 invalid_state 且状态变成 expired，永远不会变成 approved', () => {
      const app = store.requestApproval({
        taskId,
        kind: 'human_permission',
        action: 'run_migration',
        scope: 'prod-db',
        ttlMinutes: 15,
      });

      // 把注入时钟推过 15 分钟
      advanceMinutes(16);

      expectChorusError(
        () =>
          store.decideApproval(app.approvalId, 'approved', {
            actor: 'human',
            name: 'alice',
            via: 'cli',
          }),
        'invalid_state',
      );

      const updated = store.listApprovals({ taskId });
      expect(updated).toHaveLength(1);
      expect(updated[0]?.status).toBe('expired');
      expect(updated[0]?.status).not.toBe('approved');
      expect(updated[0]?.decidedBy).toBeNull();
      expect(updated[0]?.decidedAt).toBeNull();

      // 再次决定依然抛 invalid_state 且保持 expired
      expectChorusError(
        () =>
          store.decideApproval(app.approvalId, 'approved', {
            actor: 'human',
            name: 'alice',
            via: 'cli',
          }),
        'invalid_state',
      );
      expect(store.listApprovals({ taskId })[0]?.status).toBe('expired');
    });

    it('expireApprovals 只将过期的 pending 改为 expired 并返回改动条数', () => {
      const short1 = store.requestApproval({
        taskId,
        kind: 'human_permission',
        action: 'act-1',
        scope: 's1',
        ttlMinutes: 10,
      });
      advanceMinutes(1);
      const short2 = store.requestApproval({
        taskId,
        kind: 'ambiguity',
        action: 'act-2',
        scope: 's2',
        ttlMinutes: 10,
      });
      advanceMinutes(1);
      const shortApproved = store.requestApproval({
        taskId,
        kind: 'ambiguity',
        action: 'act-3',
        scope: 's3',
        ttlMinutes: 10,
      });
      store.decideApproval(shortApproved.approvalId, 'approved', {
        actor: 'agent',
        name: 'coord',
        via: 'mcp',
      });
      advanceMinutes(1);
      const longPending = store.requestApproval({
        taskId,
        kind: 'human_permission',
        action: 'act-4',
        scope: 's4',
        ttlMinutes: 120,
      });

      // 推进 30 分钟：short1、short2 过期，shortApproved 已批准不动，longPending 未过期
      advanceMinutes(30);

      const expiredCount = store.expireApprovals();
      expect(expiredCount).toBe(2);

      // 再调一次没有新的过期项，返回 0
      expect(store.expireApprovals()).toBe(0);

      const byId = new Map(store.listApprovals({ taskId }).map((a) => [a.approvalId, a]));
      expect(byId.get(short1.approvalId)?.status).toBe('expired');
      expect(byId.get(short2.approvalId)?.status).toBe('expired');
      expect(byId.get(shortApproved.approvalId)?.status).toBe('approved');
      expect(byId.get(longPending.approvalId)?.status).toBe('pending');

      // listApprovals 按 createdAt 升序，并支持 status 过滤
      expect(store.listApprovals({ taskId }).map((a) => a.approvalId)).toEqual([
        short1.approvalId,
        short2.approvalId,
        shortApproved.approvalId,
        longPending.approvalId,
      ]);
      expect(store.listApprovals({ taskId, status: 'expired' }).map((a) => a.approvalId)).toEqual([
        short1.approvalId,
        short2.approvalId,
      ]);
    });

    it('requestApproval 带 dispatchId 时受围栏保护', () => {
      const d1 = store.createDispatch({ taskId, vendor: 'codex', mode: 'write' });
      store.markRunning(taskId, d1.dispatch.dispatchId);
      // 替换成 d2，使 d1 失效
      store.createDispatch({ taskId, vendor: 'agy', mode: 'write', replace: true });

      expectChorusError(
        () =>
          store.requestApproval({
            taskId,
            dispatchId: d1.dispatch.dispatchId,
            kind: 'human_permission',
            action: 'stale_action',
            scope: 'repo',
          }),
        'stale_dispatch',
      );
      expect(store.listApprovals({ taskId })).toHaveLength(0);
    });
  });

  describe('通知与唤醒克制（SPEC 3.7）', () => {
    it('requestApproval 自动产生 approval 通知', () => {
      const { dispatch } = store.createDispatch({ taskId, vendor: 'codex', mode: 'write' });
      store.requestApproval({
        taskId,
        dispatchId: dispatch.dispatchId,
        kind: 'human_permission',
        action: 'push_to_remote',
        scope: 'origin/main',
      });

      const notifs = store.pullNotifications({ taskId });
      expect(notifs).toHaveLength(1);
      expect(notifs[0]?.kind).toBe('approval');
      expect(notifs[0]?.taskId).toBe(taskId);
      expect(notifs[0]?.dispatchId).toBe(dispatch.dispatchId);
    });

    it('notify 传非法 kind 抛 invalid_input；合法的四类 kind 可正常入队', () => {
      expectChorusError(
        () =>
          store.notify({
            taskId,
            kind: 'heartbeat' as unknown as NotificationKind,
            message: 'ping',
          }),
        'invalid_input',
      );
      expectChorusError(
        () =>
          store.notify({
            taskId,
            kind: 'milestone' as unknown as NotificationKind,
            message: 'progress',
          }),
        'invalid_input',
      );

      store.notify({ taskId, kind: 'completed', message: 'm1' });
      store.notify({ taskId, kind: 'question', message: 'm2' });
      store.notify({ taskId, kind: 'approval', message: 'm3' });
      store.notify({ taskId, kind: 'failed', message: 'm4' });

      const pulled = store.pullNotifications({ taskId });
      expect(pulled.map((n) => n.kind)).toEqual(['completed', 'question', 'approval', 'failed']);
    });

    it('markRunning 与 markUnknown 不产生通知；reportDispatch 成功产生 completed、失败产生 failed', () => {
      const d1 = store.createDispatch({ taskId, vendor: 'codex', mode: 'write' });
      store.markRunning(taskId, d1.dispatch.dispatchId, { pid: 101 });
      expect(store.pullNotifications({ taskId })).toEqual([]);

      store.reportDispatch(taskId, d1.dispatch.dispatchId, {
        outcome: 'succeeded',
        summary: 'all green',
      });
      const afterSuccess = store.pullNotifications({ taskId });
      expect(afterSuccess).toHaveLength(1);
      expect(afterSuccess[0]?.kind).toBe('completed');
      expect(afterSuccess[0]?.dispatchId).toBe(d1.dispatch.dispatchId);

      const d2 = store.createDispatch({ taskId, vendor: 'agy', mode: 'write' });
      store.markRunning(taskId, d2.dispatch.dispatchId, { pid: 102 });
      expect(store.pullNotifications({ taskId })).toEqual([]);

      store.reportDispatch(taskId, d2.dispatch.dispatchId, {
        outcome: 'failed',
        error: 'unit tests failed',
      });
      const afterFailure = store.pullNotifications({ taskId });
      expect(afterFailure).toHaveLength(1);
      expect(afterFailure[0]?.kind).toBe('failed');
      expect(afterFailure[0]?.dispatchId).toBe(d2.dispatch.dispatchId);

      // markUnknown 不产生通知，reconcileDispatch 按结果产生 completed / failed
      const d3 = store.createDispatch({ taskId, vendor: 'claude', mode: 'read' });
      store.markUnknown(taskId, d3.dispatch.dispatchId, 'detached');
      expect(store.pullNotifications({ taskId })).toEqual([]);

      store.reconcileDispatch(taskId, d3.dispatch.dispatchId, 'succeeded');
      const afterReconcile = store.pullNotifications({ taskId });
      expect(afterReconcile).toHaveLength(1);
      expect(afterReconcile[0]?.kind).toBe('completed');
    });

    it('pullNotifications 按 notifId 升序返回，同一条通知只返回一次，并支持 taskId 与 limit 过滤', () => {
      const otherTaskId = store.createTask({ title: '另一个任务', goal: '隔离通知' }).taskId;

      const n1 = store.notify({ taskId, kind: 'completed', message: 't1-1' });
      const nOther = store.notify({ taskId: otherTaskId, kind: 'failed', message: 't2-1' });
      const n2 = store.notify({ taskId, kind: 'question', message: 't1-2' });
      const n3 = store.notify({ taskId, kind: 'approval', message: 't1-3' });

      // 限制条数拉取 taskId
      const batch1 = store.pullNotifications({ taskId, limit: 2 });
      expect(batch1.map((n) => n.notifId)).toEqual([n1.notifId, n2.notifId]);

      // 继续拉取只剩下 n3，不会重复返回 n1、n2
      const batch2 = store.pullNotifications({ taskId });
      expect(batch2.map((n) => n.notifId)).toEqual([n3.notifId]);

      // 再次拉取为空
      expect(store.pullNotifications({ taskId })).toEqual([]);

      // otherTaskId 的通知未被消费，仍可拉取一次
      const otherBatch = store.pullNotifications({ taskId: otherTaskId });
      expect(otherBatch.map((n) => n.notifId)).toEqual([nOther.notifId]);
      expect(store.pullNotifications({ taskId: otherTaskId })).toEqual([]);
    });
  });
});
