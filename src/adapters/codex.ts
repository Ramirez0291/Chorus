import type { AdapterRunInput } from '../core/types.js';
import type { TokenUsage } from '../core/types.js';
import { finish, parseObject, runCli, withAdvice, type CliAdapterOptions } from './process.js';
import { addUsage, codexTurnUsage } from './usage.js';

// TOML 字符串：Windows 路径里的反斜杠用单引号字面量最省事；路径里有单引号时才退回转义的双引号
export function tomlString(value: string): string {
  if (!value.includes("'")) return `'${value}'`;
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

// error 事件把原因写在 message，turn.failed 写在 error.message
function reasonOf(event: Record<string, unknown>): string {
  const said = event.message ?? (event.error as { message?: unknown } | null | undefined)?.message;
  return typeof said === 'string' ? said.trim() : '';
}

export async function runCodex(input: AdapterRunInput, opts: CliAdapterOptions) {
  const sandbox = input.mode === 'read' ? 'read-only' : 'workspace-write';
  const args = input.resumeSessionId
    // resume 没有 -C、-s、--add-dir：目录由 spawn 设置；沙箱用 -c 覆盖，否则续上的会话会沿用默认配置的权限。
    // 2026-12-07 实测：可写会话用 -c sandbox_mode="read-only" 续上后确实写不了文件。
    ? ['exec', 'resume', input.resumeSessionId, '-c', `sandbox_mode="${sandbox}"`, '--json', '--skip-git-repo-check']
    : ['exec', '--json', '-s', sandbox, '-C', input.cwd, '--skip-git-repo-check'];
  if (input.resumeSessionId && input.mode === 'write') {
    // 续上的会话只认它原来的工作目录可写；每次写派遣都是新 worktree，要把本次目录加进可写根。
    // 2026-12-07 实测：不加时 Codex 在新 worktree 里写不了文件；加了就能写。
    args.splice(5, 0, '-c', `sandbox_workspace_write.writable_roots=[${tomlString(input.cwd)}]`);
  }
  args.push(...(opts.extraArgs ?? []), '-');
  let id: unknown;
  let reply: unknown;
  let completed = false;
  let failed = false;
  let diagnostic = '';
  let reason = '';
  let usage: TokenUsage | null = null;
  const proc = await runCli('codex', opts, args, input, line => {
    if (!line.trim()) return;
    const event = parseObject(line);
    if (!event || typeof event.type !== 'string') {
      failed = true;
      diagnostic ||= 'Invalid Codex JSONL event';
      return;
    }
    input.onEvent?.({ type: event.type, raw: event });
    if (event.type === 'thread.started') id = event.thread_id;
    if (event.type === 'item.completed') {
      const item = event.item;
      // item.error 是配置警告。只从 agent_message 更新最后一条回复。
      if (item && typeof item === 'object' && 'type' in item && item.type === 'agent_message' && 'text' in item) reply = item.text;
    }
    if (event.type === 'turn.completed') {
      completed = true;
      usage = addUsage(usage, codexTurnUsage(event));
    }
    if (event.type === 'turn.failed' || event.type === 'error') {
      failed = true;
      diagnostic = line;
      reason = reasonOf(event) || reason;
    }
  });
  // 失败的原因在事件里，标准错误里常常只有一段不相干的提醒（2026-12-26 实测 0.180.0）。通知只取开头，所以原因放前面
  if (reason) proc.stderr = `${withAdvice('codex', reason.slice(0, 800))}\n${proc.stderr.slice(-3000)}`.trimEnd();
  else if (proc.exitCode) proc.stderr = withAdvice('codex', proc.stderr);
  return finish(input, proc, completed && !failed, id, reply, diagnostic || 'Incomplete Codex turn', usage);
}
