import path from 'node:path';

// worker 拉起的 Chorus MCP 和钩子要认得出自己不是主窗口，不然会替主窗口收走通知。
// Codex 只把 PATH、HOME 这类固定名单里的变量传给它的 MCP（2026-12-26 查 codex-rs 的 rmcp-client/src/utils.rs），
// CHORUS_WORKER 到不了那里，所以 PATH 末尾也留一份。这个目录写在 node 可执行文件“下面”，
// 谁也建不出来，不会让 worker 多找到什么程序。
const MARK = 'chorus-worker';

/** 给 worker 用的环境：带上记号，别的不动 */
export function workerEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env, CHORUS_WORKER: '1' };
  // Windows 上这个变量常写作 Path，有时两种写法都在
  for (const k of Object.keys(out)) {
    if (k.toUpperCase() === 'PATH') out[k] = [out[k], path.join(process.execPath, MARK)].filter(Boolean).join(path.delimiter);
  }
  return out;
}

/** 这个进程是某个 worker 拉起来的，不是主窗口 */
export function insideWorker(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.CHORUS_WORKER) || (env.PATH ?? '').split(path.delimiter).some((d) => path.basename(d) === MARK);
}

/** 真人坐在终端前。Agent 的 shell 没有 TTY，要本人亲手做的事会在这里被挡住 */
export function atTerminal(): boolean {
  return !insideWorker() && Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

/** 进程还在不在。没权限发信号（EPERM）也算在 */
export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}
