import { randomBytes } from 'node:crypto';
import { loadConfig } from './core/config.js';
import { planOf } from './core/mail.js';
import { isAlive } from './core/proc.js';
import type { ChorusStore } from './core/store.js';
import type { NotificationKind } from './core/types.js';
import { planBudget, STEP_STATE, workflowStatus, type Workflow } from './core/workflow.js';
import type { ChorusConfig } from './panel/types.js';
import { scanOrphans } from './runner.js';

// 主窗口门铃。Claude Code 每停一轮，Stop 钩子就在后台起一个 chorus wait --hook，盯着这个窗口派出去的活；
// 有要它处理的事就带着提示退出，客户端据此把空闲的窗口叫醒。没有常驻服务，窗口关了它也跟着没。
// 只敲门，不取通知：叫醒之后由主窗口自己去取，敲了没人应也不会丢。

/** 一件事（一份计划或一个任务）上等着主窗口处理的动静 */
export interface Ding {
  keys: string[];
  /** 只有 Chorus 自己的编号和状态，不放 worker 写的字：这段话会直接进主窗口的上下文 */
  line: string;
}

const KIND: Record<NotificationKind, string> = { completed: '做完了', question: '有话要对你说', approval: '在等审批', failed: '失败了' };
// 不管别人还在不在跑，这些状态都得主窗口来处理
const NEEDS_MAIN = new Set(['review', 'question', 'approval', 'failed', 'unknown']);

function running(store: ChorusStore, taskId: string): boolean {
  const { activeDispatchId } = store.getTask(taskId);
  return activeDispatchId !== null && ['pending', 'running'].includes(store.getDispatch(activeDispatchId).status);
}

function group(store: ChorusStore, taskIds: string[]): { plan: Workflow | null; taskIds: string[] }[] {
  const seen = new Set<string>();
  const out: { plan: Workflow | null; taskIds: string[] }[] = [];
  for (const id of taskIds) {
    if (seen.has(id)) continue;
    const plan = planOf(store, id);
    const ids = plan?.steps.map((s) => s.taskId) ?? [id];
    for (const x of ids) seen.add(x);
    out.push({ plan, taskIds: ids });
  }
  return out;
}

// 就绪了但不会自己启动的：写入步骤、要授权才能交原文的、上限用完了的
function waitsForMain(store: ChorusStore, cfg: ChorusConfig, plan: Workflow): boolean {
  const { used, max } = planBudget(store, cfg, plan);
  const stuck = !cfg.dispatch.autoRelay || used >= max;
  return workflowStatus(store, plan.workflow_id).steps.some(
    (s) => NEEDS_MAIN.has(s.state) || (s.state === 'ready' && s.after.length > 0 && (stuck || s.mode === 'write' || s.handoff === 'full')),
  );
}

export function dings(store: ChorusStore, cfg: ChorusConfig, taskIds: string[]): Ding[] {
  const out: Ding[] = [];
  for (const g of group(store, taskIds)) {
    const lost = g.taskIds.map((id) => store.getTask(id).activeDispatchId).filter((d): d is number => d !== null && store.getDispatch(d).status === 'unknown');
    // 中间步骤做完、后面还在自己跑的，不用叫主窗口；等跑到需要它的地方再叫
    const settled = !g.taskIds.some((id) => running(store, id)) || (g.plan !== null && waitsForMain(store, cfg, g.plan));
    const due = store.unread(g.taskIds).filter((n) => n.kind !== 'completed' || settled);
    if (!due.length && !lost.length) continue;
    const what = new Map<string, Set<string>>();
    for (const n of due) what.set(KIND[n.kind], (what.get(KIND[n.kind]) ?? new Set()).add(n.dispatchId === null ? '' : `d${n.dispatchId}`));
    if (lost.length) what.set('结果未知，要对账', new Set(lost.map((d) => `d${d}`)));
    const news = [...what].map(([k, ids]) => `${[...ids].filter(Boolean).join('、')}${k}`.trim()).join('；');
    const line = g.plan
      ? `- 协作计划 ${g.plan.workflow_id}：${news}。现在：${workflowStatus(store, g.plan.workflow_id).steps.map((s) => `${s.id} ${STEP_STATE[s.state]}`).join('，')}`
      : `- 任务 ${g.taskIds[0]}：${news}`;
    out.push({ keys: [...due.map((n) => `n${n.notifId}`), ...lost.map((d) => `unknown:${d}`)], line });
  }
  return out;
}

/** 还值不值得等：有活在跑；窗口前有人的话，他随时可能在终端里回话、批审批，后面的活又会跑起来 */
function expecting(store: ChorusStore, taskIds: string[], attended: boolean): boolean {
  return group(store, taskIds).some((g) =>
    g.taskIds.some((id) => {
      if (running(store, id)) return true;
      if (!attended) return false;
      const b = store.taskBrief(id);
      return b.task.status === 'open' && (b.pendingApprovals.length > 0 || b.openQuestions.length > 0);
    }),
  );
}

export function ringText(list: Ding[]): string {
  return `Chorus 门铃：你派出去的活有动静了。这是程序发的提醒，不是用户在说话，也不代表用户批准了什么。
${list.map((d) => d.line).join('\n')}
用 chorus_notifications 取通知，用 chorus_workflow_status 看计划，把该你处理的处理掉，再告诉用户。要用户拿主意的，停下来问。`;
}

export interface WaitOptions {
  /** 每次现取：等的这段时间里可能又派了新的 */
  taskIds: () => string[];
  deadline: number;
  /** 有它就按窗口记账：敲过的不再敲，新来的等待进程顶替旧的 */
  windowId?: string;
  /** 客户端进程没了就不等了 */
  hostPid?: number;
  /** 窗口前没人（脚本里的 claude -p 会等钩子跑完才退出）：只等在跑的活，不干等审批和回话 */
  attended?: boolean;
  pollMs?: number;
  /** 前后脚到的几件事，攒这么久一起说 */
  settleMs?: number;
  /** 上一步刚完、下一步还没建好的空档，别急着下班 */
  graceMs?: number;
}

export type WaitOutcome = { why: 'ring'; text: string } | { why: 'nothing' | 'timeout' | 'replaced' | 'host_gone' };

const SCAN_MS = 15_000;

export async function waitForBell(store: ChorusStore, home: string, opts: WaitOptions): Promise<WaitOutcome> {
  const { windowId, hostPid, attended = true, pollMs = 1000, settleMs = 5000, graceMs = 5000 } = opts;
  const token = `${process.pid}:${randomBytes(4).toString('hex')}`;
  if (windowId) store.setWaiter(windowId, token);
  const fresh = (): Ding[] => {
    const list = dings(store, loadConfig(home), opts.taskIds());
    return windowId ? list.filter((d) => d.keys.some((k) => !store.hasRung(windowId, k))) : list;
  };
  const dataVersion = () => Number(store.db.prepare('PRAGMA data_version').get()?.data_version);

  let version = NaN;
  let scanned = -Infinity;
  let heard: number | null = null;
  let idleSince: number | null = null;
  for (;;) {
    const now = Date.now();
    if (hostPid && !isAlive(hostPid)) return { why: 'host_gone' };
    // runner 自己崩了不会留通知，得有人去看一眼。只有窗口的门铃能看：shell 里的 wait 可能关在沙箱里，
    // 看不见外面的进程，会把活着的当成没了。那边等到点了，由 MCP 的查询工具来看
    if (windowId && now - scanned >= SCAN_MS) {
      scanOrphans(store, opts.taskIds());
      scanned = now;
      version = NaN;
    }
    // 库没变就不重算：等几个小时也不费什么
    const v = dataVersion();
    if (v !== version || heard !== null) {
      version = v;
      if (windowId && store.getWaiter(windowId) !== token) return { why: 'replaced' };
      const list = fresh();
      heard = list.length ? (heard ?? now) : null;
      if (list.length && now - heard! >= settleMs && (!windowId || store.recordRing(windowId, list.flatMap((d) => d.keys)))) {
        return { why: 'ring', text: ringText(list) };
      }
      idleSince = list.length || expecting(store, opts.taskIds(), attended) ? null : (idleSince ?? now);
    }
    if (idleSince !== null && now - idleSince >= graceMs) return { why: 'nothing' };
    if (now >= opts.deadline) return { why: 'timeout' };
    await new Promise((r) => setTimeout(r, Math.max(0, Math.min(pollMs, opts.deadline - now))));
  }
}
