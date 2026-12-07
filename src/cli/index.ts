#!/usr/bin/env node
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createAdapter, listAdapters } from '../adapters/index.js';
import { buildHandoff } from '../core/context.js';
import { defaultHome } from '../core/db.js';
import { ChorusStore } from '../core/store.js';
import { BOARD_KINDS, ChorusError, VENDORS, type BoardKind, type DispatchMode, type Vendor } from '../core/types.js';
import { readRunSpec, startDetached, type RunSpec } from '../detach.js';
import { executeDispatch, runDispatch, scanOrphans, type RunnerDeps } from '../runner.js';

const HELP = `chorus —— 跨厂商 Agent 协作的极薄状态与交接核心

任务
  chorus task create --title T --goal G [--repo DIR] [--base REF] [--gate CMD]... [--coordinator NAME]
  chorus task list [--status open|done|cancelled]
  chorus task brief <task>                 换窗口接管时看：硬约束、最新进展、未决问题、产物
  chorus task claim <task> --window NAME   把协调权交给当前主窗口
  chorus task close <task> [--status done|cancelled]

布告板（只收 contract / milestone / question / artifact_ref）
  chorus post <task> --kind KIND --body TEXT [--ref R]... [--author NAME]
  chorus search <task> <query> [--top N]   最多 5 条
  chorus visit <entry>...                  最多 10 条
  chorus mark <entry> --status resolved|superseded|open

派遣
  chorus dispatch <task> --vendor codex|agy|claude --mode read|write [--instruction TEXT]
                  [--profile P] [--model M] [--timeout 20m] [--max-tokens N] [--idem KEY] [--replace] [--detach]
  chorus preview <task> --vendor V [--profile P]   只看交接包，不派遣
  chorus status <task>                     派遣列表
  chorus abandon <task> <dispatch> [--reason TEXT]
  chorus reconcile <task> <dispatch> --outcome succeeded|failed [--note TEXT]
  chorus reset-circuit <task>

审批与通知
  chorus approvals [--task T] [--status pending|approved|denied|expired]
  chorus approve <approval> | chorus deny <approval>   human_permission 只能由人在终端里亲自确认
  chorus notifications [--task T]          取走未读通知（只有完成、追问、审批、失败四类）

其他
  chorus audit <task> [--event E]
  chorus scan                              孤儿派遣标 unknown、过期审批标 expired
  chorus adapters                          三家 harness 是否可用及能力标签
  chorus mcp                               以 stdio 启动 MCP 服务

全局：--home DIR（默认 $CHORUS_HOME 或 ~/.chorus）  --json`;

const OPTIONS = {
  home: { type: 'string' },
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
  title: { type: 'string' },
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
  top: { type: 'string' },
  vendor: { type: 'string' },
  mode: { type: 'string' },
  instruction: { type: 'string' },
  profile: { type: 'string' },
  model: { type: 'string' },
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

export function makeDeps(home: string, model?: string): RunnerDeps {
  return {
    home,
    adapterFor: (vendor) => createAdapter(vendor, { extraArgs: modelArgs(vendor, model) }),
    log: (line) => process.stderr.write(`[chorus] ${line}\n`),
  };
}

function out(values: Values, data: unknown, human?: () => string): void {
  if (values.json || !human) console.log(JSON.stringify(data, null, 2));
  else console.log(human());
}

async function confirmByHuman(approvalId: string, verb: string): Promise<boolean> {
  // 人类授权必须在真实终端里亲手确认；Agent 的 shell 没有 TTY，会在这里被挡住
  if (!process.stdin.isTTY || !process.stdout.isTTY) return false;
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
    await startMcpServer({ home });
    return 0;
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
        const e = store.postEntry({
          taskId: need(sub, '<task>'),
          kind,
          body: need(values.body, '--body'),
          refs: values.ref ?? [],
          author: values.author ?? process.env.CHORUS_AUTHOR ?? 'human',
        });
        out(values, e, () => e.entryId);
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
        out(values, e, () => `${e.entryId} → ${e.status}`);
        return 0;
      }

      case 'preview': {
        const taskId = need(sub, '<task>');
        const vendor = vendorOf(values.vendor);
        const p = buildHandoff(store, { taskId, dispatchId: 0, vendor, profile: values.profile, workdir: '(派遣时决定)', maxTokens: values['max-tokens'] ? Number(values['max-tokens']) : undefined });
        out(values, p, () => `<!-- mode=${p.mode} tokens≈${p.estimatedTokens} included=${p.includedEntryIds.join(',')} dropped=${p.droppedEntryIds.join(',')} -->\n${p.text}`);
        return 0;
      }

      case 'dispatch': {
        const taskId = need(sub, '<task>');
        const vendor = vendorOf(values.vendor);
        const mode = need(values.mode, '--mode') as DispatchMode;
        const spec: RunSpec = {
          instruction: values.instruction,
          timeoutMs: parseDuration(values.timeout),
          maxTokens: values['max-tokens'] ? Number(values['max-tokens']) : undefined,
          model: values.model,
        };
        if (values.detach) {
          const { dispatch, reused } = startDetached(store, home, { taskId, vendor, mode, profile: values.profile, idemKey: values.idem, replace: values.replace }, spec);
          out(values, { dispatch, reused }, () => `d${dispatch.dispatchId} ${reused ? '（幂等键已存在，未重复派遣）' : '已在后台运行'}；用 chorus notifications 或 chorus status ${taskId} 查看`);
          return 0;
        }
        const r = await runDispatch(store, { taskId, vendor, mode, profile: values.profile, idemKey: values.idem, replace: values.replace, ...spec }, makeDeps(home, values.model));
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
        const r = await executeDispatch(store, dispatchId, spec, makeDeps(home, spec.model));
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
        out(values, d, () => `d${d.dispatchId} → ${d.status}`);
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
            console.error('没有在交互终端里完成确认，审批保持原状。human_permission 必须由人亲自在终端里批。');
            return 2;
          }
          by = { actor: 'human' as const, name: process.env.CHORUS_HUMAN ?? process.env.USERNAME ?? process.env.USER ?? 'human', via: 'cli-tty' };
        }
        const a = store.decideApproval(approvalId, decision, by);
        out(values, a, () => `${a.approvalId} → ${a.status}`);
        return 0;
      }
      case 'notifications': {
        const list = store.pullNotifications({ taskId: values.task });
        out(values, list, () => list.map((n) => `${n.createdAt}  ${n.kind.padEnd(9)} ${n.taskId}  ${n.message}`).join('\n') || '（没有新通知）');
        return 0;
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
