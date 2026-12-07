import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { join } from 'node:path';
import type { AdapterOptions, AdapterRunInput, AdapterRunResult, Vendor } from '../core/types.js';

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
  onSpawn?: (pid: number) => void;
  onStdoutLine?: (line: string) => void;
}

interface ProcessResult {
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
  const fallback = await runProcess({
    bin: join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    args: ['-NoProfile', '-NonInteractive', '-Command', stopDescendants],
    env: { ...process.env, CHORUS_STOP_PID: String(pid),
      CHORUS_START_TICKS: windowsTicks(launched), CHORUS_STARTED_BY_TICKS: windowsTicks(startedBy) },
  });
  if (fallback.spawnError) throw fallback.spawnError;
  if (fallback.exitCode !== 0) throw new Error(fallback.stderr.trim() || 'Cannot terminate process tree');
}

export async function runProcess(input: ProcessInput): Promise<ProcessResult> {
  const result: ProcessResult = {
    exitCode: null, stdout: '', stderr: '', timedOut: false,
    interrupted: Boolean(input.signal?.aborted), pid: null, spawnError: null,
  };
  if (result.interrupted) return result;

  const launched = Date.now();
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn(input.bin, input.args, {
      cwd: input.cwd, env: input.env, shell: false, windowsHide: true,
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
  if (Object.keys(opts.env ?? {}).some(key => /_API_KEY$/i.test(key))) {
    throw new Error('API key overrides are not supported');
  }
  return runProcess({
    bin: opts.bin ?? vendor, args: [...(opts.binArgs ?? []), ...args],
    cwd: input?.cwd, stdin: input?.prompt, timeoutMs: input?.timeoutMs ?? 5000,
    signal: input?.signal, env: { ...process.env, ...opts.env }, onSpawn: input?.onSpawn, onStdoutLine,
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

export function finish(input: AdapterRunInput, proc: ProcessResult, valid: boolean,
  id: unknown, reply: unknown, diagnostic = ''): AdapterRunResult {
  let outcome: AdapterRunResult['outcome'] = 'failed';
  if (proc.interrupted) outcome = 'interrupted';
  else if (proc.timedOut) outcome = 'timeout';
  else if (proc.spawnError) outcome = 'start_failed';
  else if (proc.exitCode === 0 && valid && typeof id === 'string' && id && typeof reply === 'string') outcome = 'completed';
  const nativeSessionId = typeof id === 'string' && id ? id : null;
  const stderr = proc.stderr || proc.spawnError?.message || (outcome === 'failed' ? diagnostic : '');
  return {
    outcome, nativeSessionId, resumed: outcome === 'completed' && !!nativeSessionId && nativeSessionId === input.resumeSessionId,
    finalText: typeof reply === 'string' ? reply : '', exitCode: proc.exitCode,
    stderrTail: stderr.slice(-4000), pid: proc.pid,
  };
}
