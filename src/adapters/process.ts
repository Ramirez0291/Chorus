import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { statSync } from 'node:fs';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { apiKeys, workerEnv } from '../core/proc.js';
import type { AdapterOptions, AdapterRunInput, AdapterRunResult, TokenUsage, Vendor } from '../core/types.js';

export interface CliAdapterOptions extends AdapterOptions {
  binArgs?: string[];
}

interface ProcessInput {
  bin: string;
  args: string[];
  cwd?: string;
  stdin?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  allowWindowsCmd?: boolean;
  onSpawn?: (pid: number) => void;
  onStdoutLine?: (line: string) => void;
}

export interface ProcessResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  interrupted: boolean;
  pid: number | null;
  spawnError: Error | null;
}

// 部分 Windows 环境禁用 WMI，taskkill /T 会拒绝访问。性能计数器也记录父 PID。
// 先停止已知父进程，再扫描它们留下的子进程，直到没有下一代。
const stopDescendants = `
$ErrorActionPreference = 'Stop'
$current = @{ ([int]$env:CHORUS_STOP_PID) = [long]$env:CHORUS_START_TICKS }
$category = New-Object System.Diagnostics.PerformanceCounterCategory('Process')
while ($current.Count) {
  $until = @{}
  foreach ($id in @($current.Keys)) {
    $until[$id] = [DateTime]::UtcNow.ToFileTimeUtc()
    $target = Get-Process -Id $id -ErrorAction SilentlyContinue
    if ($target) {
      try {
        $born = $target.StartTime.ToUniversalTime().ToFileTimeUtc()
        # PID 可复用。首层用 spawn 的时间窗口，后续层用快照里的精确创建时间。
        $matches = $born -eq $current[$id]
        if ($id -eq [int]$env:CHORUS_STOP_PID) {
          $matches = $born -ge $current[$id] -and $born -le [long]$env:CHORUS_STARTED_BY_TICKS
        }
        if ($matches) {
          $current[$id] = $born
          $target.Kill()
          $target.WaitForExit()
          $until[$id] = $target.ExitTime.ToUniversalTime().ToFileTimeUtc()
        } else { $until[$id] = $born }
      }
      catch { if (-not $target.HasExited) { throw } }
      finally { $target.Dispose() }
    }
  }
  $rows = $category.ReadCategory()
  $ids = $rows['ID Process']
  $parents = $rows['Creating Process ID']
  $starts = $rows['Elapsed Time']
  if (-not $ids -or -not $parents -or -not $starts) { throw 'Process counters unavailable' }
  $next = @{}
  foreach ($entry in $parents.Values) {
    $parent = [int]$entry.RawValue
    if (-not $current.ContainsKey($parent)) { continue }
    $born = $starts[$entry.InstanceName].RawValue
    if ($born -ge $current[$parent] -and $born -le $until[$parent]) {
      $next[[int]$ids[$entry.InstanceName].RawValue] = $born
    }
  }
  $current = $next
}
`;

function windowsTicks(ms: number): string {
  // FILETIME 从 1601 年起算，单位为 100 纳秒。
  return ((BigInt(ms) + 11644473600000n) * 10000n).toString();
}

async function killTree(pid: number, launched: number, startedBy: number): Promise<void> {
  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
    return;
  }

  const system32 = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
  const taskkill = join(system32, 'taskkill.exe');
  const killed = await new Promise<boolean>(resolve => {
    const killer = spawn(taskkill, ['/PID', String(pid), '/T', '/F'], {
      shell: false, windowsHide: true, stdio: 'ignore',
    });
    killer.once('error', () => resolve(false));
    killer.once('close', code => resolve(code === 0));
  });
  if (killed) return;
  // PowerShell 7 uses .NET's process-tree API, which does not need WMI or
  // access to system performance counters. Only act on this launch of the PID.
  const pwsh = resolveBin('pwsh');
  if (pwsh) {
    const result = await runProcess({
      bin: pwsh,
      args: ['-NoProfile', '-NonInteractive', '-Command', `
        $ErrorActionPreference = 'Stop'
        $target = Get-Process -Id ([int]$env:CHORUS_STOP_PID) -ErrorAction Stop
        try {
          $born = $target.StartTime.ToUniversalTime().ToFileTimeUtc()
          if ($born -lt [long]$env:CHORUS_START_TICKS -or $born -gt [long]$env:CHORUS_STARTED_BY_TICKS) { exit 2 }
          $target.Kill($true)
          $target.WaitForExit()
        } finally { $target.Dispose() }
      `],
      env: { ...process.env, CHORUS_STOP_PID: String(pid),
        CHORUS_START_TICKS: windowsTicks(launched), CHORUS_STARTED_BY_TICKS: windowsTicks(startedBy) },
    });
    if (!result.spawnError && result.exitCode === 0) return;
  }
  const fallback = await runProcess({
    bin: join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    args: ['-NoProfile', '-NonInteractive', '-Command', stopDescendants],
    env: { ...process.env, CHORUS_STOP_PID: String(pid),
      CHORUS_START_TICKS: windowsTicks(launched), CHORUS_STARTED_BY_TICKS: windowsTicks(startedBy) },
  });
  if (fallback.spawnError) throw fallback.spawnError;
  if (fallback.exitCode !== 0) throw new Error(fallback.stderr.trim() || 'Cannot terminate process tree');
}

// 只在 PATH 里找可执行文件，返回绝对路径；找不到返回 null。
// Windows 上按裸名 spawn 时 libuv 会先搜子进程的 cwd，而 cwd 常常是待处理的仓库或 worktree：
// 仓库里放一个 git.exe、codex.exe 就会被执行（2026-12-09 Codex 安全审查指出）。
// 按子进程实际要用的环境找：调用方给了专用 PATH 就用它的（Windows 上环境变量名不分大小写）。
// POSIX 上还要有执行权限，排在前面的不可执行同名文件不能挡住后面的程序（2026-12-09 Codex 复查指出）。
export function resolveBin(name: string, env: NodeJS.ProcessEnv = process.env, allowWindowsCmd = false): string | null {
  if (isAbsolute(name)) return name;
  if (name.includes('/') || name.includes('\\')) return resolve(name);
  const pathKey = Object.keys(env).find((k) => (process.platform === 'win32' ? k.toUpperCase() === 'PATH' : k === 'PATH'));
  const exts = process.platform === 'win32' ? ['.exe', '.com', ...(allowWindowsCmd ? ['.cmd'] : [])] : [''];
  const lower = name.toLowerCase();
  for (const dir of ((pathKey ? env[pathKey] : '') ?? '').split(delimiter)) {
    // PATH 里的相对目录同样指向 cwd，跳过
    if (!dir || !isAbsolute(dir)) continue;
    for (const ext of exts) {
      const file = join(dir, ext && lower.endsWith(ext) ? name : name + ext);
      try {
        const st = statSync(file);
        if (st.isFile() && (process.platform === 'win32' || (st.mode & 0o111) !== 0)) return file;
      } catch {
        /* 不存在就看下一个 */
      }
    }
  }
  return null;
}

function cliCommand(bin: string, input: ProcessInput) {
  if (process.platform !== 'win32' || !input.allowWindowsCmd || !/\.cmd$/i.test(bin)) {
    return { bin, args: input.args, env: input.env };
  }
  // Batch shims can reparse %* themselves. Only opt in for fixed, simple arguments.
  if (/["\r\n]/.test(bin) || input.args.some(arg => !arg || /[^a-z0-9_./-]/i.test(arg))) {
    throw new Error('Unsafe arguments for a Windows CLI shim');
  }
  return {
    bin: join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe'),
    args: ['/d', '/v:off', '/s', '/c', '""%CHORUS_CLI_PATH%" %CHORUS_CLI_ARGS%"'],
    env: { ...(input.env ?? process.env), CHORUS_CLI_PATH: bin, CHORUS_CLI_ARGS: input.args.join(' ') },
    windowsVerbatimArguments: true,
  };
}

export async function runProcess(input: ProcessInput): Promise<ProcessResult> {
  const result: ProcessResult = {
    exitCode: null, stdout: '', stderr: '', timedOut: false,
    interrupted: Boolean(input.signal?.aborted), pid: null, spawnError: null,
  };
  if (result.interrupted) return result;

  const bin = resolveBin(input.bin, input.env ?? process.env, input.allowWindowsCmd);
  if (!bin) {
    result.spawnError = Object.assign(new Error(`spawn ${input.bin} ENOENT（PATH 里找不到）`), { code: 'ENOENT' });
    return result;
  }
  const launched = Date.now();
  let child: ChildProcessWithoutNullStreams;
  try {
    const command = cliCommand(bin, input);
    child = spawn(command.bin, command.args, {
      cwd: input.cwd, env: command.env, shell: false, windowsHide: true,
      windowsVerbatimArguments: command.windowsVerbatimArguments,
      detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (error) {
    result.spawnError = error as Error;
    return result;
  }

  const startedBy = Date.now() + 1;
  let cleanup: Promise<void> | undefined;
  let failure: Error | undefined;
  function stop(reason: 'timedOut' | 'interrupted') {
    if (result.timedOut || result.interrupted) return;
    result[reason] = true;
    if (child.pid !== undefined) {
      cleanup = killTree(child.pid, launched, startedBy).catch(error => {
        failure = error;
        child.kill('SIGKILL');
      });
    }
  }
  function notify<T>(callback: ((value: T) => void) | undefined, value: T) {
    if (!callback || failure) return;
    try {
      callback(value);
    } catch (error) {
      failure = error as Error;
      stop('interrupted');
    }
  }
  const abort = () => stop('interrupted');
  input.signal?.addEventListener('abort', abort, { once: true });
  const timer = input.timeoutMs === undefined ? undefined : setTimeout(() => stop('timedOut'), input.timeoutMs);
  child.once('spawn', () => {
    result.pid = child.pid!;
    notify(input.onSpawn, result.pid);
  });
  child.once('error', error => { result.spawnError = error; });
  let pending = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    result.stdout += chunk;
    if (!input.onStdoutLine) return;
    const lines = (pending + chunk).split('\n');
    pending = lines.pop()!;
    for (const line of lines) notify(input.onStdoutLine, line.replace(/\r$/, ''));
  });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { result.stderr += chunk; });
  child.stdout.once('end', () => {
    if (pending) notify(input.onStdoutLine, pending.replace(/\r$/, ''));
  });
  // CLI 提前退出时可能还没读完 stdin。保留它自己的退出码和诊断。
  child.stdin.on('error', (error: NodeJS.ErrnoException) => {
    if (error.code !== 'EPIPE' && error.code !== 'EOF' && !result.spawnError) result.stderr += error.message;
  });
  child.stdin.end(input.stdin);
  const code = await new Promise<number | null>(resolve => child.once('close', resolve));
  clearTimeout(timer);
  input.signal?.removeEventListener('abort', abort);
  await cleanup;
  if (failure) throw failure;
  result.exitCode = result.spawnError ? null : code;
  return result;
}

export function runCli(vendor: Vendor, opts: CliAdapterOptions, args: string[], input?: AdapterRunInput,
  onStdoutLine?: (line: string) => void): Promise<ProcessResult> {
  // 额外参数也要守住权限和计费约束。
  const overrides = [...(opts.binArgs ?? []), ...(opts.extraArgs ?? [])];
  if (overrides.some(arg => /--(?:dangerously-|allow-dangerously-|yolo(?:=|$))|danger-full-access|bypassPermissions/i.test(arg))) {
    throw new Error('Permission bypass options are not supported');
  }
  if (apiKeys(opts.env ?? {}).length) {
    throw new Error('API key overrides are not supported');
  }
  return runProcess({
    bin: opts.bin ?? vendor, args: [...(opts.binArgs ?? []), ...args],
    cwd: input?.cwd, stdin: input?.prompt, timeoutMs: input?.timeoutMs ?? 5000,
    signal: input?.signal, env: workerEnv({ ...process.env, ...opts.env }), onSpawn: input?.onSpawn, onStdoutLine,
  });
}

export function parseObject(text: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

const NO_KEYS = '环境变量里的 *_API_KEY 不会传给 worker，免得从订阅切到按量计费。';
const CLI: Record<Vendor, string> = { codex: 'Codex（codex login）', claude: 'Claude Code（claude auth login）', agy: 'Antigravity CLI（agy）' };

/** 没登录时该怎么办。平时靠环境变量里的 key，在自己终端里是好好的，得告诉他差在哪 */
export const signIn = (vendor: Vendor): string => `请先在运行 Chorus 的账户中登录 ${CLI[vendor]}，然后重试。${NO_KEYS}`;

/** CLI 说自己没登录或缺 key，就在原话后面补上该怎么办 */
export function withAdvice(vendor: Vendor, reason: string): string {
  if (/not logged in|missing bearer/i.test(reason)) return `${reason.trimEnd()}\n${signIn(vendor)}`;
  // Codex 接第三方接口时用 env_key 指定变量名，和订阅无关，给条出路
  if (/missing environment variable\W+\w*_API_KEY\b/i.test(reason)) {
    return `${reason.trimEnd()}\n${NO_KEYS}接第三方接口要用的，换个不以 _API_KEY 结尾的变量名，再改 Codex 配置里的 env_key。`;
  }
  return reason;
}

export function finish(input: AdapterRunInput, proc: ProcessResult, valid: boolean,
  id: unknown, reply: unknown, diagnostic = '', usage: TokenUsage | null = null): AdapterRunResult {
  let outcome: AdapterRunResult['outcome'] = 'failed';
  // 空回复不算完成：2026-12-09 实测 agy 的工具在无头模式被拒后，会以 SUCCESS、退出码 0 和空回复收尾
  const hasReply = typeof reply === 'string' && reply.trim() !== '';
  if (proc.interrupted) outcome = 'interrupted';
  else if (proc.timedOut) outcome = 'timeout';
  else if (proc.spawnError) outcome = 'start_failed';
  else if (proc.exitCode === 0 && valid && typeof id === 'string' && id && hasReply) outcome = 'completed';
  if (outcome === 'failed' && proc.exitCode === 0 && valid && !hasReply) diagnostic = 'worker 正常退出，但没有给出任何回复';
  const nativeSessionId = typeof id === 'string' && id ? id : null;
  const stderr = proc.stderr || proc.spawnError?.message || (outcome === 'failed' ? diagnostic : '');
  return {
    outcome, nativeSessionId, resumed: outcome === 'completed' && !!nativeSessionId && nativeSessionId === input.resumeSessionId,
    finalText: typeof reply === 'string' ? reply : '', exitCode: proc.exitCode,
    stderrTail: stderr.slice(-4000), pid: proc.pid, usage,
  };
}
