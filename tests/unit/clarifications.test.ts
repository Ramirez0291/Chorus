// SPEC 第 8 节：agy 评审后定下来的澄清，每条一个测试
import { describe, expect, it } from 'vitest';
import { buildHandoff } from '../../src/core/context.js';
import { ChorusStore, searchTokens } from '../../src/core/store.js';

function setup() {
  let clock = new Date('2026-12-07T00:00:00Z');
  const store = ChorusStore.open({ dbPath: ':memory:', now: () => clock });
  const task = store.createTask({ title: 't', goal: 'g' });
  return { store, task, tick: (ms: number) => (clock = new Date(clock.getTime() + ms)) };
}

describe('SPEC 8 澄清', () => {
  it('1. unknown 的派遣不能被 reportDispatch / markRunning / markUnknown 洗白，只能 reconcile 或 abandon', () => {
    const { store, task } = setup();
    const d = store.createDispatch({ taskId: task.taskId, vendor: 'codex', mode: 'read' }).dispatch;
    store.markRunning(task.taskId, d.dispatchId);
    store.markUnknown(task.taskId, d.dispatchId, 'no ack');
    for (const call of [
      () => store.reportDispatch(task.taskId, d.dispatchId, { outcome: 'succeeded' }),
      () => store.markRunning(task.taskId, d.dispatchId),
      () => store.markUnknown(task.taskId, d.dispatchId, 'again'),
    ]) {
      expect(call).toThrow(expect.objectContaining({ code: 'invalid_state' }));
    }
    expect(store.getDispatch(d.dispatchId).status).toBe('unknown');
    expect(store.reconcileDispatch(task.taskId, d.dispatchId, 'failed', '人工确认').status).toBe('failed');
  });

  it('2. 终态后 activeDispatchId 保留，taskBrief.activeDispatch 返回最近一次派遣', () => {
    const { store, task } = setup();
    const d = store.createDispatch({ taskId: task.taskId, vendor: 'agy', mode: 'read' }).dispatch;
    store.reportDispatch(task.taskId, d.dispatchId, { outcome: 'succeeded' });
    expect(store.getTask(task.taskId).activeDispatchId).toBe(d.dispatchId);
    expect(store.taskBrief(task.taskId).activeDispatch?.status).toBe('succeeded');
  });

  it('3. 拿别的任务的 idemKey 建派遣抛 invalid_input', () => {
    const { store, task } = setup();
    const other = store.createTask({ title: 'o', goal: 'g' });
    store.createDispatch({ taskId: task.taskId, vendor: 'codex', mode: 'read', idemKey: 'k1' });
    expect(() => store.createDispatch({ taskId: other.taskId, vendor: 'codex', mode: 'read', idemKey: 'k1' })).toThrow(
      expect.objectContaining({ code: 'invalid_input' }),
    );
  });

  it('4. 纯空白算空；task/dispatch 不匹配时围栏方法抛 stale_dispatch，abandon/reconcile 抛 not_found', () => {
    const { store, task } = setup();
    expect(() => store.createTask({ title: '   ', goal: 'g' })).toThrow(expect.objectContaining({ code: 'invalid_input' }));
    const other = store.createTask({ title: 'o', goal: 'g' });
    const d = store.createDispatch({ taskId: other.taskId, vendor: 'codex', mode: 'read' }).dispatch;
    expect(() => store.reportDispatch(task.taskId, d.dispatchId, { outcome: 'succeeded' })).toThrow(expect.objectContaining({ code: 'stale_dispatch' }));
    expect(() => store.abandonDispatch(task.taskId, d.dispatchId)).toThrow(expect.objectContaining({ code: 'not_found' }));
    expect(() => store.getTask('t_nope')).toThrow(expect.objectContaining({ code: 'not_found' }));
  });

  it('5. boardSearch 边界：空 query、topK 0、中英混排切段、包含 superseded', () => {
    const { store, task } = setup();
    const e = store.postEntry({ taskId: task.taskId, kind: 'contract', body: '窄屏CSS 不许截断', author: 'rami' });
    store.postEntry({ taskId: task.taskId, kind: 'milestone', body: '窄屏 done', author: 'codex' });
    store.setEntryStatus(e.entryId, 'superseded');
    expect(store.boardSearch(task.taskId, '   ')).toEqual([]);
    expect(store.boardSearch(task.taskId, '窄屏', 0)).toHaveLength(1);
    expect(searchTokens('窄屏CSS')).toEqual(['窄屏', 'css']);
    const hits = store.boardSearch(task.taskId, '窄屏CSS');
    expect(hits[0]).toMatchObject({ entryId: e.entryId, status: 'superseded', score: 2 });
  });

  it('6. openQuestions 与 pendingApprovals 升序', () => {
    const { store, task } = setup();
    const q1 = store.postEntry({ taskId: task.taskId, kind: 'question', body: 'q1', author: 'a' });
    const q2 = store.postEntry({ taskId: task.taskId, kind: 'question', body: 'q2', author: 'a' });
    store.requestApproval({ taskId: task.taskId, kind: 'ambiguity', action: 'x1', scope: 's' });
    store.requestApproval({ taskId: task.taskId, kind: 'ambiguity', action: 'x2', scope: 's' });
    const b = store.taskBrief(task.taskId);
    expect(b.openQuestions.map((e) => e.entryId)).toEqual([q1.entryId, q2.entryId]);
    expect(b.pendingApprovals.map((a) => a.action)).toEqual(['x1', 'x2']);
  });

  it('7. resume 增量里非 open 的 contract 被忽略；board 外壳总在', () => {
    const { store, task } = setup();
    store.confirmDelivery({ taskId: task.taskId, vendor: 'codex', workdir: 'w', nativeSessionId: 's1', uptoSeq: 0 });
    const c = store.postEntry({ taskId: task.taskId, kind: 'contract', body: '旧约束', author: 'rami' });
    store.setEntryStatus(c.entryId, 'superseded');
    const p = buildHandoff(store, { taskId: task.taskId, dispatchId: 1, vendor: 'codex', workdir: 'w' });
    expect(p.mode).toBe('resume');
    expect(p.includedEntryIds).not.toContain(c.entryId);
    expect(p.droppedEntryIds).not.toContain(c.entryId);
    expect(p.text).toContain('<chorus-board');
    expect(p.text).not.toContain('旧约束');
  });

  it('8. 恰好到期仍有效，过 1ms 就过期且状态落盘为 expired', () => {
    const { store, task, tick } = setup();
    const a = store.requestApproval({ taskId: task.taskId, kind: 'human_permission', action: 'rm -rf build', scope: 'repo', ttlMinutes: 1 });
    tick(60_000);
    expect(store.decideApproval(a.approvalId, 'approved', { actor: 'human', name: 'rami', via: 'cli-tty' }).status).toBe('approved');
    const b = store.requestApproval({ taskId: task.taskId, kind: 'human_permission', action: 'push', scope: 'origin', ttlMinutes: 1 });
    tick(60_001);
    expect(() => store.decideApproval(b.approvalId, 'approved', { actor: 'human', name: 'rami', via: 'cli-tty' })).toThrow(
      expect.objectContaining({ code: 'invalid_state' }),
    );
    expect(store.getApproval(b.approvalId).status).toBe('expired');
  });

  it('9. pullNotifications 返回本次写入的 deliveredAt', () => {
    const { store, task } = setup();
    store.notify({ taskId: task.taskId, kind: 'failed', message: 'x' });
    const [n] = store.pullNotifications();
    expect(n?.deliveredAt).toBe('2026-12-07T00:00:00.000Z');
  });
});
