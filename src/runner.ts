import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { loadConfig } from './core/config.js';
import { buildHandoff } from './core/context.js';
import { openAsks, pendingMail, resolveWorker, senderOf, waitingOn, type Worker } from './core/mail.js';
import { defaultHome } from './core/db.js';
import { runGates, type GateResult } from './core/gates.js';
import { isAlive } from './core/proc.js';
import { parseReport } from './core/report.js';
import { isChat, type ChorusStore } from './core/store.js';
import { topicOf } from './core/topic.js';
import { peersOf } from './core/workflow.js';
import {
  BOARD_BODY_MAX,
  ChorusError,
  type Adapter,
  type AdapterRunResult,
  type BoardEntry,
  type BoardKind,
  type Dispatch,
  type DispatchMode,
  type HandoffPacket,
  type HandoffPersona,
  type HandoffSoftMemory,
  type ParsedReport,
  type Vendor,
} from './core/types.js';
import * as realWorktree from './core/worktree.js';
import { loadPersonaBody, personaNameOf } from './memory/config.js';
import { resolveMemoryHome } from './memory/paths.js';
import type { Topic } from './memory/relevance.js';
import { MemoryStore } from './memory/store.js';
import { picksUpMail } from './relay.js';

export interface WorktreeApi {
  isGitRepo(dir: string): Promise<boolean>;
  createWorktree(input: { repoPath: string; baseRef: string; branch: string; path: string }): Promise<{ path: string; branch: string; baseCommit: string }>;
  worktreeDiff(worktreePath: string, baseCommit: string): Promise<{ stat: string; patch: string; filesChanged: number }>;
  commitAll(worktreePath: string, message: string): Promise<string | null>;
}

export interface RunnerDeps {
  adapterFor: (vendor: Vendor) => Adapter;
  worktree?: WorktreeApi;
  home?: string;
  // 每隔多久查一次“是否已被人放弃”，测试可调小
  abandonPollMs?: number;
  log?: (line: string) => void;
}

export interface ExecuteOptions {
  handoffContext?: string;
  // 只在用新会话开跑时附上：续会话的话，这些它已经看过了
  freshContext?: string;
  instruction?: string;
  timeoutMs?: number;
  maxTokens?: number;
  // 只用来留档；真正生效的模型参数在 deps.adapterFor 里
  model?: string;
  effort?: string;
  // worker 提出的审批多久过期（来自设置，默认 60）
  approvalTtlMinutes?: number;
  // 不带软记忆和人格：任务本身就是拿记忆来问的，再带就重复了，还会被记成“用过”
  bare?: boolean;
}

export interface RunDispatchInput extends ExecuteOptions {
  taskId: string;
  vendor: Vendor;
  profile?: string;
  mode: DispatchMode;
  idemKey?: string;
  replace?: boolean;
}

export interface RunDispatchResult {
  dispatch: Dispatch;
  reused: boolean;
  handoffMode: HandoffPacket['mode'] | null;
  resumed: boolean;
  report: ParsedReport | null;
  gateResults: GateResult[];
  branch: string | null;
  diffStat: string | null;
  notes: string[];
}

const DEFAULT_TIMEOUT_MS = 20 * 60_000;
const MAX_ITEMS_PER_KIND = 10;
const MAX_MESSAGES = 5;

export function branchName(taskId: string, dispatchId: number): string {
  return `chorus/${taskId}/d${dispatchId}`;
}

function clip(text: string): string {
  const t = text.trim();
  return t.length > BOARD_BODY_MAX ? t.slice(0, BOARD_BODY_MAX - 1) + '…' : t;
}

function isStale(err: unknown): boolean {
  return err instanceof ChorusError && err.code === 'stale_dispatch';
}

export async function runDispatch(store: ChorusStore, input: RunDispatchInput, deps: RunnerDeps): Promise<RunDispatchResult> {
  const { dispatch, reused } = store.createDispatch({
    taskId: input.taskId,
    vendor: input.vendor,
    profile: input.profile,
    mode: input.mode,
    idemKey: input.idemKey,
    replace: input.replace,
  });
  if (reused) {
    // 幂等：同一个请求重发，不再跑第二遍
    return { dispatch, reused: true, handoffMode: null, resumed: false, report: null, gateResults: [], branch: null, diffStat: null, notes: ['idem_key 已存在，返回原派遣'] };
  }
  return executeDispatch(store, dispatch.dispatchId, input, deps);
}

// 执行一条已建好的 pending 派遣（CLI 的 --detach 会在后台进程里调用它）
export async function executeDispatch(store: ChorusStore, dispatchId: number, opts: ExecuteOptions, deps: RunnerDeps): Promise<RunDispatchResult> {
  const notes: string[] = [];
  let dispatch = store.getDispatch(dispatchId);
  const taskId = dispatch.taskId;
  const result: RunDispatchResult = {
    dispatch,
    reused: false,
    handoffMode: null,
    resumed: false,
    report: null,
    gateResults: [],
    branch: null,
    diffStat: null,
    notes,
  };
  // ---- 0. 先领取（pending → running，记 runner 自己的 pid 供孤儿扫描）。
  // 必须在建 worktree 之前：否则重复启动的第二个 runner 会撞上已存在的 worktree 路径，再把正在跑的派遣报成失败。----
  try {
    dispatch = store.claimDispatch(taskId, dispatchId, { pid: process.pid });
  } catch (err) {
    if (isStale(err) || (err instanceof ChorusError && err.code === 'invalid_state')) {
      notes.push(isStale(err) ? '开跑前已被放弃' : '这条派遣已被另一个 runner 领取，本进程不重复运行');
      result.dispatch = store.getDispatch(dispatchId);
      return result;
    }
    throw err;
  }

  try {
    return await runClaimed(store, dispatch, opts, deps, result);
  } catch (err) {
    const current = store.getDispatch(dispatchId);
    if (current.status === 'running') {
      const reason = err instanceof Error ? err.message : String(err);
      result.dispatch = store.markUnknown(taskId, dispatchId, '执行异常，请核对结果：' + reason.slice(0, 800));
      return result;
    }
    if (current.status !== 'abandoned') throw err;
    result.dispatch = current;
    return result;
  }
}

async function runClaimed(store: ChorusStore, dispatch: Dispatch, opts: ExecuteOptions, deps: RunnerDeps, result: RunDispatchResult): Promise<RunDispatchResult> {
  const { taskId, dispatchId } = dispatch;
  const task = store.getTask(taskId);
  const { notes } = result;
  const wt = deps.worktree ?? realWorktree;
  const home = deps.home ?? defaultHome();
  const log = deps.log ?? (() => {});
  const fail = (error: string): RunDispatchResult => {
    try {
      result.dispatch = store.reportDispatch(taskId, dispatchId, { outcome: 'failed', error });
    } catch (err) {
      if (!isStale(err)) throw err;
      notes.push('上报失败结果时已被围栏拒绝（派遣已被放弃或替换）');
      result.dispatch = store.getDispatch(dispatchId);
    }
    return result;
  };
  // ---- 1. 工作目录：写任务一律独立 worktree，读任务直接在仓库里只读运行 ----
  let cwd = task.repoPath ? path.resolve(task.repoPath) : process.cwd();
  let baseCommit: string | null = null;
  if (dispatch.mode === 'read') {
    // 只读审查看的是最新一次成功改动的 worktree，而不是还没合并的主分支
    const lastWrite = store
      .listDispatches(taskId)
      .filter((d) => d.mode === 'write' && d.status === 'succeeded' && d.worktreePath && existsSync(d.worktreePath))
      .pop();
    if (lastWrite?.worktreePath) {
      cwd = lastWrite.worktreePath;
      notes.push(`只读审查在 d${lastWrite.dispatchId} 的 worktree 里进行：${cwd}`);
    }
  }
  if (dispatch.mode === 'write') {
    if (!task.repoPath || !(await wt.isGitRepo(task.repoPath))) return fail('写任务需要任务绑定一个 git 仓库（repoPath）');
    // 接着上一次成功的写派遣的分支继续，没有就从 baseRef 开始
    const prev = store
      .listDispatches(taskId)
      .filter((d) => d.mode === 'write' && d.status === 'succeeded' && d.dispatchId < dispatchId)
      .pop();
    const baseRef = prev ? branchName(taskId, prev.dispatchId) : task.baseRef ?? 'HEAD';
    const branch = branchName(taskId, dispatchId);
    const wtPath = path.join(home, 'worktrees', taskId, `d${dispatchId}`);
    try {
      const created = await wt.createWorktree({ repoPath: task.repoPath, baseRef, branch, path: wtPath });
      cwd = created.path;
      baseCommit = created.baseCommit;
      result.branch = created.branch;
      notes.push(`worktree ${created.path}（分支 ${created.branch}，基于 ${baseRef}）`);
    } catch (err) {
      return fail(`创建 worktree 失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // ---- 2. 记下 worktree 路径 ----
  if (dispatch.mode === 'write') {
    try {
      dispatch = store.markRunning(taskId, dispatchId, { worktreePath: cwd });
    } catch (err) {
      if (!isStale(err)) throw err;
      notes.push('建好 worktree 时派遣已被放弃');
      result.dispatch = store.getDispatch(dispatchId);
      return result;
    }
  }

  const adapter = deps.adapterFor(dispatch.vendor);
  const runOnce = async (handoff: HandoffPacket): Promise<AdapterRunResult> => {
    const basePrompt = opts.instruction?.trim()
      ? handoff.text.replace('## 硬约束', () => `## 本次派遣要做的事\n${opts.instruction!.trim()}\n\n## 硬约束`)
      : handoff.text;
    const context = opts.handoffContext ?? (handoff.mode === 'fresh' ? opts.freshContext : undefined);
    const prompt = context ? basePrompt.replace('# Chorus 交接包', () => '# Chorus 交接包\n\n' + context) : basePrompt;
    const ac = new AbortController();
    // 别人在外面 abandon 了这次派遣：杀掉 worker，核实进程退出（worker-stop）
    const poll = setInterval(() => {
      try {
        if (store.getDispatch(dispatchId).status === 'abandoned') ac.abort();
      } catch {
        /* 库被锁时下一轮再看 */
      }
    }, deps.abandonPollMs ?? 2000);
    try {
      return await adapter.run({
        prompt,
        cwd,
        mode: dispatch.mode,
        resumeSessionId: handoff.mode === 'resume' ? handoff.nativeSessionId : null,
        timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        signal: ac.signal,
        onSpawn: (pid) => {
          store.audit('worker_spawned', { taskId, dispatchId, detail: { pid, vendor: dispatch.vendor } });
          log(`worker pid ${pid}`);
        },
      });
    } finally {
      clearInterval(poll);
    }
  };

  // ---- 3. 交接包（按设置附带相关工作区软记忆与目标 Agent 人格）+ 运行；续会话失败就丢游标，用新会话重来 ----
  const loadHandoffMemoryContext = (topic: Topic): { softMemories: HandoffSoftMemory[]; persona: HandoffPersona | null } => {
    const memoryDir = resolveMemoryHome({ chorusHome: home });
    if (!existsSync(memoryDir)) return { softMemories: [], persona: null };
    const cfg = loadConfig(home);
    const memStore = new MemoryStore({ memoryDir, autoSyncCli: false });
    try {
      memStore.upgradeWorkerInstructions(dispatch.vendor);
    } catch (err) {
      memStore.close();
      throw err;
    }
    try {
      if (opts.bare) return { softMemories: [], persona: null };
      let softMemories: HandoffSoftMemory[] = [];
      if (cfg.memory.injectIntoHandoff && cfg.memory.handoffMaxMemories > 0) {
        // 续会话的交接包不带软记忆，也就不算读过
        const resuming = store.getProviderSession(taskId, dispatch.vendor, dispatch.profile)?.nativeSessionId;
        const hits = memStore.findRelevantWorkMemories(topic, cfg.memory.handoffMaxMemories, { recordRead: !resuming });
        softMemories = hits.map((h) => ({
          id: h.id,
          summary: h.summary,
          content: h.content,
          type: h.type,
          project: h.project,
          trustScore: h.trust_score,
          effectiveFrom: h.effective_from,
        }));
      }
      let persona: HandoffPersona | null = null;
      if (cfg.memory.injectPersonaIntoHandoff) {
        const mcfg = memStore.readConfig();
        const agentCfg = mcfg.agents[dispatch.vendor];
        if (agentCfg?.enabled !== false) {
          const pSlug = personaNameOf(agentCfg);
          const pBody = loadPersonaBody(memStore.paths.personasDir, pSlug);
          if (pBody) {
            const pRec = memStore.getPersona(pSlug);
            persona = { name: pRec?.name ?? pSlug, body: pBody };
          }
        }
      }
      return { softMemories, persona };
    } catch {
      return { softMemories: [], persona: null };
    } finally {
      memStore.close();
    }
  };

  let memCtx: ReturnType<typeof loadHandoffMemoryContext>;
  try {
    memCtx = loadHandoffMemoryContext(await topicOf(task));
  } catch (err) {
    return fail(`无法准备记忆与 Agent 指令：${err instanceof Error ? err.message : String(err)}`);
  }
  const pack = (): HandoffPacket =>
    buildHandoff(store, {
      taskId,
      dispatchId,
      vendor: dispatch.vendor,
      profile: dispatch.profile,
      maxTokens: opts.maxTokens,
      workdir: cwd,
      softMemories: memCtx.softMemories,
      persona: memCtx.persona,
      peers: peersOf(store, taskId, dispatch.vendor),
    });
  let handoff = pack();
  result.handoffMode = handoff.mode;
  log(`handoff ${handoff.mode}，约 ${handoff.estimatedTokens} tokens，含 ${handoff.includedEntryIds.length} 条，省略 ${handoff.droppedEntryIds.length} 条${handoff.mode === 'fresh' && memCtx.softMemories.length ? `，附带 ${memCtx.softMemories.length} 条软记忆` : ''}`);
  let run = await runOnce(handoff);
  if (handoff.mode === 'resume' && !run.resumed && run.outcome === 'failed') {
    store.audit('resume_failed', { taskId, dispatchId, detail: { nativeSessionId: handoff.nativeSessionId, stderr: run.stderrTail.slice(-500) } });
    let dropped = false;
    try {
      // 带围栏：已被替换的旧 runner 不能删掉新派遣正在用的会话
      store.dropProviderSession(taskId, dispatch.vendor, dispatch.profile, { dispatchId });
      dropped = true;
    } catch (err) {
      if (!isStale(err)) throw err;
    }
    if (dropped) {
      notes.push(`原生会话 ${handoff.nativeSessionId} 续不上，已丢弃游标并用新会话重来`);
      handoff = pack();
      result.handoffMode = handoff.mode;
      run = await runOnce(handoff);
    }
  }
  result.resumed = run.resumed;

  // 最后一条消息和 stderr 留档在本地（不上布告板）
  const logDir = path.join(home, 'logs');
  mkdirSync(logDir, { recursive: true });
  writeFileSync(path.join(logDir, `d${dispatchId}.final.md`), `${run.finalText}\n\n<!-- outcome=${run.outcome} exit=${run.exitCode} session=${run.nativeSessionId} -->\n\n${run.stderrTail}`, 'utf8');
  // 给面板的历史调用留一份运行记录（审计不受围栏限制，被放弃的派遣也照记）
  store.audit('run_finished', {
    taskId,
    dispatchId,
    detail: {
      vendor: dispatch.vendor,
      mode: dispatch.mode,
      outcome: run.outcome,
      exitCode: run.exitCode,
      handoff: {
        mode: handoff.mode,
        estimatedTokens: handoff.estimatedTokens,
        includedEntries: handoff.includedEntryIds.length,
        droppedEntries: handoff.droppedEntryIds.length,
        softMemoryIds: handoff.mode === 'fresh' ? memCtx.softMemories.map((m) => m.id) : [],
      },
      resumed: run.resumed,
      usage: run.usage ?? null,
      model: opts.model ?? null,
      effort: opts.effort ?? null,
      timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      instruction: opts.instruction?.trim() ? opts.instruction.trim().slice(0, 2000) : null,
      cwd,
    },
  });

  if (store.getDispatch(dispatchId).status === 'abandoned') {
    // 照常去上报一次：围栏会拒绝并在审计里留下 stale_dispatch，这就是“诈尸被拦”的证据
    try {
      store.reportDispatch(taskId, dispatchId, { outcome: run.outcome === 'completed' ? 'succeeded' : 'failed', summary: run.finalText.slice(-300) });
    } catch (err) {
      if (!isStale(err)) throw err;
    }
    notes.push('运行期间被放弃或被新派遣替换，worker 已终止；迟到的回报被围栏拒绝（见审计 stale_dispatch）');
    result.dispatch = store.getDispatch(dispatchId);
    return result;
  }
  if (run.outcome !== 'completed') {
    const why = run.outcome === 'start_failed' ? '拉不起 worker' : run.outcome === 'timeout' ? '超时被终止' : run.outcome === 'interrupted' ? '被中断' : '运行失败';
    // 太长就留头尾：CLI 自己说的原因在最前面，堆栈的要害在最后
    const said = run.stderrTail.length <= 800 ? run.stderrTail : `${run.stderrTail.slice(0, 300)}\n…\n${run.stderrTail.slice(-500)}`;
    return fail(`${run.outcome}: ${why}（exit=${run.exitCode}）${said ? '\n' + said : ''}`);
  }

  // ---- 4. 解析回报，结论写上布告板（受围栏保护）----
  const report = parseReport(run.finalText);
  store.audit('workflow_report', { taskId, dispatchId, detail: {
    status: report.status, bytes: Buffer.byteLength(run.finalText), sha256: createHash('sha256').update(run.finalText).digest('hex'),
  } });
  result.report = report;
  const authorName = `${dispatch.vendor}#d${dispatchId}`;
  // 问同事去了：对方都会自己醒来回答的话，这一轮就没有主窗口的事
  let asking = false;
  try {
    const post = (kind: BoardKind, items: string[]) => {
      for (const body of items.slice(0, MAX_ITEMS_PER_KIND)) store.postEntry({ taskId, kind, body: clip(body), author: authorName, dispatchId });
    };
    post('milestone', report.milestones);
    post('question', report.questions);
    post('artifact_ref', report.artifacts);
    for (const a of report.needsApproval.slice(0, MAX_ITEMS_PER_KIND)) {
      store.requestApproval({ taskId, dispatchId, kind: 'human_permission', action: a.action, scope: a.scope, ttlMinutes: opts.approvalTtlMinutes });
    }
    if (report.status === 'missing') store.audit('report_missing', { taskId, dispatchId });
    if (report.status !== 'failed') {
      const cfg = loadConfig(home);
      const waits = report.status === 'question';
      const messages = report.messages.slice(0, MAX_MESSAGES).map((m) => ({ ...m, worker: colleague(store, dispatch, m.to) }));
      for (const m of messages) {
        // 写错了人也不能把话弄丢：退给主窗口。已经说 done 的不等回答，留言只当补充说明
        if (!m.worker) post('question', [`（想问 ${m.to}，但没有这个同事）${m.body}`]);
        else store.postEntry({ taskId, dispatchId, kind: waits ? 'question' : 'milestone', body: clip(m.body), author: authorName, to: m.worker });
      }
      asking = waits && messages.length > 0 && !report.questions.length && !report.needsApproval.length &&
        messages.every((m) => m.worker !== null && picksUpMail(store, cfg, m.worker));
    }
  } catch (err) {
    if (!isStale(err)) throw err;
    notes.push('写布告板时被围栏拒绝，结果丢弃');
    result.dispatch = store.getDispatch(dispatchId);
    return result;
  }

  // ---- 5. 写任务：看 diff，跑硬门禁，过了才在 worktree 自己的分支上提交 ----
  let outcome: 'succeeded' | 'failed' = report.status === 'failed' ? 'failed' : 'succeeded';
  let error: string | null = report.status === 'failed' ? report.summary || 'worker 报告失败' : null;
  if (dispatch.mode === 'write' && baseCommit) {
    const diff = await wt.worktreeDiff(cwd, baseCommit);
    const stopped = () => {
      result.dispatch = store.getDispatch(dispatchId);
      return result.dispatch.status !== 'running';
    };
    if (stopped()) return result;
    result.diffStat = diff.stat;
    writeFileSync(path.join(logDir, `d${dispatchId}.diff`), diff.patch, 'utf8');
    let commit: string | null = null;
    if (diff.filesChanged > 0 && outcome === 'succeeded' &&
        report.status !== 'done') {
      result.dispatch = store.markUnknown(taskId, dispatchId, '有未确认的改动，已保留在独立工作区。请核对报告和待答问题。');
      return result;
    }
    if (diff.filesChanged > 0 && outcome === 'succeeded') {
      if (task.gates.length) {
        result.gateResults = await runGates(task.gates, cwd);
        if (stopped()) return result;
        const bad = result.gateResults.find((g) => !g.passed);
        if (bad) {
          outcome = 'failed';
          error = `gate_blocked: \`${bad.command}\` exit=${bad.exitCode}${bad.timedOut ? '（超时）' : ''}\n${bad.outputTail.slice(-800)}`;
        }
      }
      if (outcome === 'succeeded') {
        const sha = await wt.commitAll(cwd, `chorus ${taskId} d${dispatchId}: ${(report.summary || 'changes').slice(0, 72)}`);
        commit = sha;
        try {
          store.postEntry({
            taskId,
            kind: 'artifact_ref',
            body: clip(`d${dispatchId} 改动 ${diff.filesChanged} 个文件，待协调者验收合并。\n${diff.stat}`),
            refs: [result.branch ?? '', sha ?? ''].filter(Boolean),
            author: 'chorus',
            dispatchId,
          });
        } catch (err) {
          if (!isStale(err)) throw err;
        }
      }
    }
    store.audit('write_checked', {
      taskId,
      dispatchId,
      detail: {
        branch: result.branch,
        filesChanged: diff.filesChanged,
        diffStat: diff.stat,
        gates: result.gateResults.map((g) => ({ command: g.command, passed: g.passed, exitCode: g.exitCode, timedOut: g.timedOut, durationMs: g.durationMs ?? null, output: g.outputTail.slice(-1200) })),
        commit,
      },
    });
  }

  // ---- 6. 上报（围栏），确认交付后才推进会话游标 ----
  const summary = [report.status === 'question' ? '（有问题待回答）' : '', report.summary || run.finalText.trim().slice(-300)].join('').trim();
  // 被叫醒来答话的，没按格式回报也算答了；干活的必须写明 done
  const answered = outcome === 'succeeded' && (report.status === 'done' || (isChat(dispatch) && report.status === 'missing'));
  try {
    const asks = answered ? openAsks(store, dispatch, handoff.uptoSeq) : [];
    const passedOn = replyTo(store, dispatch, asks, summary, authorName);
    const settled = answered && !isChat(dispatch) ? moot(store, dispatch, handoff.uptoSeq) : [];
    result.dispatch = store.reportDispatch(taskId, dispatchId, {
      outcome,
      summary,
      error,
      nativeSessionId: run.nativeSessionId,
      resolves: [...asks, ...settled].map((e) => e.entryId),
      quiet: asking || passedOn,
    });
  } catch (err) {
    if (!isStale(err)) throw err;
    notes.push('上报时被围栏拒绝（派遣已被放弃或替换），结果不算数');
    result.dispatch = store.getDispatch(dispatchId);
    return result;
  }
  if (run.nativeSessionId) {
    // 本次派遣自己写上去的条目不必再回放给它；但中间夹了别人的新条目就只推进到交接包覆盖的位置
    const after = store.entriesSince(taskId, handoff.uptoSeq);
    const onlyOwn = after.every((e) => e.dispatchId === dispatchId);
    const uptoSeq = onlyOwn && after.length ? after[after.length - 1]!.seq : handoff.uptoSeq;
    try {
      // 带 dispatchId：上报之后、推进游标之前如果已有更新的派遣，旧 runner 不能拿旧会话覆盖新会话
      store.confirmDelivery({ taskId, vendor: dispatch.vendor, profile: dispatch.profile, workdir: cwd, nativeSessionId: run.nativeSessionId, uptoSeq, dispatchId });
    } catch (err) {
      if (!isStale(err)) throw err;
      notes.push('推进会话游标前已有更新的派遣，游标保持不动');
    }
  }
  return result;
}

function colleague(store: ChorusStore, me: Dispatch, to: string): Worker | null {
  try {
    const w = resolveWorker(store, me.taskId, to);
    return w.taskId === me.taskId && w.vendor === me.vendor ? null : w;
  } catch (err) {
    if (err instanceof ChorusError && err.code === 'invalid_input') return null;
    throw err;
  }
}

// 它说做完了，问出去的就都了结：同事还没答的不用再答；主窗口回复过它的，之前问主窗口的也算答过
function moot(store: ChorusStore, d: Dispatch, uptoSeq: number): BoardEntry[] {
  const { colleagues, main } = waitingOn(store, d);
  const reply = pendingMail(store, d).filter((e) => e.seq <= uptoSeq && e.dispatchId === null && e.kind !== 'question').pop();
  return [...colleagues, ...(reply ? main.filter((e) => e.seq < reply.seq) : [])];
}

// 谁问的，答案就回给谁。返回 true 表示专程来答话、而且提问的都是同事：他们会自己接着干，不用惊动主窗口
function replyTo(store: ChorusStore, d: Dispatch, asks: BoardEntry[], answer: string, author: string): boolean {
  const askers = new Map<string, Worker | null>();
  for (const e of asks) {
    const w = senderOf(store, e);
    askers.set(w ? `${w.taskId}:${w.vendor}` : '', w);
  }
  for (const w of askers.values()) {
    if (w) store.postEntry({ taskId: d.taskId, dispatchId: d.dispatchId, kind: 'milestone', body: clip(answer), author, to: w });
  }
  return isChat(d) && askers.size > 0 && [...askers.values()].every((w) => w !== null && store.getProviderSession(w.taskId, w.vendor, w.profile) !== null);
}

// 孤儿扫描：状态还是 running、但 runner 进程已经不在 → 标成 unknown 等人对账，绝不自动重试
export function scanOrphans(store: ChorusStore, taskIds?: string[]): number[] {
  const marked: number[] = [];
  for (const task of store.listTasks({ status: 'open' })) {
    if (taskIds && !taskIds.includes(task.taskId)) continue;
    if (task.activeDispatchId === null) continue;
    const d = store.getDispatch(task.activeDispatchId);
    if (d.status !== 'running' || d.pid === null) continue;
    if (d.pid === process.pid || isAlive(d.pid)) continue;
    try {
      store.markUnknown(task.taskId, d.dispatchId, `runner 进程 ${d.pid} 已不在，结果未知`);
      marked.push(d.dispatchId);
    } catch (err) {
      // 另一个扫描刚标过、或派遣刚结束：跳过这条，继续查后面的
      if (!(err instanceof ChorusError)) throw err;
    }
  }
  return marked;
}
