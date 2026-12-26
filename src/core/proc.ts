import path from 'node:path';

// worker 拉起的 Chorus MCP 和钩子要认得出自己不是主窗口，不然会替主窗口收走通知。
// Codex 只把 PATH、HOME 这类固定名单里的变量传给它的 MCP（2026-12-26 查 codex-rs 的 rmcp-client/src/utils.rs），
// CHORUS_WORKER 到不了那里，所以 PATH 末尾也留一份。这个目录写在 node 可执行文件“下面”，
// 谁也建不出来，不会让 worker 多找到什么程序。
const MARK = 'chorus-worker';

// 按量计费的 key。Windows 的变量名不分大小写
const API_KEY = /_API_KEY$/i;
export const apiKeys = (env: NodeJS.ProcessEnv): string[] => Object.keys(env).filter((k) => API_KEY.test(k));

/**
 * 给 worker 用的环境：带上记号，去掉所有 *_API_KEY，别的不动。
 * 就算登录着订阅，claude -p 见到 ANTHROPIC_API_KEY、codex exec 见到 CODEX_API_KEY 也会改用它（2026-12-26 实测 2.1.358 和 0.180.0）。
 */
export function workerEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env, CHORUS_WORKER: '1' };
  for (const k of apiKeys(out)) delete out[k];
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

// 各家给自己开的 shell 打的记号。光看 TTY 不够：Codex 能给命令分配伪终端，审批编号它也敲得进去。
// Claude Code 和 Codex 的是实测看到的，其余照 @vercel/detect-agent 的名单（2026-12-26）。
// 桌面应用替用户开终端时会先抹掉它们，名单要和 desktop 的 Services/Terminal.cs 一致
export const AGENT_SHELL = [
  'AI_AGENT',
  'CLAUDECODE',
  'CODEX_THREAD_ID',
  'CODEX_CI',
  'CODEX_SANDBOX',
  'ANTIGRAVITY_AGENT',
  'GEMINI_CLI',
  'CURSOR_AGENT',
  'COPILOT_CLI',
  'OPENCODE',
];

/** 真人坐在自己打开的终端前。要本人亲手做的事都由它把关；防的是 Agent 顺手代劳，存心抹掉记号的拦不住 */
export function atTerminal(env: NodeJS.ProcessEnv = process.env): boolean {
  return !insideWorker(env) && !AGENT_SHELL.some((k) => env[k]) && Boolean(process.stdin.isTTY && process.stdout.isTTY);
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
