// 对应 SPEC 3.5（双层会话游标）与第 4 节（交接包 buildHandoff / estimateTokens）的盲测验收用例。

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { ChorusStore } from '../../src/core/store.js';
import { buildHandoff, estimateTokens } from '../../src/core/context.js';

describe('provider sessions & handoff packet (SPEC 3.5, 4)', () => {
  let clock: Date;
  let store: ChorusStore;
  let taskId: string;

  const advanceMinutes = (min: number): void => {
    clock = new Date(clock.getTime() + min * 60 * 1000);
  };

  beforeEach(() => {
    clock = new Date('2026-03-01T00:00:00.000Z');
    store = ChorusStore.open({ dbPath: ':memory:', now: () => clock });
    taskId = store.createTask({
      title: '交接与游标测试',
      goal: '确保原生会话续跑时只回放增量且硬约束不丢',
    }).taskId;
  });

  afterEach(() => {
    store.close();
  });

  describe('estimateTokens（SPEC 4）', () => {
    it('按 ASCII 字符数/4 向上取整 + 非 ASCII 字符各算 1 估算 token', () => {
      expect(estimateTokens('')).toBe(0);
      expect(estimateTokens('abcdefgh')).toBe(2);
      expect(estimateTokens('abcde')).toBe(2);
      expect(estimateTokens('测试汉字')).toBe(4);
      expect(estimateTokens('abcd中文')).toBe(3);
      expect(estimateTokens('ab中文')).toBe(3);
    });
  });

  describe('双层会话游标（SPEC 3.5）', () => {
    it('confirmDelivery 游标只进不退（先 10 后 5 仍是 10），但 nativeSessionId 与 workdir 会被覆盖', () => {
      expect(store.getProviderSession(taskId, 'codex')).toBeNull();

      const s1 = store.confirmDelivery({
        taskId,
        vendor: 'codex',
        workdir: '/work/wt-1',
        nativeSessionId: 'thread-1',
        uptoSeq: 10,
      });
      expect(s1.profile).toBe('default');
      expect(s1.lastSyncedBoardSeq).toBe(10);
      expect(s1.nativeSessionId).toBe('thread-1');
      expect(s1.workdir).toBe('/work/wt-1');

      advanceMinutes(1);
      const s2 = store.confirmDelivery({
        taskId,
        vendor: 'codex',
        workdir: '/work/wt-2',
        nativeSessionId: 'thread-2',
        uptoSeq: 5,
      });
      expect(s2.lastSyncedBoardSeq).toBe(10);
      expect(s2.nativeSessionId).toBe('thread-2');
      expect(s2.workdir).toBe('/work/wt-2');

      const persisted = store.getProviderSession(taskId, 'codex');
      expect(persisted?.lastSyncedBoardSeq).toBe(10);
      expect(persisted?.nativeSessionId).toBe('thread-2');
      expect(persisted?.workdir).toBe('/work/wt-2');

      // 游标继续向前推进
      const s3 = store.confirmDelivery({
        taskId,
        vendor: 'codex',
        workdir: '/work/wt-3',
        nativeSessionId: 'thread-3',
        uptoSeq: 18,
      });
      expect(s3.lastSyncedBoardSeq).toBe(18);
    });

    it('dropProviderSession 会删除原生会话记录，之后 buildHandoff 走 fresh 模式', () => {
      const e1 = store.postEntry({
        taskId,
        kind: 'contract',
        body: '必须使用 NodeNext ESM',
        author: 'coord',
      });
      const { dispatch } = store.createDispatch({ taskId, vendor: 'agy', mode: 'write' });

      store.confirmDelivery({
        taskId,
        vendor: 'agy',
        workdir: '/work/a',
        nativeSessionId: 'conv-agy-1',
        uptoSeq: e1.seq,
      });

      const resumed = buildHandoff(store, {
        taskId,
        dispatchId: dispatch.dispatchId,
        vendor: 'agy',
        workdir: '/work/a',
      });
      expect(resumed.mode).toBe('resume');
      expect(resumed.nativeSessionId).toBe('conv-agy-1');

      store.dropProviderSession(taskId, 'agy');
      expect(store.getProviderSession(taskId, 'agy')).toBeNull();

      const fresh = buildHandoff(store, {
        taskId,
        dispatchId: dispatch.dispatchId,
        vendor: 'agy',
        workdir: '/work/a',
      });
      expect(fresh.mode).toBe('fresh');
      expect(fresh.nativeSessionId).toBeNull();
      expect(fresh.includedEntryIds).toContain(e1.entryId);
      expect(fresh.text).toContain('<chorus-board');
    });
  });

  describe('buildHandoff 增量回放、上限裁剪与审批注入（SPEC 4）', () => {
    it('resume 模式只回放 seq > 游标的增量，游标之前的条目 id 不出现在 includedEntryIds', () => {
      const oldContract = store.postEntry({
        taskId,
        kind: 'contract',
        body: '游标之前的硬约束',
        author: 'coord',
      });
      const oldMilestone = store.postEntry({
        taskId,
        kind: 'milestone',
        body: '游标之前的里程碑',
        author: 'codex',
      });

      store.confirmDelivery({
        taskId,
        vendor: 'codex',
        workdir: '/work/wt-1',
        nativeSessionId: 'codex-sess-1',
        uptoSeq: oldMilestone.seq,
      });

      const newContract = store.postEntry({
        taskId,
        kind: 'contract',
        body: '游标之后新增硬约束',
        author: 'coord',
      });
      const newMilestone = store.postEntry({
        taskId,
        kind: 'milestone',
        body: '游标之后新增里程碑',
        author: 'agy',
      });

      const { dispatch } = store.createDispatch({ taskId, vendor: 'codex', mode: 'write' });

      const packet = buildHandoff(store, {
        taskId,
        dispatchId: dispatch.dispatchId,
        vendor: 'codex',
        workdir: '/work/wt-1',
      });

      expect(packet.mode).toBe('resume');
      expect(packet.nativeSessionId).toBe('codex-sess-1');
      expect(packet.uptoSeq).toBe(store.lastSeq(taskId));
      expect(packet.uptoSeq).toBe(newMilestone.seq);

      expect(packet.includedEntryIds).not.toContain(oldContract.entryId);
      expect(packet.includedEntryIds).not.toContain(oldMilestone.entryId);
      expect(packet.includedEntryIds).toContain(newContract.entryId);
      expect(packet.includedEntryIds).toContain(newMilestone.entryId);
      expect(packet.droppedEntryIds).toEqual([]);
      expect(packet.overCap).toBe(false);
      expect(packet.text).toContain('<chorus-board');
    });

    it('增量里非 contract 条目超出 maxTokens 时进入 droppedEntryIds，但 open contract 全部保留且 uptoSeq 等于 lastSeq', () => {
      const before = store.postEntry({
        taskId,
        kind: 'milestone',
        body: '已同步的旧进展',
        author: 'codex',
      });
      store.confirmDelivery({
        taskId,
        vendor: 'codex',
        workdir: '/work/wt-1',
        nativeSessionId: 'codex-sess-cap',
        uptoSeq: before.seq,
      });

      const deltaContract = store.postEntry({
        taskId,
        kind: 'contract',
        body: '必须保留增量契约',
        author: 'coord',
      });

      // 8 条各 1200 字符的 milestone（约 2400 tokens），明显超出 maxTokens = 900
      const deltaMilestones = Array.from({ length: 8 }, (_, i) =>
        store.postEntry({
          taskId,
          kind: 'milestone',
          body: `M${i}-` + 'x'.repeat(1200),
          author: 'agy',
        }),
      );

      const { dispatch } = store.createDispatch({ taskId, vendor: 'codex', mode: 'write' });

      const packet = buildHandoff(store, {
        taskId,
        dispatchId: dispatch.dispatchId,
        vendor: 'codex',
        workdir: '/work/wt-1',
        maxTokens: 900,
      });

      expect(packet.mode).toBe('resume');
      expect(packet.includedEntryIds).toContain(deltaContract.entryId);
      expect(packet.droppedEntryIds.length).toBeGreaterThan(0);
      expect(packet.droppedEntryIds).not.toContain(deltaContract.entryId);

      // 每条非 contract 增量条目要么被包含、要么被裁掉，且不重叠
      const includedSet = new Set(packet.includedEntryIds);
      const droppedSet = new Set(packet.droppedEntryIds);
      for (const m of deltaMilestones) {
        const inInc = includedSet.has(m.entryId);
        const inDrop = droppedSet.has(m.entryId);
        expect(inInc !== inDrop).toBe(true);
      }

      // 被裁掉的条目也算已覆盖，uptoSeq 必须等于当前 lastSeq
      expect(packet.uptoSeq).toBe(store.lastSeq(taskId));
      expect(packet.text).toContain('<chorus-board');
    });

    it('contract 自身就超过 maxTokens 时，overCap 为 true，但 contract 仍全部带上、非 contract 被裁掉', () => {
      const before = store.postEntry({
        taskId,
        kind: 'milestone',
        body: 'baseline',
        author: 'codex',
      });
      store.confirmDelivery({
        taskId,
        vendor: 'codex',
        workdir: '/work/wt-1',
        nativeSessionId: 'codex-sess-overcap',
        uptoSeq: before.seq,
      });

      // 单条 contract 正文就有 1000 ASCII 字符（250 tokens），远超 maxTokens = 40
      const bigContract1 = store.postEntry({
        taskId,
        kind: 'contract',
        body: 'CONTRACT-A-' + 'c'.repeat(1000),
        author: 'coord',
      });
      const bigContract2 = store.postEntry({
        taskId,
        kind: 'contract',
        body: 'CONTRACT-B-' + 'd'.repeat(1000),
        author: 'coord',
      });
      const extraMilestone = store.postEntry({
        taskId,
        kind: 'milestone',
        body: 'MILESTONE-' + 'm'.repeat(400),
        author: 'agy',
      });

      const { dispatch } = store.createDispatch({ taskId, vendor: 'codex', mode: 'write' });

      const packet = buildHandoff(store, {
        taskId,
        dispatchId: dispatch.dispatchId,
        vendor: 'codex',
        workdir: '/work/wt-1',
        maxTokens: 40,
      });

      expect(packet.overCap).toBe(true);
      expect(packet.includedEntryIds).toContain(bigContract1.entryId);
      expect(packet.includedEntryIds).toContain(bigContract2.entryId);
      expect(packet.droppedEntryIds).toContain(extraMilestone.entryId);
      expect(packet.includedEntryIds).not.toContain(extraMilestone.entryId);
      expect(packet.uptoSeq).toBe(store.lastSeq(taskId));
      expect(packet.text).toContain('<chorus-board');
    });

    it('已批准且未过期的审批会出现在 text 中；已过期、待审批和已拒绝的审批不出现', () => {
      const validApproved = store.requestApproval({
        taskId,
        kind: 'human_permission',
        action: 'deploy_canary_cluster',
        scope: 'staging',
        ttlMinutes: 60,
      });
      store.decideApproval(validApproved.approvalId, 'approved', {
        actor: 'human',
        name: 'alice',
        via: 'cli',
      });

      const expiredApproved = store.requestApproval({
        taskId,
        kind: 'human_permission',
        action: 'drop_legacy_index',
        scope: 'db',
        ttlMinutes: 10,
      });
      store.decideApproval(expiredApproved.approvalId, 'approved', {
        actor: 'human',
        name: 'alice',
        via: 'cli',
      });

      // 待审批与已拒绝的审批
      store.requestApproval({
        taskId,
        kind: 'human_permission',
        action: 'pending_secret_rotation',
        scope: 'vault',
        ttlMinutes: 60,
      });
      const deniedApp = store.requestApproval({
        taskId,
        kind: 'human_permission',
        action: 'denied_force_push',
        scope: 'main',
        ttlMinutes: 60,
      });
      store.decideApproval(deniedApp.approvalId, 'denied', {
        actor: 'human',
        name: 'alice',
        via: 'cli',
      });

      // 推进 20 分钟：expiredApproved 过期，validApproved 仍在 60 分钟有效期内
      advanceMinutes(20);

      const { dispatch } = store.createDispatch({ taskId, vendor: 'claude', mode: 'write' });
      const packet = buildHandoff(store, {
        taskId,
        dispatchId: dispatch.dispatchId,
        vendor: 'claude',
        workdir: '/work/wt-claude',
      });

      expect(packet.text).toContain('<chorus-board');
      expect(packet.text).toContain('deploy_canary_cluster');
      expect(packet.text).not.toContain('drop_legacy_index');
      expect(packet.text).not.toContain('pending_secret_rotation');
      expect(packet.text).not.toContain('denied_force_push');
    });
  });
});
