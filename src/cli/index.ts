#!/usr/bin/env node
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createAdapter, listAdapters } from '../adapters/index.js';
import { effectiveRun, loadConfig, selectRoute } from '../core/config.js';
import { buildHandoff } from '../core/context.js';
import { defaultHome } from '../core/db.js';
import { recordActivity } from '../core/activity.js';
import { resolveWorker } from '../core/mail.js';
import { atTerminal, insideWorker } from '../core/proc.js';
import { ChorusStore } from '../core/store.js';
import { peersOf } from '../core/workflow.js';
import { BOARD_KINDS, ChorusError, VENDORS, type BoardKind, type DispatchMode, type Vendor } from '../core/types.js';
import { readRunSpec, startDetached, type RunSpec } from '../detach.js';
import { passBaton, ringWorker } from '../relay.js';
import { executeDispatch, runDispatch, scanOrphans, type RunnerDeps } from '../runner.js';
import { takeOpinions } from '../tidy.js';
import { FlowService, type FlowExportFormat } from '../flow/index.js';
import { changesCommand } from './changes-cli.js';
import { runMemoryCliCommand } from './memory-cli.js';
import { hookCommand, waitAsHook, waitInShell, workflowCommand } from './relay-cli.js';

const VERSION = '0.2.0-beta.2';

const HELP = `chorus —— 跨厂商 Agent 协作、人格设定与集中本地记忆核心

快速开始与健康检查
  chorus doctor                            检查 Node / Git / 三家 CLI / MCP / 人格同步与记忆健康度
  chorus setup [--agent A] [--sync]        初始化记忆库并打印各 Agent 的一键 MCP 接入配置
  chorus sync [--agent A] [--remove-legacy] [--dry-run]
                                           把人格、全局规则与浅层记忆快照安全同步到各 Agent 指令文件

集中本地记忆（自动密钥拦截 + 中日英 FTS5 全文检索 + 浅层快照）
  chorus memory write --summary S [--content C] [--type fact|decision|practice|pitfall|preference]
                      [--zone work|private] [--project P] [--tag T]... [--evidence E]
  chorus memory list [--zone work|private] [--type T] [--status active|superseded|disputed] [--project P] [--today]
  chorus memory search <query> [--project P] [--zone Z] [--type T] [--include-superseded] [--limit N]
  chorus memory get <id> | confirm <id> | deprecate <id> [--reason R] | restore <id> | move <id> --zone Z | delete <id>
                                           本人确认过的条目，只能在你自己打开的终端或桌面应用里改
  chorus memory tidy [--dry-run] [--ask codex|agy|claude]
                                           合并一字不差的，再把说法相反、可能重复的一对一对给你看（每天也会自动整理一次）
                                           --ask 请一家先看看可能重复的，它只提建议
  chorus memory shallow | stats | rebuild-index | missed --topic T [--reason R]
  chorus memory import --from <dir> [--format auto|mem0sys|v0] [--dry-run]

Agent 人格与全局规则
  chorus persona list | presets | show <slug>
  chorus persona create <slug> (--preset P | --body TEXT | --file PATH) [--name N] [--description D]
  chorus persona set <claude|codex|agy|claude-desktop> <persona-slug> [--enabled true|false]
  chorus persona duplicate <from> <to> [--name N] | delete <slug>
  chorus rule list | set <slug> --body TEXT [--title T] | delete <slug>

任务与布告板
  chorus activity work|cowork --summary S [--project DIR] [--session ID] [--ref FILE]...
                                           仅记录桌面会话进展和改动路径，不启动任务
  chorus task create --title T --goal G [--repo DIR] [--base REF] [--gate CMD]... [--coordinator NAME]
  chorus task list [--status open|done|cancelled]
  chorus task brief <task>                 换窗口接管时看：硬约束、最新进展、未决问题、产物
  chorus task claim <task> --window NAME   把协调权交给当前主窗口
  chorus task close <task> [--status done|cancelled]
  chorus post <task> --kind KIND --body TEXT [--ref R]... [--author NAME] [--to WORKER]
                                           --to 写给指定的 worker（步骤编号，或 codex / claude / agy），它会续着会话醒来
  chorus search <task> <query> [--top N]   最多 5 条
  chorus visit <entry>...                  最多 10 条
  chorus mark <entry> --status resolved|superseded|open

派遣、审批与服务
  chorus dispatch <task> (--vendor codex|agy|claude | --tier quick|balanced|deep) --mode read|write
                  [--instruction TEXT] [--profile P] [--model M] [--effort E]
                  [--timeout 20m] [--max-tokens N] [--idem KEY] [--replace] [--detach]
  chorus preview <task> --vendor V [--profile P]   只看交接包，不派遣
  chorus status <task> | abandon <task> <dispatch> | reconcile <task> <dispatch> --outcome succeeded|failed
  chorus reset-circuit <task> | approvals | approve <id> | deny <id> | audit <task> | scan | adapters
  chorus notifications [--task ID] [--window NAME]   取走没人认领的通知；留给主窗口的只看不取

协作计划与接力（就绪的只读步骤自己启动，写入步骤等你）
  chorus workflow [list] | status <plan> | run <plan> <step>... [--allow-write] | close <plan>
  chorus hook claude [--remove] [--dry-run]  给 Claude Code 装门铃：派出去的活有动静，就叫醒空闲的主窗口
  chorus wait <plan|task>... [--timeout 10m] 在终端里等动静，给没有门铃的 codex / agy 窗口用

服务
  chorus mcp [--agent NAME]                以 stdio 启动统一 MCP 服务（协作 chorus_* + 记忆 memory_*）
  chorus bridge                            桌面应用的数据通道（标准输入输出上的 JSON 行，不开端口）
  chorus flow [projects] [--project DIR] [--task ID] [--days N] [--export svg|html|mermaid|json]
                                           聚合项目级跨厂商信息流图（主会话、子代理波次、产出文件与 Git 树）
  chorus changes [--project DIR] [--days N] [--all] [--watch] [--fetch]
                                           几个窗口、几个分支同时在改时看全貌：哪些文件还没合并、谁改的、合起来会不会冲突
                                           只读，不联网。--watch 停在这儿自动刷新，--fetch 先拉取一次远端

全局：--home DIR（默认 $CHORUS_HOME 或 ~/.chorus）  --json`;

const OPTIONS = {
  home: { type: 'string' },
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
  title: { type: 'string' },
  session: { type: 'string' },
  goal: { type: 'string' },
  repo: { type: 'string' },
  base: { type: 'string' },
  gate: { type: 'string', multiple: true },
  coordinator: { type: 'string' },
  status: { type: 'string' },
  window: { type: 'string' },
  kind: { type: 'string' },
  body: { type: 'string' },
  ref: { type: 'string', multiple: true },
  author: { type: 'string' },
  to: { type: 'string' },
  hook: { type: 'boolean' },
  remove: { type: 'boolean' },
  'allow-write': { type: 'boolean' },
  top: { type: 'string' },
  vendor: { type: 'string' },
  mode: { type: 'string' },
  instruction: { type: 'string' },
  profile: { type: 'string' },
  model: { type: 'string' },
  effort: { type: 'string' },
  tier: { type: 'string' },
  timeout: { type: 'string' },
  'max-tokens': { type: 'string' },
  idem: { type: 'string' },
  replace: { type: 'boolean' },
  detach: { type: 'boolean' },
  reason: { type: 'string' },
  outcome: { type: 'string' },
  note: { type: 'string' },
  task: { type: 'string' },
  event: { type: 'string' },
  'as-agent': { type: 'string' },
  // 记忆、人格、同步与诊断选项
  agent: { type: 'string' },
  'dry-run': { type: 'boolean' },
  'remove-legacy': { type: 'boolean' },
  'claude-target': { type: 'string' },
  'codex-target': { type: 'string' },
  'agy-target': { type: 'string' },
  from: { type: 'string' },
  format: { type: 'string' },
  summary: { type: 'string' },
  content: { type: 'string' },
  evidence: { type: 'string' },
  type: { type: 'string' },
  zone: { type: 'string' },
  project: { type: 'string' },
  tag: { type: 'string', multiple: true },
  today: { type: 'boolean' },
  'include-superseded': { type: 'boolean' },
  limit: { type: 'string' },
  'superseded-by': { type: 'string' },
  topic: { type: 'string' },
  name: { type: 'string' },
  description: { type: 'string' },
  file: { type: 'string' },
  preset: { type: 'string' },
  persona: { type: 'string' },
  enabled: { type: 'string' },
  sync: { type: 'boolean' },
  ask: { type: 'string' },
  days: { type: 'string' },
  export: { type: 'string' },
  fetch: { type: 'boolean' },
  watch: { type: 'boolean' },
  all: { type: 'boolean' },
  'no-redact': { type: 'boolean' },
} as const;

type Values = ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>['values'];

function parseDuration(text: string | undefined): number | undefined {
  if (!text) return undefined;
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(text.trim());
  if (!m) throw new ChorusError('invalid_input', `看不懂的时长 ${text}（例：90s、20m、1h）`);
  const n = Number(m[1]);
  const unit = m[2] ?? 'ms';
  return Math.round(n * { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[unit]!);
}

function need<T>(v: T | undefined, name: string): T {
  if (v === undefined || v === null || v === '') throw new ChorusError('invalid_input', `缺少 ${name}`);
  return v;
}

function vendorOf(v: string | undefined): Vendor {
  const x = need(v, '--vendor') as Vendor;
  if (!VENDORS.includes(x)) throw new ChorusError('invalid_input', `--vendor 只能是 ${VENDORS.join(' / ')}`);
  return x;
}

export function modelArgs(vendor: Vendor, model: string | undefined): string[] {
  if (!model) return [];
  return vendor === 'codex' ? ['-m', model] : ['--model', model];
}

export function makeDeps(home: string, model?: string, effort?: string): RunnerDeps {
  return {
    home,
    adapterFor: (vendor) => {
      const extraArgs = modelArgs(vendor, model);
      if (effort) {
        if (vendor === 'codex') extraArgs.push('-c', `model_reasoning_effort=${JSON.stringify(effort)}`);
        else extraArgs.push('--effort', effort);
      }
      return createAdapter(vendor, { extraArgs });
    },
    log: (line) => process.stderr.write(`[chorus] ${line}\n`),
  };
}

function out(values: Values, data: unknown, human?: () => string): void {
  if (values.json || !human) console.log(JSON.stringify(data, null, 2));
  else console.log(human());
}

async function confirmByHuman(approvalId: string, verb: string): Promise<boolean> {
  // 人类授权必须由本人在自己的终端里亲手确认
  if (!atTerminal()) return false;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(`要${verb} ${approvalId}，请再输入一遍这个审批 id 确认：`);
    return answer.trim() === approvalId;
  } finally {
    rl.close();
  }
}

export async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
  const [cmd, sub, ...rest] = positionals;
  if (!cmd || values.help || cmd === 'help') {
    console.log(HELP);
    return 0;
  }
  const home = values.home ? path.resolve(values.home) : defaultHome();

  if (cmd === 'mcp') {
    const { startMcpServer } = await import('../mcp/server.js');
    await startMcpServer({ home, agentName: values.agent });
    return 0;
  }

  if (cmd === 'wait' && values.hook) return waitAsHook(home);
  if (cmd === 'hook') {
    const { result, text } = hookCommand(home, sub, { remove: values.remove, dryRun: values['dry-run'] });
    out(values, result, () => text);
    return 0;
  }

  const memExit = await runMemoryCliCommand(cmd, sub, rest, values, home);
  if (memExit !== null) {
    return memExit;
  }

  if (cmd === 'bridge') {
    // 桌面应用把这个进程当子进程启动；标准输出只走协议行，日志一律写标准错误
    const { runBridge } = await import('../panel/bridge.js');
    await runBridge({ home, input: process.stdin, output: process.stdout, version: VERSION });
    return 0;
  }

  if (cmd === 'changes') {
    return changesCommand(home, { ...values, project: values.project ?? values.repo ?? sub }, (data, text) => out(values, data, text));
  }

  if (cmd === 'adapters') {
    const rows = await Promise.all(
      listAdapters().map(async (v) => {
        const a = createAdapter(v);
        return { vendor: v, available: await a.isAvailable(), capabilities: a.capabilities };
      }),
    );
    out(values, rows, () =>
      rows
        .map((r) => {
          const caps = Object.entries(r.capabilities)
            .map(([k, ok]) => `${ok ? '+' : '-'}${k}`)
            .join(' ');
          return `${r.vendor.padEnd(7)} ${r.available ? '可用  ' : '不可用'}  ${caps}`;
        })
        .join('\n'),
    );
    return 0;
  }

  const store = ChorusStore.open({ home });
  try {
    switch (cmd) {
      case 'activity': {
        if (sub !== 'work' && sub !== 'cowork') throw new ChorusError('invalid_input', '请指定 work 或 cowork');
        const report = recordActivity(store, { client: sub, project: path.resolve(values.project ?? '.'),
          summary: need(values.summary, '--summary'), files: values.ref,
          session: values.session ?? (sub === 'work' ? process.env.CODEX_THREAD_ID : undefined) });
        out(values, report, () => report.session);
        return 0;
      }
      case 'task': {
        if (sub === 'create') {
          const t = store.createTask({
            title: need(values.title, '--title'),
            goal: need(values.goal, '--goal'),
            repoPath: values.repo ? path.resolve(values.repo) : null,
            baseRef: values.base ?? null,
            gates: values.gate ?? [],
            coordinator: values.coordinator,
          });
          out(values, t, () => t.taskId);
          return 0;
        }
        if (sub === 'list') {
          const list = store.listTasks(values.status ? { status: values.status as never } : {});
          out(values, list, () => list.map((t) => `${t.taskId}  ${t.status.padEnd(9)} ${t.coordinator.padEnd(12)} ${t.title}`).join('\n') || '（没有任务）');
          return 0;
        }
        if (sub === 'brief') {
          const b = store.taskBrief(need(rest[0], '<task>'));
          out(values, b, () => {
            const lines = [`# ${b.task.title}（${b.task.taskId}，协调者 ${b.task.coordinator}）`, b.task.goal, '', '## 硬约束'];
            lines.push(...(b.contracts.length ? b.contracts.map((e) => `- [${e.entryId}] ${e.body}`) : ['（暂无）']));
            lines.push('', '## 最新进展', ...(b.milestones.length ? b.milestones.map((e) => `- [${e.entryId} ${e.author}] ${e.body}`) : ['（暂无）']));
            lines.push('', '## 未决问题', ...(b.openQuestions.length ? b.openQuestions.map((e) => `- [${e.entryId} ${e.author}] ${e.body}`) : ['（暂无）']));
            lines.push('', '## 产物', ...(b.artifacts.length ? b.artifacts.map((e) => `- [${e.entryId}] ${e.body.split('\n')[0]} ${e.refs.join(' ')}`) : ['（暂无）']));
            const d = b.activeDispatch;
            lines.push('', `## 当前派遣：${d ? `d${d.dispatchId} ${d.vendor}/${d.mode} ${d.status}` : '无'}`);
            if (b.pendingApprovals.length) lines.push('', '## 待批审批', ...b.pendingApprovals.map((a) => `- ${a.approvalId} [${a.kind}] ${a.action} @ ${a.scope}`));
            return lines.join('\n');
          });
          return 0;
        }
        if (sub === 'claim') {
          const t = store.claimCoordination(need(rest[0], '<task>'), need(values.window, '--window'));
          out(values, t, () => `${t.taskId} 的协调者现在是 ${t.coordinator}`);
          return 0;
        }
        if (sub === 'close') {
          const t = store.setTaskStatus(need(rest[0], '<task>'), (values.status as never) ?? 'done');
          out(values, t, () => `${t.taskId} → ${t.status}`);
          return 0;
        }
        throw new ChorusError('invalid_input', `未知子命令 task ${sub ?? ''}`);
      }

      case 'post': {
        const kind = need(values.kind, '--kind') as BoardKind;
        if (!BOARD_KINDS.includes(kind)) throw new ChorusError('invalid_input', `--kind 只能是 ${BOARD_KINDS.join(' / ')}`);
        const taskId = need(sub, '<task>');
        const to = values.to ? resolveWorker(store, taskId, values.to) : null;
        const e = store.postEntry({
          taskId,
          kind,
          body: need(values.body, '--body'),
          refs: values.ref ?? [],
          author: values.author ?? process.env.CHORUS_AUTHOR ?? 'human',
          to,
        });
        const rung = to ? ringWorker(store, home, to, undefined, insideWorker()) : null;
        out(values, rung ? { ...e, delivery: rung.note, wokenDispatchId: rung.dispatchId } : e, () => (rung ? `${e.entryId}  ${rung.note}` : e.entryId));
        return 0;
      }
      case 'search': {
        const hits = store.boardSearch(need(sub, '<task>'), need(rest.join(' '), '<query>'), values.top ? Number(values.top) : undefined);
        out(values, hits, () => hits.map((h) => `${h.entryId} ${h.kind}${h.status === 'open' ? '' : '/' + h.status} (${h.score})  ${h.snippet}`).join('\n') || '（没有命中）');
        return 0;
      }
      case 'visit': {
        const list = store.boardVisit([sub, ...rest].filter((x): x is string => !!x));
        out(values, list, () => list.map((e) => `[${e.entryId} ${e.kind}/${e.status} by ${e.author}]\n${e.body}${e.refs.length ? '\nrefs: ' + e.refs.join(', ') : ''}`).join('\n\n'));
        return 0;
      }
      case 'mark': {
        const e = store.setEntryStatus(need(sub, '<entry>'), need(values.status, '--status') as never);
        const relay = passBaton(store, home, e.taskId);
        out(values, e, () => [`${e.entryId} → ${e.status}`, ...relay].join('\n'));
        return 0;
      }

      case 'preview': {
        const taskId = need(sub, '<task>');
        const vendor = vendorOf(values.vendor);
        const p = buildHandoff(store, { taskId, dispatchId: 0, vendor, profile: values.profile, workdir: '(派遣时决定)', maxTokens: values['max-tokens'] ? Number(values['max-tokens']) : undefined, peers: peersOf(store, taskId, vendor) });
        out(values, p, () => `<!-- mode=${p.mode} tokens≈${p.estimatedTokens} included=${p.includedEntryIds.join(',')} dropped=${p.droppedEntryIds.join(',')} -->\n${p.text}`);
        return 0;
      }

      case 'dispatch': {
        const taskId = need(sub, '<task>');
        const cfg = loadConfig(home);
        const { vendor, model, effort } = selectRoute(cfg, values.vendor, values.tier);
        const mode = need(values.mode, '--mode') as DispatchMode;
        // 命令行没给的参数用设置（<home>/config.json）里的默认值补齐，补齐后的值记进运行参数留档
        const eff = effectiveRun(cfg, vendor, {
          timeoutMs: parseDuration(values.timeout),
          maxTokens: values['max-tokens'] ? Number(values['max-tokens']) : undefined,
          model: values.model ?? model,
          effort: values.effort ?? effort,
        });
        const spec: RunSpec = { instruction: values.instruction, ...eff };
        if (values.detach) {
          const { dispatch, reused } = startDetached(store, home, { taskId, vendor, mode, profile: values.profile, idemKey: values.idem, replace: values.replace }, spec);
          out(values, { dispatch, reused }, () => `d${dispatch.dispatchId} ${reused ? '（幂等键已存在，未重复派遣）' : '已在后台运行'}；用 chorus notifications 或 chorus status ${taskId} 查看`);
          return 0;
        }
        const r = await runDispatch(store, { taskId, vendor, mode, profile: values.profile, idemKey: values.idem, replace: values.replace, ...spec }, makeDeps(home, spec.model, spec.effort));
        if (!r.reused) r.notes.push(...passBaton(store, home, taskId));
        out(values, r, () => {
          const d = r.dispatch;
          const lines = [`d${d.dispatchId} ${d.vendor}/${d.mode} → ${d.status}（交接包 ${r.handoffMode ?? '-'}${r.resumed ? '，已续上原生会话' : ''}）`];
          if (d.summary) lines.push(`结论：${d.summary}`);
          if (d.error) lines.push(`错误：${d.error}`);
          if (r.report && r.report.questions.length) lines.push(`追问：\n${r.report.questions.map((q) => '- ' + q).join('\n')}`);
          if (r.diffStat) lines.push(`改动：\n${r.diffStat}`);
          for (const g of r.gateResults) lines.push(`门禁 ${g.passed ? '通过' : '拦截'}：${g.command}（exit ${g.exitCode}）`);
          lines.push(...r.notes.map((n) => `· ${n}`));
          return lines.join('\n');
        });
        return r.dispatch.status === 'succeeded' ? 0 : 1;
      }
      case '_run': {
        const dispatchId = Number(need(sub, '<dispatch>'));
        const spec = readRunSpec(home, dispatchId);
        const r = await executeDispatch(store, dispatchId, spec, makeDeps(home, spec.model, spec.effort));
        // 收尾时顺手看一眼计划：该谁接手就叫谁
        r.notes.push(...passBaton(store, home, r.dispatch.taskId));
        if (spec.tidyPairs) r.notes.push(...takeOpinions(store, home, r, spec.tidyPairs));
        console.log(JSON.stringify({ status: r.dispatch.status, summary: r.dispatch.summary, error: r.dispatch.error, notes: r.notes }));
        return 0;
      }
      case 'status': {
        const list = store.listDispatches(need(sub, '<task>'));
        out(values, list, () =>
          list
            .map((d) => `d${d.dispatchId}  ${d.vendor.padEnd(6)} ${d.mode.padEnd(5)} ${d.status.padEnd(9)} ${(d.summary ?? d.error ?? '').replace(/\s+/g, ' ').slice(0, 80)}`)
            .join('\n') || '（没有派遣）',
        );
        return 0;
      }
      case 'abandon': {
        const d = store.abandonDispatch(need(sub, '<task>'), Number(need(rest[0], '<dispatch>')), values.reason);
        out(values, d, () => `d${d.dispatchId} 已放弃；后台 runner 会在几秒内终止 worker，之后它的任何回报都会被判 stale_dispatch`);
        return 0;
      }
      case 'reconcile': {
        const outcome = need(values.outcome, '--outcome');
        if (outcome !== 'succeeded' && outcome !== 'failed') throw new ChorusError('invalid_input', '--outcome 只能是 succeeded 或 failed');
        const d = store.reconcileDispatch(need(sub, '<task>'), Number(need(rest[0], '<dispatch>')), outcome, values.note);
        const relay = passBaton(store, home, d.taskId);
        out(values, d, () => [`d${d.dispatchId} → ${d.status}`, ...relay].join('\n'));
        return 0;
      }
      case 'reset-circuit': {
        store.resetCircuit(need(sub, '<task>'));
        out(values, { ok: true }, () => '熔断已解除');
        return 0;
      }

      case 'approvals': {
        store.expireApprovals();
        const list = store.listApprovals({ taskId: values.task, status: values.status as never });
        out(values, list, () => list.map((a) => `${a.approvalId} ${a.status.padEnd(8)} [${a.kind}] ${a.action} @ ${a.scope}（${a.taskId}，至 ${a.expiresAt}）`).join('\n') || '（没有审批）');
        return 0;
      }
      case 'approve':
      case 'deny': {
        const approvalId = need(sub, '<approval>');
        const decision = cmd === 'approve' ? 'approved' : 'denied';
        const a0 = store.getApproval(approvalId);
        let by;
        if (values['as-agent']) {
          by = { actor: 'agent' as const, name: values['as-agent'], via: 'cli' };
        } else {
          console.log(`[${a0.kind}] ${a0.action} @ ${a0.scope}`);
          if (!(await confirmByHuman(approvalId, decision === 'approved' ? '批准' : '拒绝'))) {
            console.error('没有在交互终端里完成确认，审批保持原状。human_permission 必须由人亲自批，在自己打开的终端里运行这条命令。');
            return 2;
          }
          by = { actor: 'human' as const, name: process.env.CHORUS_HUMAN ?? process.env.USERNAME ?? process.env.USER ?? 'human', via: 'cli-tty' };
        }
        const a = store.decideApproval(approvalId, decision, by);
        const relay = passBaton(store, home, a.taskId);
        out(values, a, () => [`${a.approvalId} → ${a.status}`, ...relay].join('\n'));
        return 0;
      }
      case 'notifications': {
        // 终端里只取走没人认领的（或 --window 点名的）；留给主窗口的给看不取，它要靠这些接着干活
        const reader = { agent: values.window?.trim() || 'human' };
        const mine = store.pullNotifications({ taskId: values.task, reader, peek: insideWorker() });
        const others = values.task ? [] : store.unread(store.unreadElsewhere(reader).map((o) => o.taskId));
        const list = [...mine, ...others].sort((a, b) => a.notifId - b.notifId);
        out(values, list, () =>
          list.map((n) => `${n.createdAt}  ${n.kind.padEnd(9)} ${n.taskId}  ${n.message}${n.deliveredAt ? '' : `（留给 ${store.getTask(n.taskId).coordinator}，没有取走）`}`).join('\n') || '（没有新通知）',
        );
        return 0;
      }
      case 'workflow': {
        const { data, text } = workflowCommand(store, home, sub, rest, values['allow-write']);
        out(values, data, () => text);
        return 0;
      }
      case 'wait': {
        const heard = await waitInShell(store, home, [sub, ...rest].filter((x): x is string => !!x), parseDuration(values.timeout));
        out(values, { why: heard.why, text: heard.text }, () => heard.text);
        return heard.code;
      }
      case 'audit': {
        const list = store.auditLog({ taskId: need(sub, '<task>'), event: values.event });
        out(values, list, () => list.map((e) => `${e.ts}  ${e.event.padEnd(20)} ${e.dispatchId ? 'd' + e.dispatchId : '  '}  ${JSON.stringify(e.detail)}`).join('\n'));
        return 0;
      }
      case 'scan': {
        const orphans = scanOrphans(store);
        const expired = store.expireApprovals();
        out(values, { orphans, expired }, () => `孤儿派遣标为 unknown：${orphans.length ? orphans.map((x) => 'd' + x).join(', ') : '无'}；过期审批：${expired}`);
        return 0;
      }
      case 'flow': {
        const flow = new FlowService({ home });
        try {
          const days = values.days ? Number(values.days) : 7;
          if (sub === 'projects') {
            const list = await flow.listProjects({ days });
            out(values, list, () =>
              list.map((p) => `${p.name.padEnd(22)} 会话:${p.sessionCount} 子代理:${p.subagentCount} 派单:${p.dispatchCount} 未合:${p.unmergedBranches}  ${p.repoRoot ?? p.projectId}`).join('\n') || '（没有项目记录）',
            );
            return 0;
          }
          const repoPath = values.project ?? values.repo ?? (sub && sub !== 'show' ? sub : undefined);
          if (values.export) {
            const fmt = values.export as FlowExportFormat;
            if (!['svg', 'html', 'mermaid', 'json'].includes(fmt)) throw new ChorusError('invalid_input', '--export 只能是 svg / html / mermaid / json');
            const graph = await flow.getProjectFlow({ repoPath, taskId: values.task, days });
            const res = await flow.exportFlow({ projectId: graph.project.projectId, format: fmt, days, redact: !values['no-redact'] });
            out(values, res, () => res.content);
            return 0;
          }
          const graph = await flow.getProjectFlow({ repoPath, taskId: values.task, days });
          out(values, graph, () => {
            const s = graph.stats;
            const lines = [
              `# Chorus Flow · ${graph.project.name}（${graph.project.repoRoot ?? graph.project.projectId}）`,
              `泳道: ${graph.lanes.length} · 节点: ${graph.nodes.length} · 连线: ${graph.edges.length}`,
              `会话: ${s.sessions} · 子代理: ${s.subagents}（最深 ${s.maxSubagentDepth} 层）· DeepSearch/Swarm 波次: ${s.burstWaves}`,
              `跨厂派遣: ${s.crossVendorDispatches}（诈尸拦截 ${s.staleFenced}）· 人类介入: ${s.humanInterventions} · 记忆共振: ${s.memoryLinks}`,
              `产出文件: ${s.filesOutput} 代码 + ${s.docArtifacts} 文档 · Git: ${s.commitsMerged}/${s.commitsTotal} 已合入，${s.unmergedBranches} 未合分支`,
            ];
            if (graph.waves.length) {
              lines.push('', '## 并发扇出波次 (Burst Waves)');
              for (const w of graph.waves) {
                lines.push(`- [${w.pattern}] ${w.label} · ${w.memberCount} 代理 (成功 ${w.succeededCount} / 失败 ${w.failedCount} / 跨厂 ${w.crossVendorCount}) · 压缩比 ${w.compressionRatio}x`);
              }
            }
            if (graph.gitBranches.length) {
              lines.push('', '## Git 分支');
              for (const b of graph.gitBranches.slice(0, 12)) {
                lines.push(`- ${b.name} (${b.headSha.slice(0, 7)}) ${b.isBase ? '[base]' : b.mergedIntoBase ? '[merged]' : '[unmerged]'}`);
              }
            }
            return lines.join('\n');
          });
          return 0;
        } finally {
          flow.close();
        }
      }
      default:
        throw new ChorusError('invalid_input', `未知命令 ${cmd}，用 chorus help 看用法`);
    }
  } finally {
    store.close();
  }
}

const isEntry = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isEntry) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      if (err instanceof ChorusError) console.error(err.message);
      else console.error(err);
      process.exitCode = 1;
    },
  );
}
