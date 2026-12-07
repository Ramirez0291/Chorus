import type { AdapterRunInput } from '../core/types.js';
import { finish, parseObject, runCli, type CliAdapterOptions } from './process.js';

// agy 的 prompt 只能走命令行参数；Windows 整条命令行上限 32767 字符，留出其他参数的余量
export const AGY_PROMPT_MAX = 30_000;

export async function runAgy(input: AdapterRunInput, opts: CliAdapterOptions) {
  if (input.prompt.length > AGY_PROMPT_MAX) {
    return {
      outcome: 'failed' as const, nativeSessionId: null, resumed: false, finalText: '', exitCode: null, pid: null,
      stderrTail: `prompt 有 ${input.prompt.length} 字符，超过 agy 命令行参数上限 ${AGY_PROMPT_MAX}；请调小 maxTokens 再派`,
    };
  }
  // 给 CLI 留出写最终 JSON 的时间。短任务也用正数，0 在 agy 里代表无限等待。
  const margin = Math.min(1000, Math.ceil(input.timeoutMs / 10));
  const seconds = Math.max(0.000001, (input.timeoutMs - margin) / 1000);
  // 本机 -p 必须带值。stdin 的 stream-json 模式要求更换输出协议。
  const args = ['-p', input.prompt, '--output-format', 'json', '--mode',
    input.mode === 'read' ? 'plan' : 'accept-edits', '--print-timeout', `${seconds}s`];
  // 续会话时把本次工作目录加进工作区：每次写派遣都是新 worktree，原会话只认它当初的目录
  if (input.resumeSessionId) args.push('--add-dir', input.cwd, '--conversation', input.resumeSessionId);
  const proc = await runCli('agy', opts, [...args, ...(opts.extraArgs ?? [])], { ...input, prompt: '' });
  const event = parseObject(proc.stdout);
  if (event) input.onEvent?.({ type: 'result', raw: event });
  // agy 自己先到时，会以退出码 3 和 print timeout 诊断收尾。
  if (proc.exitCode === 3 && /print timeout/i.test(proc.stderr)) proc.timedOut = true;
  const diagnostic = typeof event?.error === 'string' ? event.error : 'Invalid agy result';
  return finish(input, proc, event?.status === 'SUCCESS', event?.conversation_id, event?.response, diagnostic);
}
