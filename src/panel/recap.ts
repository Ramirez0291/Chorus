import { hasColumn } from '../core/db.js';
import type { ReadOnlyDb } from './readonly.js';
import type { Workflow } from '../core/workflow.js';

// One row per recorded event, not a reconstruction from message similarity.
// Keep old, ungrouped tasks visible and never consume notifications.
export function recap(db: ReadOnlyDb, now: Date, days: number, limit = 100) {
  const since = new Date(now.getTime() - days * 86400000).toISOString();
  const conn = db.open();
  // A note to a colleague is not a question for the user. Older databases have no recipient yet.
  const mail = conn !== null && hasColumn(conn, 'board_entries', 'recipient');
  const rows = db.all(`
    WITH events AS (
      SELECT created_at at, task_id, NULL dispatch_id, 'plan' kind, coordinator actor, goal body, '' status, task_id uid
      FROM tasks WHERE created_at >= ?
      UNION ALL
      SELECT COALESCE(started_at,created_at),task_id,dispatch_id,'start',vendor,mode,status, 's'||dispatch_id
      FROM dispatches WHERE COALESCE(started_at,created_at) >= ?
      UNION ALL
      SELECT ended_at,task_id,dispatch_id,'finish',vendor,CASE WHEN status='succeeded' THEN summary ELSE COALESCE(error,summary,'') END,status,'f'||dispatch_id
      FROM dispatches WHERE ended_at >= ?
      UNION ALL
      SELECT a.ts,a.task_id,a.dispatch_id,'finish',d.vendor,json_extract(a.detail_json,'$.reason'),'unknown','u'||a.id
      FROM audit_log a JOIN dispatches d ON d.dispatch_id=a.dispatch_id WHERE a.event='marked_unknown' AND a.ts >= ?
      UNION ALL
      SELECT created_at,task_id,dispatch_id,${mail ? "CASE WHEN recipient IS NULL THEN kind ELSE 'message' END,author,CASE WHEN recipient IS NULL THEN body ELSE '写给 '||recipient||'：'||body END" : 'kind,author,body'},status,entry_id FROM board_entries WHERE created_at >= ?
      UNION ALL
      SELECT created_at,task_id,dispatch_id,'approval','',action,status,approval_id FROM approvals WHERE created_at >= ?
      UNION ALL
      SELECT decided_at,task_id,dispatch_id,'decision',decided_by,action,status,'d'||approval_id FROM approvals WHERE decided_at >= ?
    )
    SELECT e.at,e.task_id,e.dispatch_id,e.kind,e.actor,e.status,t.title,t.repo_path,
      substr(COALESCE(e.body,''),1,500) excerpt, length(e.body) AS size,
      (SELECT json_extract(detail_json,'$.status') FROM audit_log a
       WHERE a.dispatch_id=e.dispatch_id AND a.event='workflow_report' LIMIT 1) report
    FROM events e JOIN tasks t ON e.task_id=t.task_id
    ORDER BY e.at DESC, CASE e.kind WHEN 'plan' THEN 0 WHEN 'start' THEN 1 ELSE 2 END DESC, uid DESC LIMIT ?
  `, since, since, since, since, since, since, since, limit + 1);
  const links = new Map<string, { workflowId: string; title: string; role: string; after: string[]; assignment: string }>();
  for (const r of db.all("SELECT value FROM meta WHERE key GLOB 'workflow:*'")) {
    const w = JSON.parse(String(r.value)) as Workflow;
    for (const step of w.steps) links.set(step.taskId, {
      workflowId: w.workflow_id, title: w.title, role: step.role, assignment: step.goal,
      after: step.after.map(id => w.steps.find(s => s.id === id)!.role),
    });
  }
  return {
    more: rows.length > limit,
    items: rows.slice(0,limit).map(r => ({
      taskId: r.task_id, title: r.title, repoPath: r.repo_path, at: r.at, actor: r.actor,
      dispatchId: r.dispatch_id, kind: r.kind, status: r.status, report: r.report,
      text: String(r.excerpt) + (Number(r.size) > 500 ? '…' : ''),
      ...links.get(String(r.task_id)),
    })),
  };
}
