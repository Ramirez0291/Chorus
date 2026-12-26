import { effectiveRun, loadConfig } from './core/config.js';
import { isBusy, lastWork, openAsks, pendingMail, planOf, waitingOn, type WorkerId } from './core/mail.js';
import { replyKey, wakeKey, type ChorusStore } from './core/store.js';
import { ChorusError, type CreateDispatchInput } from './core/types.js';
import { planBudget, runSteps, workflowStatus, type Workflow } from './core/workflow.js';
import { readRunSpec, startDetached } from './detach.js';
import type { ChorusConfig } from './panel/types.js';

// 接力：谁的事做完了，就在它收尾的时候叫下一个，不用常驻进程。
// 三个时机会来这里看一眼：runner 收尾、问题答完或审批批完、有人点名留言。
// 自动启动的一律只读，而且受每份计划的派遣上限约束；写入步骤永远等主窗口或人来启动。

type Start = typeof startDetached;

const ANSWER = `有人在等你回答，见「写给你的留言」。用你已有的上下文回答，需要就再查，但这次是只读的，不要改文件。
把完整答案写进回报块的 summary，Chorus 会原样转给提问的人。不寒暄，也不重复你之前的结论。`;

const CONTINUE = `有写给你的回复，见「写给你的留言」和「硬约束」。接着完成你原来的任务。
这次的回报会取代你上一次的结论：summary 里写完整结论，不要只写变化。留言里如果还有人向你提问，也在 summary 里一并回答。`;

const text = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** 同一个原因只告诉主窗口一次 */
function tellMain(store: ChorusStore, taskId: string, reason: string, message: string): void {
  if (store.auditLog({ taskId, event: 'relay_stopped' }).some((a) => (a.detail as { reason?: string } | null)?.reason === reason)) return;
  store.audit('relay_stopped', { taskId, detail: { reason, message } });
  store.notify({ taskId, kind: 'question', message });
}

interface Baton {
  store: ChorusStore;
  home: string;
  cfg: ChorusConfig;
  plan: Workflow | null;
  /** 停下来的原因挂在哪件任务上：同一份计划固定用第一步，免得每步各说一遍 */
  anchor: string;
  limit: CreateDispatchInput['limit'] | null;
  start: Start;
}

function baton(store: ChorusStore, home: string, taskId: string, start: Start): Baton {
  const cfg = loadConfig(home);
  const plan = planOf(store, taskId);
  return {
    store,
    home,
    cfg,
    plan,
    anchor: plan?.steps[0]?.taskId ?? taskId,
    limit: plan ? { taskIds: plan.steps.map((s) => s.taskId), max: planBudget(store, cfg, plan).max } : { taskIds: [taskId], max: cfg.dispatch.maxPerPlan },
    start,
  };
}

function hitLimit(b: Baton): void {
  const what = b.plan ? `协作计划 ${b.plan.workflow_id}` : `任务 ${b.anchor}`;
  const max = b.limit?.max;
  tellMain(b.store, b.anchor, `limit:${max}`, `${what} 已经派了 ${max} 次，到了上限，自动接力停在这里。剩下的由你决定要不要启动，上限在设置的「每份计划的派遣上限」里改。`);
}

// 前面的步骤都做完了、自己是只读的，就启动。没有前置步骤的是起点，起点永远由主窗口来定。
// handoff=full 要把上游原文交出去，得用户授权过才行，也不自动启动。
function startReady(b: Baton, plan: Workflow): string[] {
  const notes: string[] = [];
  const ready = workflowStatus(b.store, plan.workflow_id).steps.filter((s) => s.state === 'ready' && s.after.length > 0 && s.mode === 'read' && s.handoff === 'summary');
  for (const s of ready) {
    let limited = false;
    const start: Start = (store, home, input, spec) => {
      try {
        return b.start(store, home, { ...input, limit: b.limit ?? undefined, trigger: 'relay' }, spec);
      } catch (err) {
        limited = err instanceof ChorusError && err.code === 'limit_exceeded';
        throw err;
      }
    };
    let error: string;
    try {
      const [r] = runSteps(b.store, b.home, plan.workflow_id, [s.id], false, start);
      if (r?.dispatchId !== undefined) {
        // reused：主窗口或另一个 runner 抢先启动了
        if (!r.reused) {
          b.store.audit('auto_relay', { taskId: s.taskId, dispatchId: r.dispatchId, detail: { workflow: plan.workflow_id, step: s.id, after: s.after } });
          notes.push(`接力：${s.id} 已启动（d${r.dispatchId}）`);
        }
        continue;
      }
      error = r?.error ?? '没有返回派遣';
    } catch (err) {
      error = text(err);
    }
    if (limited) hitLimit(b);
    else tellMain(b.store, s.taskId, `start:${s.id}`, `协作计划 ${plan.workflow_id} 的 ${s.id} 没能自动启动：${error}`);
    notes.push(`接力：${s.id} 没启动，${error}`);
  }
  return notes;
}

export interface WakeResult {
  outcome: 'woken' | 'busy' | 'not_started' | 'needs_main' | 'held' | 'stopped';
  note: string;
  dispatchId?: number;
}

/**
 * 有没送到的留言，就续会话叫醒它。没有留言返回 null。
 * 新的提问随时可以叫它来答；回复要等它问出去的都有了着落，再一起交给它接着干，免得来一条跑一轮。
 */
function wake(b: Baton, w: WorkerId, byMain = false): WakeResult | null {
  const { store, home, cfg } = b;
  const mail = pendingMail(store, w);
  const last = mail.at(-1);
  if (!last || store.getTask(w.taskId).status !== 'open') return null;
  // 没有会话就不硬叫：开工时的交接包会带上这些留言
  if (!store.getProviderSession(w.taskId, w.vendor, w.profile)) {
    return isBusy(store, w.taskId) ? { outcome: 'busy', note: '对方正忙，忙完会看到' } : { outcome: 'not_started', note: '对方还没开工，开工时会看到' };
  }
  if (isBusy(store, w.taskId)) return { outcome: 'busy', note: '对方正忙，忙完会看到' };

  const work = lastWork(store, w);
  const asked = mail.some((e) => e.kind === 'question');
  const replied = mail.some((e) => e.kind !== 'question');
  const { colleagues, main } = waitingOn(store, w);
  const waiting = colleagues.length + main.length > 0;
  const unfinished = work !== null && store.reportStatus(work.dispatchId) === 'question';
  let resume = replied && (byMain ? last.kind !== 'question' : unfinished && !waiting);
  if (!byMain && !asked && !resume) {
    if (waiting) return { outcome: 'held', note: '它问的还没全答完，答完一起给它' };
    if (!openAsks(store, w).length) return { outcome: 'held', note: '只是补充说明，对方下次开工时会看到' };
  }
  if (resume && work?.mode === 'write') {
    // 收到回复要接着改代码，那是写入，不能自动启动
    const name = b.plan?.steps.find((s) => s.taskId === w.taskId)?.id ?? w.taskId;
    if (!byMain) tellMain(store, w.taskId, `mail:${last.entryId}`, `${name}（${w.vendor}）等的回复到了（${last.entryId}）。它在写入步骤，要由你用 mode=write 续派，回复会随交接包送到。`);
    if (!asked) return { outcome: 'needs_main', note: '对方在写入步骤，用 mode=write 续派时会看到' };
    resume = false;
  }
  try {
    const { dispatch, reused } = b.start(
      store,
      home,
      {
        taskId: w.taskId,
        vendor: w.vendor,
        profile: w.profile,
        mode: 'read',
        idemKey: resume ? replyKey(last.entryId) : wakeKey(last.entryId),
        // 主窗口亲自点名的不受上限约束
        limit: b.limit ?? undefined,
        trigger: resume ? 'reply' : 'wake',
      },
      { ...effectiveRun(cfg, w.vendor, lastModel(store, work?.dispatchId)), instruction: resume ? CONTINUE : ANSWER, freshContext: upstream(home, work?.dispatchId) },
    );
    // 为这条留言叫过一次了（那次可能失败了）：不反复叫
    if (reused) return { outcome: 'stopped', note: `为 ${last.entryId} 叫过它一次了（d${dispatch.dispatchId} ${dispatch.status}），不重复叫` };
    return { outcome: 'woken', dispatchId: dispatch.dispatchId, note: `已叫醒 ${w.vendor}（d${dispatch.dispatchId}）${resume ? '接着干' : '来回答'}` };
  } catch (err) {
    if (!(err instanceof ChorusError)) throw err;
    if (err.code === 'limit_exceeded') hitLimit(b);
    // dispatch_active：别的 runner 抢先一步；circuit_open：连着失败过，主窗口已经收到失败通知
    return { outcome: err.code === 'dispatch_active' ? 'busy' : 'stopped', note: `没叫醒 ${w.vendor}：${err.message}` };
  }
}

// 续会话要沿用它上次的模型，不然同一段会话前后换了脑子
function lastModel(store: ChorusStore, dispatchId: number | undefined): { model?: string; effort?: string } {
  if (dispatchId === undefined) return {};
  const r = store.db.prepare("SELECT detail_json FROM audit_log WHERE dispatch_id = ? AND event = 'run_finished' ORDER BY id DESC LIMIT 1").get(dispatchId);
  const d = r ? (JSON.parse(String(r.detail_json)) as { model?: string | null; effort?: string | null }) : null;
  return { model: d?.model ?? undefined, effort: d?.effort ?? undefined };
}

// 会话续不上、退回新会话时，它开工时拿到的上游结果要重新给一遍
function upstream(home: string, dispatchId: number | undefined): string | undefined {
  if (dispatchId === undefined) return undefined;
  try {
    const spec = readRunSpec(home, dispatchId);
    return spec.handoffContext ?? spec.freshContext;
  } catch {
    return undefined;
  }
}

/** 收尾时看一眼：该谁接手就叫谁。永远不抛错，不影响已经结束的那次派遣 */
export function passBaton(store: ChorusStore, home: string, taskId: string, start: Start = startDetached): string[] {
  try {
    const b = baton(store, home, taskId, start);
    if (!b.cfg.dispatch.autoRelay) return [];
    const notes = b.plan ? startReady(b, b.plan) : [];
    for (const id of b.plan?.steps.map((s) => s.taskId) ?? [taskId]) {
      for (const s of store.sessionsOf(id)) {
        const r = wake(b, s);
        if (r?.outcome === 'woken') notes.push(`接力：${r.note}`);
      }
    }
    return notes;
  } catch (err) {
    try {
      tellMain(store, taskId, 'error', `自动接力出错，后面的要你来启动：${text(err).slice(0, 300)}`);
    } catch {
      /* 连通知都写不进：下面这句会进 runner 日志 */
    }
    return [`接力出错：${text(err)}`];
  }
}

/** 主窗口点名留言之后，立刻叫醒收件人，并告诉主窗口结果。capped：留言的不是这件事的协调者，照样占上限 */
export function ringWorker(store: ChorusStore, home: string, w: WorkerId, start: Start = startDetached, capped = false): WakeResult {
  const b = baton(store, home, w.taskId, start);
  if (!capped) b.limit = null;
  if (!b.cfg.dispatch.autoRelay) return { outcome: 'stopped', note: '自动接力关着，下次派遣时送到' };
  return wake(b, w, true) ?? { outcome: 'stopped', note: '任务已经关了，不会送到' };
}

/** 留言过去，对方会不会自己醒来处理。不会的话，得让主窗口知道 */
export function picksUpMail(store: ChorusStore, cfg: ChorusConfig, w: WorkerId): boolean {
  return cfg.dispatch.autoRelay && (store.getProviderSession(w.taskId, w.vendor, w.profile) !== null || isBusy(store, w.taskId));
}
