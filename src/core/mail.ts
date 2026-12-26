import { isChat, type ChorusStore } from './store.js';
import { ChorusError, NON_TERMINAL_DISPATCH, VENDORS, type BoardEntry, type Dispatch, type Vendor } from './types.js';
import type { Workflow } from './workflow.js';

// 留言：写给某个 worker 的布告板条目，落在收件人自己任务的布告板上，随交接包送到。
// 收件人名在协作计划里是步骤编号；不在计划里的任务，用 codex / claude / agy。
// question 是要对方回答，其他类型是给对方的回复或补充。

export interface WorkerId {
  taskId: string;
  vendor: Vendor;
  profile: string;
}

export interface Worker extends WorkerId {
  name: string;
}

export function planOf(store: ChorusStore, taskId: string): Workflow | null {
  const row = store.db
    .prepare("SELECT m.value FROM meta m, json_each(m.value, '$.steps') s WHERE m.key GLOB 'workflow:*' AND json_extract(s.value, '$.taskId') = ? LIMIT 1")
    .get(taskId);
  return row ? (JSON.parse(String(row.value)) as Workflow) : null;
}

function dispatchesOf(store: ChorusStore, w: WorkerId): Dispatch[] {
  return store.listDispatches(w.taskId).filter((d) => d.vendor === w.vendor && d.profile === w.profile);
}

/** 这个 worker 在这件任务上最近一次干活的派遣，不算答话 */
export function lastWork(store: ChorusStore, w: WorkerId): Dispatch | null {
  return dispatchesOf(store, w).filter((d) => !isChat(d)).pop() ?? null;
}

/** 这件任务上有派遣正在跑，谁都插不进去 */
export function isBusy(store: ChorusStore, taskId: string): boolean {
  const { activeDispatchId } = store.getTask(taskId);
  return activeDispatchId !== null && NON_TERMINAL_DISPATCH.includes(store.getDispatch(activeDispatchId).status);
}

// 步骤可能换过人（codex 失败后改派 claude）：编号永远指现在负责的那个
function stepWorker(store: ChorusStore, step: Workflow['steps'][number]): Worker {
  const d = store.workDispatch(step.taskId);
  return { name: step.id, taskId: step.taskId, vendor: d?.vendor ?? step.vendor, profile: d?.profile ?? 'default' };
}

/** 哪些收件人名指的是它 */
export function namesOf(store: ChorusStore, taskId: string, vendor: Vendor): string[] {
  const step = planOf(store, taskId)?.steps.find((s) => s.taskId === taskId);
  return step && stepWorker(store, step).vendor === vendor ? [step.id, vendor] : [vendor];
}

export function resolveWorker(store: ChorusStore, fromTaskId: string, to: string): Worker {
  const name = to.trim();
  const plan = planOf(store, fromTaskId);
  const step = plan?.steps.find((s) => s.id === name);
  if (step) return stepWorker(store, step);
  const vendor = VENDORS.find((v) => v === name);
  if (vendor) {
    const last = store.listDispatches(fromTaskId).filter((d) => d.vendor === vendor).pop();
    return { name, taskId: fromTaskId, vendor, profile: last?.profile ?? 'default' };
  }
  const valid = [...(plan?.steps.map((s) => s.id) ?? []), ...VENDORS];
  throw new ChorusError('invalid_input', `没有收件人 ${name}，可以写 ${valid.join(' / ')}`);
}

/** 这条是哪个 worker 写的；主窗口或人写的返回 null */
export function senderOf(store: ChorusStore, e: BoardEntry): Worker | null {
  if (e.dispatchId === null) return null;
  const d = store.getDispatch(e.dispatchId);
  const step = planOf(store, d.taskId)?.steps.find((s) => s.taskId === d.taskId);
  return { name: step?.id ?? d.vendor, taskId: d.taskId, vendor: d.vendor, profile: d.profile };
}

export function isMailTo(e: BoardEntry, names: string[]): boolean {
  return e.to !== null && names.includes(e.to) && e.status === 'open';
}

/** 写给它、还没送到的：看会话游标，只有确认交付过的才算送到 */
export function pendingMail(store: ChorusStore, w: WorkerId): BoardEntry[] {
  const cursor = store.getProviderSession(w.taskId, w.vendor, w.profile)?.lastSyncedBoardSeq ?? 0;
  const names = namesOf(store, w.taskId, w.vendor);
  return store.entriesSince(w.taskId, cursor).filter((e) => isMailTo(e, names));
}

/** 别人问它、它还没答的 */
export function openAsks(store: ChorusStore, w: WorkerId, uptoSeq = Infinity): BoardEntry[] {
  const names = namesOf(store, w.taskId, w.vendor);
  return store.entriesSince(w.taskId, 0).filter((e) => e.seq <= uptoSeq && e.kind === 'question' && isMailTo(e, names));
}

/** 这几次派遣问同事、对方还没答的 */
export function unanswered(store: ChorusStore, dispatchIds: number[]): BoardEntry[] {
  return store.addressedBy(dispatchIds).filter((e) => e.kind === 'question' && e.status === 'open');
}

/** 它问出去还没有着落的：问同事的，和问主窗口的 */
export function waitingOn(store: ChorusStore, w: WorkerId): { colleagues: BoardEntry[]; main: BoardEntry[] } {
  const mine = dispatchesOf(store, w).map((d) => d.dispatchId);
  return {
    colleagues: unanswered(store, mine),
    main: store.taskBrief(w.taskId).openQuestions.filter((e) => e.dispatchId !== null && mine.includes(e.dispatchId)),
  };
}
