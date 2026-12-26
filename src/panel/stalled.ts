import type { DatabaseSync } from 'node:sqlite';
import { loadConfig } from '../core/config.js';
import { hasColumn } from '../core/db.js';
import { isBusy } from '../core/mail.js';
import { ChorusStore } from '../core/store.js';
import { planBudget, STEP_STATE, workflowStatus } from '../core/workflow.js';

// 停工提醒：协作计划开了工、没做完，却没人在跑，「需要你」里也没有它的别的事项。
// 节奏照 Alma：3 分钟没动静说一次，之后每 10 分钟一次，最多 3 次；有人接着干了才重新数。
const STALL_MS = 3 * 60_000;
const REPEAT_MS = 10 * 60_000;
const MAX_TIMES = 3;
// 隔了一天还没人管的，多半是不打算做了，不再翻出来
const FORGET_MS = 24 * 3_600_000;

export interface StalledPlan {
  key: string;
  workflowId: string;
  title: string;
  /** 卡在这一步 */
  taskId: string;
  /** 最后一次有动静是什么时候 */
  since: string;
  minutes: number;
  steps: { id: string; state: string; mode: 'read' | 'write'; canRun: boolean }[];
  limited: { used: number; max: number } | null;
}

// 有自己事项的状态，不重复提醒
const COVERED = new Set(['question', 'approval', 'failed', 'unknown']);
const STUCK = new Set(['ready', 'review', 'asking']);

/** 只读，每秒轮询里算：先用一条 SQL 筛出安静了 3 分钟到一天的计划，通常一份都没有 */
export function stalledPlans(db: DatabaseSync, home: string, now: Date): StalledPlan[] {
  // 老库还没被新版本打开过：等主窗口或终端用过一次再说
  if (!hasColumn(db, 'board_entries', 'recipient')) return [];
  const iso = (ms: number) => new Date(now.getTime() - ms).toISOString();
  const quiet = db
    .prepare(
      `SELECT json_extract(m.value, '$.workflow_id') AS id, MAX(MAX(t.updated_at,
          COALESCE((SELECT MAX(COALESCE(ended_at, started_at, created_at)) FROM dispatches WHERE task_id = t.task_id), ''),
          COALESCE((SELECT MAX(created_at) FROM board_entries WHERE task_id = t.task_id), ''),
          COALESCE((SELECT MAX(COALESCE(decided_at, created_at)) FROM approvals WHERE task_id = t.task_id), ''),
          COALESCE((SELECT MAX(delivered_at) FROM notifications WHERE task_id = t.task_id), ''))) AS since
       FROM meta m, json_each(m.value, '$.steps') s JOIN tasks t ON t.task_id = json_extract(s.value, '$.taskId')
       WHERE m.key GLOB 'workflow:*'
       GROUP BY m.key HAVING SUM(t.status = 'open') > 0 AND since BETWEEN ? AND ?
       ORDER BY since DESC LIMIT 20`,
    )
    .all(iso(FORGET_MS), iso(STALL_MS)) as { id: string; since: string }[];
  if (!quiet.length) return [];

  const store = ChorusStore.view(db, () => now);
  const cfg = loadConfig(home);
  return quiet.flatMap(({ id, since }) => {
    const plan = workflowStatus(store, id);
    const stuck = plan.steps.filter((s) => STUCK.has(s.state));
    // 一步都没启动过的只是计划，不算停工
    if (!stuck.length || !plan.steps.some((s) => s.dispatchId) || plan.steps.some((s) => COVERED.has(s.state) || isBusy(store, s.taskId))) return [];
    const quietMs = now.getTime() - Date.parse(since);
    const times = Math.min(MAX_TIMES, 1 + Math.floor((quietMs - STALL_MS) / REPEAT_MS));
    const { used, max } = planBudget(store, cfg, plan);
    return {
      // 换一次 key，桌面端就当成新的一条，再提醒一次；到第 3 次就不再变
      key: `stalled:${times}:${Date.parse(since).toString(36)}:${id}`,
      workflowId: id,
      title: plan.title,
      taskId: stuck[0]!.taskId,
      since,
      minutes: (STALL_MS + (times - 1) * REPEAT_MS) / 60_000,
      steps: stuck.map((s) => ({ id: s.id, state: STEP_STATE[s.state], mode: s.mode, canRun: s.state === 'ready' && s.handoff === 'summary' })),
      limited: used >= max ? { used, max } : null,
    };
  });
}
