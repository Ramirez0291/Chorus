import { spawn } from 'node:child_process';
import { mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ChorusStore } from './core/store.js';
import type { CreateDispatchInput, Dispatch } from './core/types.js';
import type { ExecuteOptions } from './runner.js';

export interface RunSpec extends ExecuteOptions {
  model?: string;
  /** 这次是问模型几对记忆是不是重复：收尾时按这个顺序把看法记回去 */
  tidyPairs?: string[];
}

export function runSpecPath(home: string, dispatchId: number): string {
  return path.join(home, 'runs', `d${dispatchId}.json`);
}

export function readRunSpec(home: string, dispatchId: number): RunSpec {
  return JSON.parse(readFileSync(runSpecPath(home, dispatchId), 'utf8')) as RunSpec;
}

// CLI 入口：dist 下是 cli/index.js，用 tsx 跑源码时是 cli/index.ts
function cliScript(): string {
  const here = fileURLToPath(import.meta.url);
  return path.join(path.dirname(here), 'cli', `index${path.extname(here)}`);
}

// 后台派遣：当前进程只建派遣、写运行参数；真正的运行交给脱离终端的子进程，主窗口不用干等
export function startDetached(
  store: ChorusStore,
  home: string,
  input: CreateDispatchInput,
  spec: RunSpec,
): { dispatch: Dispatch; reused: boolean; runnerPid: number | null } {
  const { dispatch, reused } = store.createDispatch(input);
  if (reused) return { dispatch, reused, runnerPid: null };
  const file = runSpecPath(home, dispatch.dispatchId);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(spec), 'utf8');
  mkdirSync(path.join(home, 'logs'), { recursive: true });
  const fd = openSync(path.join(home, 'logs', `d${dispatch.dispatchId}.runner.log`), 'a');
  const child = spawn(process.execPath, [...process.execArgv, cliScript(), '_run', String(dispatch.dispatchId), '--home', home], {
    detached: true,
    stdio: ['ignore', fd, fd],
    windowsHide: true,
  });
  child.unref();
  store.audit('runner_detached', { taskId: dispatch.taskId, dispatchId: dispatch.dispatchId, detail: { pid: child.pid ?? null } });
  return { dispatch, reused, runnerPid: child.pid ?? null };
}
