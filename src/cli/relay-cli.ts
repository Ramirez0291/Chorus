import { existsSync } from 'node:fs';
import { waitForBell } from '../bell.js';
import { loadConfig } from '../core/config.js';
import { resolveDbPath } from '../core/db.js';
import { insideWorker } from '../core/proc.js';
import { ChorusStore } from '../core/store.js';
import { ChorusError } from '../core/types.js';
import { closeWorkflow, listWorkflows, planBudget, runSteps, STEP_STATE, workflowStatus } from '../core/workflow.js';
import { setClaudeHook, WAIT_HOURS, type HookResult } from '../hook.js';

// 接力相关的命令：等动静、装门铃、在终端里看和推进协作计划

const WAIT_DEFAULT_MS = 10 * 60_000;

// 客户端把事件写进钩子的标准输入。读不到、读不懂就当没有，还能靠进程号认窗口
async function hookEvent(): Promise<{ session_id?: unknown }> {
  const read = async () => {
    let text = '';
    for await (const chunk of process.stdin.setEncoding('utf8')) text += chunk;
    return JSON.parse(text) as { session_id?: unknown };
  };
  const giveUp = new Promise<never>((_, reject) => setTimeout(() => reject(Error('timeout')), 3000).unref());
  try {
    return (await Promise.race([read(), giveUp])) ?? {};
  } catch {
    return {};
  } finally {
    // 标准输入一直开着的话，进程会退不出去
    process.stdin.destroy();
  }
}

// 官方文档没写这两个变量，2026-12-26 在 2.1.358 上实测：claude -p 是 0 和 sdk-cli，交互窗口是 1 和 cli。
// 哪天没了，就当窗口前有人
const attended = (): boolean => process.env.CLAUDE_CODE_SESSION_ATTENDED !== '0' && process.env.CLAUDE_CODE_ENTRYPOINT !== 'sdk-cli';

/** Claude Code 的 Stop 钩子：退出码 2 加标准错误里的话，会把空闲的窗口叫醒；其他情况安静退出 */
export async function waitAsHook(home: string): Promise<number> {
  if (insideWorker() || !existsSync(resolveDbPath({ home }))) return 0;
  const { session_id } = await hookEvent();
  const hostPid = Number(process.env.CLAUDE_PID) || process.ppid;
  const store = ChorusStore.open({ home });
  try {
    const seat = store.findWindow({ sessionId: typeof session_id === 'string' ? session_id : null, hostPid });
    if (!seat) return 0;
    const taskIds = () => store.tasksOf(seat.windowId);
    if (!taskIds().length) return 0;
    const heard = await waitForBell(store, home, { taskIds, windowId: seat.windowId, hostPid, attended: attended(), deadline: Date.now() + WAIT_HOURS * 3_600_000 });
    if (heard.why !== 'ring') return 0;
    process.stderr.write(heard.text + '\n');
    return 2;
  } finally {
    store.close();
  }
}

/** 在 shell 里等：没有唤醒钩子的客户端（codex、agy）用它代替反复查询 */
export async function waitInShell(store: ChorusStore, home: string, ids: string[], timeoutMs = WAIT_DEFAULT_MS): Promise<{ code: number; text: string; why: string }> {
  if (!ids.length) throw new ChorusError('invalid_input', '要写等哪个协作计划或任务');
  const plans = new Set(listWorkflows(store).map((w) => w.workflow_id));
  const taskIds = [...new Set(ids.flatMap((id) => (plans.has(id) ? workflowStatus(store, id).steps.map((s) => s.taskId) : [store.getTask(id).taskId])))];
  const heard = await waitForBell(store, home, { taskIds: () => taskIds, deadline: Date.now() + timeoutMs, settleMs: 1000, graceMs: 3000 });
  if (heard.why === 'ring') return { code: 0, why: heard.why, text: heard.text };
  return { code: 1, why: heard.why, text: heard.why === 'timeout' ? '到时间了，还没有动静。先看一眼进展，再决定要不要接着等' : '没有在跑的派遣，也没有未读通知，不用等' };
}

const HOOK_ACTION: Record<HookResult['action'], string> = {
  installed: '门铃装好了',
  updated: '门铃更新了',
  unchanged: '门铃已经是最新的',
  removed: '门铃拆掉了',
  absent: '本来就没装门铃',
};

export function hookCommand(home: string, client: string | undefined, opts: { remove?: boolean; dryRun?: boolean }): { result: HookResult; text: string } {
  if (client !== 'claude') {
    throw new ChorusError('invalid_input', '只有 Claude Code 有能叫醒空闲窗口的钩子：chorus hook claude。codex 和 agy 的窗口用 chorus wait <计划或任务>');
  }
  const result = setClaudeHook({ home, remove: opts.remove, dryRun: opts.dryRun });
  const lines = [`${opts.dryRun ? '（预演，没有写入）' : ''}${HOOK_ACTION[result.action]}：${result.file}`];
  if (result.backup) lines.push(`原来的设置备份在 ${result.backup}`);
  if (result.disabled && !opts.remove) lines.push('注意：这份设置里 disableAllHooks 是 true，门铃不会响。');
  if (!opts.dryRun && (result.action === 'installed' || result.action === 'updated')) {
    lines.push('已经开着的 Claude Code 窗口，重开之后生效。');
    // 2026-12-26 用 Claude Code 2.1.358 实测：逐个确认的模式下，叫醒了也停在取通知的弹窗上。放行权限是用户的事，只提醒，不替他改
    lines.push('要是你让 Claude Code 每个工具都先问你，在 /permissions 里放行这两个：mcp__chorus__chorus_notifications、mcp__chorus__chorus_workflow_status。不然你不在的时候，它醒了也会停在弹窗上。');
  }
  return { result, text: lines.join('\n') };
}

export function workflowCommand(store: ChorusStore, home: string, sub: string | undefined, rest: string[], allowWrite = false): { data: unknown; text: string } {
  if (!sub || sub === 'list') {
    const list = listWorkflows(store);
    return { data: list, text: list.map((w) => `${w.workflow_id.padEnd(24)} ${w.createdAt.slice(0, 16).replace('T', ' ')}  ${w.title}`).join('\n') || '（没有协作计划）' };
  }
  const [id, ...steps] = rest;
  if (!id) throw new ChorusError('invalid_input', '缺少协作计划的编号');
  if (sub === 'run') {
    if (!steps.length) throw new ChorusError('invalid_input', '要写启动哪几步');
    const started = runSteps(store, home, id, steps, allowWrite);
    return { data: started, text: started.map((s) => (s.error ? `${s.id} 没启动：${s.error}` : `${s.id} → d${s.dispatchId}${s.reused ? `（早就启动过，${s.state}）` : ' 已在后台运行'}`)).join('\n') };
  }
  if (sub === 'close') {
    closeWorkflow(store, id);
    return { data: workflowStatus(store, id), text: `${id} 已收尾：做完的步骤留着，没做完的取消` };
  }
  if (sub !== 'status') throw new ChorusError('invalid_input', `未知子命令 workflow ${sub}`);
  const plan = workflowStatus(store, id);
  const { used, max } = planBudget(store, loadConfig(home), plan);
  const lines = [`${plan.title}（${id}，协调者 ${plan.coordinator}，已派 ${used} 次，自动接力上限 ${max}）`];
  for (const s of plan.steps) {
    lines.push(`${s.id.padEnd(12)} ${STEP_STATE[s.state]}  ${s.vendor}/${s.mode}${s.dispatchId ? ` d${s.dispatchId}` : ''}  ${(s.summary ?? s.error ?? s.role).replace(/\s+/g, ' ').slice(0, 80)}`);
    for (const q of s.questions) lines.push(`${''.padEnd(12)} 追问：${q.replace(/\s+/g, ' ').slice(0, 120)}`);
  }
  return { data: plan, text: lines.join('\n') };
}
