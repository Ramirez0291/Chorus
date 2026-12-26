import type { AdapterRunInput } from '../core/types.js';
import { finish, parseObject, runCli, withAdvice, type CliAdapterOptions } from './process.js';
import { claudeUsage } from './usage.js';

export async function runClaude(input: AdapterRunInput, opts: CliAdapterOptions) {
  const args = ['-p', '--output-format', 'json', '--permission-mode', input.mode === 'read' ? 'plan' : 'acceptEdits'];
  if (input.resumeSessionId) args.push('--resume', input.resumeSessionId);
  const proc = await runCli('claude', opts, [...args, ...(opts.extraArgs ?? [])], input);
  const event = parseObject(proc.stdout);
  if (event) input.onEvent?.({ type: 'result', raw: event });
  const valid = event?.is_error === false && (event.terminal_reason === undefined || event.terminal_reason === 'completed');
  const diagnostic = typeof event?.result === 'string' && !valid ? withAdvice('claude', event.result) : 'Invalid Claude result';
  return finish(input, proc, valid, event?.session_id, event?.result, diagnostic, claudeUsage(event));
}
