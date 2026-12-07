// 对应 SPEC 3.4（布告板：有界读写、搜索、访问、任务简报与围栏保护）的盲测验收用例。

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { ChorusStore } from '../../src/core/store.js';
import {
  BOARD_BODY_MAX,
  BOARD_REFS_MAX,
  BOARD_SEARCH_MAX,
  BOARD_VISIT_MAX,
  ChorusError,
  type BoardKind,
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

describe('board bounded read/write & taskBrief (SPEC 3.4)', () => {
  let clock: Date;
  let store: ChorusStore;
  let taskId: string;

  beforeEach(() => {
    clock = new Date('2026-02-01T00:00:00.000Z');
    store = ChorusStore.open({ dbPath: ':memory:', now: () => clock });
    taskId = store.createTask({ title: '布告板测试', goal: '验证有界读写契约' }).taskId;
  });

  afterEach(() => {
    store.close();
  });

  describe('postEntry 输入校验与状态更新', () => {
    it('body 空串或纯空白抛 invalid_input；恰好 1500 字符允许；超过 1500 字符抛 body_too_long', () => {
      expect(BOARD_BODY_MAX).toBe(1500);

      expectChorusError(
        () => store.postEntry({ taskId, kind: 'milestone', body: '', author: 'coord' }),
        'invalid_input',
      );
      expectChorusError(
        () => store.postEntry({ taskId, kind: 'milestone', body: '   \n\t  ', author: 'coord' }),
        'invalid_input',
      );

      const exact = 'a'.repeat(BOARD_BODY_MAX);
      const okEntry = store.postEntry({
        taskId,
        kind: 'milestone',
        body: exact,
        author: 'coord',
      });
      expect(okEntry.body).toHaveLength(BOARD_BODY_MAX);
      expect(okEntry.status).toBe('open');
      expect(okEntry.refs).toEqual([]);

      const tooLong = 'a'.repeat(BOARD_BODY_MAX + 1);
      expectChorusError(
        () => store.postEntry({ taskId, kind: 'milestone', body: tooLong, author: 'coord' }),
        'body_too_long',
      );
    });

    it('refs 最多 10 个，超过 10 个抛 limit_exceeded', () => {
      expect(BOARD_REFS_MAX).toBe(10);

      const tenRefs = Array.from({ length: BOARD_REFS_MAX }, (_, i) => `file-${i}.ts`);
      const entry = store.postEntry({
        taskId,
        kind: 'artifact_ref',
        body: '十个引用刚好允许',
        refs: tenRefs,
        author: 'coord',
      });
      expect(entry.refs).toEqual(tenRefs);

      const elevenRefs = Array.from({ length: BOARD_REFS_MAX + 1 }, (_, i) => `file-${i}.ts`);
      expectChorusError(
        () =>
          store.postEntry({
            taskId,
            kind: 'artifact_ref',
            body: '超过上限',
            refs: elevenRefs,
            author: 'coord',
          }),
        'limit_exceeded',
      );
    });

    it('非法 kind 抛 invalid_input；任务不存在抛 not_found', () => {
      expectChorusError(
        () =>
          store.postEntry({
            taskId,
            kind: 'debug_log' as unknown as BoardKind,
            body: '不允许的种类',
            author: 'coord',
          }),
        'invalid_input',
      );

      expectChorusError(
        () =>
          store.postEntry({
            taskId: 't_notexist',
            kind: 'contract',
            body: '任务不存在',
            author: 'coord',
          }),
        'not_found',
      );
    });

    it('setEntryStatus 可更新条目状态为 resolved 或 superseded', () => {
      const entry = store.postEntry({
        taskId,
        kind: 'contract',
        body: '初始约束',
        author: 'coord',
      });
      expect(entry.status).toBe('open');

      const resolved = store.setEntryStatus(entry.entryId, 'resolved');
      expect(resolved.status).toBe('resolved');

      const superseded = store.setEntryStatus(entry.entryId, 'superseded');
      expect(superseded.status).toBe('superseded');
    });
  });

  describe('boardSearch 检索、上限、打分与排序', () => {
    it('传 topK: 50 也最多返回 5 条（BOARD_SEARCH_MAX），且按 seq 降序排列同分条目', () => {
      expect(BOARD_SEARCH_MAX).toBe(5);

      const created = Array.from({ length: 8 }, (_, i) =>
        store.postEntry({
          taskId,
          kind: 'milestone',
          body: `cache item number ${i + 1}`,
          author: 'coord',
        }),
      );

      const hits = store.boardSearch(taskId, 'cache', 50);
      expect(hits).toHaveLength(BOARD_SEARCH_MAX);
      // 同分按 seq 降序，应为最新的 5 条
      expect(hits.map((h) => h.entryId)).toEqual(
        created
          .slice(-BOARD_SEARCH_MAX)
          .reverse()
          .map((e) => e.entryId),
      );
    });

    it('ASCII 词不分大小写匹配，按命中词数降序、同分按 seq 降序，snippet 取前 200 字符', () => {
      const e1 = store.postEntry({
        taskId,
        kind: 'milestone',
        body: 'TypeScript build passed',
        author: 'coord',
      });
      const e2 = store.postEntry({
        taskId,
        kind: 'milestone',
        body: 'TYPESCRIPT compiler ERROR on Windows ' + 'x'.repeat(250),
        author: 'coord',
      });
      const e3 = store.postEntry({
        taskId,
        kind: 'milestone',
        body: 'another typescript note',
        author: 'coord',
      });

      const hits = store.boardSearch(taskId, 'typescript ERROR');
      expect(hits.map((h) => h.entryId)).toEqual([e2.entryId, e3.entryId, e1.entryId]);
      expect(hits[0]?.score).toBe(2);
      expect(hits[1]?.score).toBe(1);
      expect(hits[2]?.score).toBe(1);
      expect(hits[0]?.snippet).toBe(e2.body.slice(0, 200));
      expect(hits[0]?.snippet).toHaveLength(200);
    });

    it('中文按相邻双字匹配（单字按单字），多双字命中得分更高；无命中返回空数组', () => {
      const eOnlyNarrow = store.postEntry({
        taskId,
        kind: 'milestone',
        body: '修复窄屏布局错位',
        author: 'coord',
      });
      const eNarrowPrice = store.postEntry({
        taskId,
        kind: 'milestone',
        body: '修复窄屏价格卡片折叠问题',
        author: 'coord',
      });

      // 搜“窄屏”两条都命中，按 seq 降序
      const narrowHits = store.boardSearch(taskId, '窄屏');
      expect(narrowHits.map((h) => h.entryId)).toEqual([
        eNarrowPrice.entryId,
        eOnlyNarrow.entryId,
      ]);

      // 搜“窄屏价格”（相邻双字：窄屏、屏价、价格），eNarrowPrice 命中 3 个，eOnlyNarrow 命中 1 个
      const priceHits = store.boardSearch(taskId, '窄屏价格');
      expect(priceHits.map((h) => h.entryId)).toEqual([
        eNarrowPrice.entryId,
        eOnlyNarrow.entryId,
      ]);
      expect(priceHits[0]!.score).toBeGreaterThan(priceHits[1]!.score);

      // 单字中文匹配
      const singleCharHits = store.boardSearch(taskId, '价');
      expect(singleCharHits.map((h) => h.entryId)).toEqual([eNarrowPrice.entryId]);

      // 无命中返回空数组
      expect(store.boardSearch(taskId, '完全不存在的关键词xyz')).toEqual([]);
    });

    it('boardSearch 只返回当前任务的条目，不跨任务泄漏', () => {
      const otherTaskId = store.createTask({ title: '其他任务', goal: '隔离' }).taskId;
      store.postEntry({
        taskId: otherTaskId,
        kind: 'milestone',
        body: 'sharedkeyword in other task',
        author: 'coord',
      });
      const mine = store.postEntry({
        taskId,
        kind: 'milestone',
        body: 'sharedkeyword in my task',
        author: 'coord',
      });

      const hits = store.boardSearch(taskId, 'sharedkeyword');
      expect(hits.map((h) => h.entryId)).toEqual([mine.entryId]);
    });
  });

  describe('boardVisit 按需取回', () => {
    it('超过 10 个 id 抛 limit_exceeded；不存在的 id 略过；严格按传入顺序返回', () => {
      expect(BOARD_VISIT_MAX).toBe(10);

      const entries = Array.from({ length: 11 }, (_, i) =>
        store.postEntry({
          taskId,
          kind: 'milestone',
          body: `entry ${i}`,
          author: 'coord',
        }),
      );

      // 11 个 id 超限
      expectChorusError(
        () => store.boardVisit(entries.map((e) => e.entryId)),
        'limit_exceeded',
      );

      // 10 个 id 允许
      const tenVisited = store.boardVisit(entries.slice(0, BOARD_VISIT_MAX).map((e) => e.entryId));
      expect(tenVisited).toHaveLength(BOARD_VISIT_MAX);

      // 不存在的 id 略过，且按传入顺序返回
      const ordered = store.boardVisit([
        entries[5]!.entryId,
        'E999999',
        entries[1]!.entryId,
        'nonexistent',
        entries[3]!.entryId,
      ]);
      expect(ordered.map((e) => e.entryId)).toEqual([
        entries[5]!.entryId,
        entries[1]!.entryId,
        entries[3]!.entryId,
      ]);
    });
  });

  describe('entriesSince 与 lastSeq', () => {
    it('空任务 lastSeq 为 0；写入后按 seq 升序返回增量，且任务间互不干扰', () => {
      expect(store.lastSeq(taskId)).toBe(0);
      expect(store.entriesSince(taskId, 0)).toEqual([]);

      const otherTaskId = store.createTask({ title: 'Task B', goal: 'Goal B' }).taskId;

      const e1 = store.postEntry({ taskId, kind: 'contract', body: 'C1', author: 'coord' });
      store.postEntry({ taskId: otherTaskId, kind: 'milestone', body: 'Other', author: 'coord' });
      const e2 = store.postEntry({ taskId, kind: 'milestone', body: 'M1', author: 'coord' });
      const e3 = store.postEntry({ taskId, kind: 'question', body: 'Q1', author: 'coord' });

      expect(store.lastSeq(taskId)).toBe(e3.seq);
      expect(store.entriesSince(taskId, 0).map((e) => e.entryId)).toEqual([
        e1.entryId,
        e2.entryId,
        e3.entryId,
      ]);
      expect(store.entriesSince(taskId, e1.seq).map((e) => e.entryId)).toEqual([
        e2.entryId,
        e3.entryId,
      ]);
      expect(store.entriesSince(taskId, e3.seq)).toEqual([]);
    });
  });

  describe('taskBrief 换窗口接管简报', () => {
    it('返回完整 open contract（升序不截断）、最新 5 条 milestone（降序）、open question、最新 10 条 artifact_ref（降序）、activeDispatch、pendingApprovals 与 lastSeq', () => {
      // 12 条 open contract + 1 条 resolved contract
      const openContracts = Array.from({ length: 12 }, (_, i) =>
        store.postEntry({
          taskId,
          kind: 'contract',
          body: `硬约束 ${i + 1}`,
          author: 'coord',
        }),
      );
      const closedContract = store.postEntry({
        taskId,
        kind: 'contract',
        body: '已解决的旧约束',
        author: 'coord',
      });
      store.setEntryStatus(closedContract.entryId, 'resolved');

      // 7 条 milestone
      const milestones = Array.from({ length: 7 }, (_, i) =>
        store.postEntry({
          taskId,
          kind: 'milestone',
          body: `里程碑 ${i + 1}`,
          author: 'coord',
        }),
      );

      // 2 条 open question + 1 条 resolved question
      const q1 = store.postEntry({ taskId, kind: 'question', body: '问题 1', author: 'coord' });
      const q2 = store.postEntry({ taskId, kind: 'question', body: '问题 2', author: 'coord' });
      const qClosed = store.postEntry({
        taskId,
        kind: 'question',
        body: '已解决的问题',
        author: 'coord',
      });
      store.setEntryStatus(qClosed.entryId, 'resolved');

      // 12 条 artifact_ref
      const artifacts = Array.from({ length: 12 }, (_, i) =>
        store.postEntry({
          taskId,
          kind: 'artifact_ref',
          body: `产物 ${i + 1}`,
          refs: [`out/${i + 1}.txt`],
          author: 'coord',
        }),
      );

      // 1 个活动派遣
      const { dispatch } = store.createDispatch({
        taskId,
        vendor: 'codex',
        mode: 'write',
      });
      store.markRunning(taskId, dispatch.dispatchId);

      // 1 个 pending 审批 + 1 个已批准审批
      const pendingApp = store.requestApproval({
        taskId,
        dispatchId: dispatch.dispatchId,
        kind: 'human_permission',
        action: 'push_branch',
        scope: 'origin',
      });
      const approvedApp = store.requestApproval({
        taskId,
        dispatchId: dispatch.dispatchId,
        kind: 'ambiguity',
        action: 'pick_format',
        scope: 'json',
      });
      store.decideApproval(approvedApp.approvalId, 'approved', {
        actor: 'agent',
        name: 'coord',
        via: 'mcp',
      });

      const brief = store.taskBrief(taskId);

      expect(brief.task.taskId).toBe(taskId);
      // contract 全部 open，升序，不截断
      expect(brief.contracts.map((c) => c.entryId)).toEqual(openContracts.map((c) => c.entryId));
      // milestone 只取最新 5 条，降序
      expect(brief.milestones.map((m) => m.entryId)).toEqual(
        milestones
          .slice(-5)
          .reverse()
          .map((m) => m.entryId),
      );
      // openQuestions 只含 open
      expect(brief.openQuestions.map((q) => q.entryId).sort()).toEqual(
        [q1.entryId, q2.entryId].sort(),
      );
      // artifacts 只取最新 10 条，降序
      expect(brief.artifacts.map((a) => a.entryId)).toEqual(
        artifacts
          .slice(-10)
          .reverse()
          .map((a) => a.entryId),
      );
      // activeDispatch 与 pendingApprovals
      expect(brief.activeDispatch?.dispatchId).toBe(dispatch.dispatchId);
      expect(brief.pendingApprovals.map((a) => a.approvalId)).toEqual([pendingApp.approvalId]);
      expect(brief.lastSeq).toBe(store.lastSeq(taskId));
    });

    it('无派遣任务时 taskBrief.activeDispatch 为 null', () => {
      const brief = store.taskBrief(taskId);
      expect(brief.activeDispatch).toBeNull();
      expect(brief.lastSeq).toBe(0);
    });
  });

  describe('worker 写入围栏保护与通知触发规则', () => {
    it('带有效活动 dispatchId 的写入通过；带过期/已替换 dispatchId 的写入抛 stale_dispatch', () => {
      const d1 = store.createDispatch({ taskId, vendor: 'codex', mode: 'write' });
      store.markRunning(taskId, d1.dispatch.dispatchId);

      const okEntry = store.postEntry({
        taskId,
        dispatchId: d1.dispatch.dispatchId,
        kind: 'milestone',
        body: '活动 worker 写入成功',
        author: 'codex',
      });
      expect(okEntry.dispatchId).toBe(d1.dispatch.dispatchId);

      // 替换成 d2 后，d1 再写布告板必须被围栏拦截
      store.createDispatch({ taskId, vendor: 'agy', mode: 'write', replace: true });

      expectChorusError(
        () =>
          store.postEntry({
            taskId,
            dispatchId: d1.dispatch.dispatchId,
            kind: 'milestone',
            body: '旧 worker 不得写入',
            author: 'codex',
          }),
        'stale_dispatch',
      );

      // 不带 dispatchId 的协调者写入不受 worker 围栏影响
      const coordEntry = store.postEntry({
        taskId,
        kind: 'contract',
        body: '协调者补充约束',
        author: 'coord',
      });
      expect(coordEntry.dispatchId).toBeNull();
    });

    it('question 带 dispatchId 产生 question 通知；milestone、artifact_ref 及不带 dispatchId 的 question 不产生通知', () => {
      const { dispatch } = store.createDispatch({ taskId, vendor: 'codex', mode: 'write' });
      store.markRunning(taskId, dispatch.dispatchId);

      // milestone 与 artifact_ref（即便带 dispatchId）都不产生通知
      store.postEntry({
        taskId,
        dispatchId: dispatch.dispatchId,
        kind: 'milestone',
        body: '完成第一阶段',
        author: 'codex',
      });
      store.postEntry({
        taskId,
        dispatchId: dispatch.dispatchId,
        kind: 'artifact_ref',
        body: '输出补丁',
        refs: ['diff.patch'],
        author: 'codex',
      });
      // 不带 dispatchId 的 question 也不产生通知
      store.postEntry({
        taskId,
        kind: 'question',
        body: '协调者自记问题',
        author: 'coord',
      });

      expect(store.pullNotifications({ taskId })).toEqual([]);

      // 带 dispatchId 的 question 产生一条 question 通知
      store.postEntry({
        taskId,
        dispatchId: dispatch.dispatchId,
        kind: 'question',
        body: '是否需要兼容旧版配置？',
        author: 'codex',
      });

      const notifs = store.pullNotifications({ taskId });
      expect(notifs).toHaveLength(1);
      expect(notifs[0]?.kind).toBe('question');
      expect(notifs[0]?.taskId).toBe(taskId);
      expect(notifs[0]?.dispatchId).toBe(dispatch.dispatchId);
    });
  });
});
