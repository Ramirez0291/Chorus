import { spawn, spawnSync } from 'node:child_process';

export interface GateResult {
  command: string;
  exitCode: number | null;
  passed: boolean;
  timedOut: boolean;
  outputTail: string;
}

function killTree(pid: number): void {
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
  else {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      /* 进程可能已退出 */
    }
  }
}

function runOne(command: string, cwd: string, timeoutMs: number): Promise<GateResult> {
  return new Promise((resolve) => {
    // 门禁命令是用户自己在任务里配置的 shell 命令（如 npm test），所以这里走 shell
    const child = spawn(command, { cwd, shell: true, detached: process.platform !== 'win32', windowsHide: true });
    let out = '';
    const keep = (buf: Buffer) => {
      out = (out + buf.toString('utf8')).slice(-8000);
    };
    child.stdout?.on('data', keep);
    child.stderr?.on('data', keep);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) killTree(child.pid);
    }, timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ command, exitCode: null, passed: false, timedOut: false, outputTail: String(err) });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ command, exitCode: code, passed: code === 0 && !timedOut, timedOut, outputTail: out.slice(-2000) });
    });
  });
}

// 硬门禁：按顺序跑，遇到第一个不过的就停（退出码非 0 即拦截）
export async function runGates(commands: string[], cwd: string, timeoutMs = 10 * 60_000): Promise<GateResult[]> {
  const results: GateResult[] = [];
  for (const cmd of commands) {
    const r = await runOne(cmd, cwd, timeoutMs);
    results.push(r);
    if (!r.passed) break;
  }
  return results;
}
