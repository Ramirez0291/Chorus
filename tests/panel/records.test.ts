import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { ChorusStore } from '../../src/core/store.js';
import type { Adapter, AdapterRunInput, AdapterRunResult } from '../../src/core/types.js';
import { runDispatch } from '../../src/runner.js';

// runner 给面板留的运行记录：run_finished（交接包、用量、模型、指令）和 write_checked（门禁及其输出、提交）

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const TMP = path.join(ROOT, '.chorus-dev', 'tmp');

let dir: string;
let home: string;
let repo: string;
let store: ChorusStore;

function git(cwd: string, ...args: string[]): void {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr);
}

function adapter(write: (input: AdapterRunInput) => void, extra: Partial<AdapterRunResult> = {}): Adapter {
  return {
    vendor: 'claude',
    capabilities: { observable: false, askable: false, approvable: false, interruptible: true, resumable: true },
    isAvailable: async () => true,
    async run(input) {
      write(input);
      return {
        outcome: 'completed',
        nativeSessionId: 'sess-1',
        resumed: false,
        finalText: '<chorus-report>{"status":"done","summary":"改好了","needs_approval":[{"action":"装依赖","scope":"worktree"}]}</chorus-report>',
        exitCode: 0,
        stderrTail: '',
        pid: 1,
        usage: { inputTokens: 1200, cachedInputTokens: 800, outputTokens: 90, costUsd: 0.0031 },
        ...extra,
      };
    },
  };
}

beforeEach(() => {
  mkdirSync(TMP, { recursive: true });
  dir = mkdtempSync(path.join(TMP, 'records-'));
  home = path.join(dir, 'home');
  repo = path.join(dir, 'repo');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'chorus-test');
  git(repo, 'config', 'user.email', 'chorus-test@example.invalid');
  writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');
  store = ChorusStore.open({ home });
});

afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

it('写派遣留下 run_finished 和 write_checked；审批有效期取设置里的值', async () => {
  const task = store.createTask({ title: 't', goal: 'g', repoPath: repo, gates: ['node -e "console.log(\'gate says hi\')"'] });
  const r = await runDispatch(
    store,
    { taskId: task.taskId, vendor: 'claude', mode: 'write', instruction: '把 a 改成 b', model: 'claude-sonnet-5-5', approvalTtlMinutes: 15 },
    { adapterFor: () => adapter((input) => writeFileSync(path.join(input.cwd, 'a.txt'), 'b\n')), home },
  );
  expect(r.dispatch.status).toBe('succeeded');
  const id = r.dispatch.dispatchId;
  const run = store.auditLog({ taskId: task.taskId, event: 'run_finished' })[0]!.detail as Record<string, unknown>;
  expect(run).toMatchObject({
    outcome: 'completed',
    handoff: { mode: 'fresh' },
    resumed: false,
    usage: { inputTokens: 1200, cachedInputTokens: 800, outputTokens: 90, costUsd: 0.0031 },
    model: 'claude-sonnet-5-5',
    instruction: '把 a 改成 b',
  });
  const write = store.auditLog({ taskId: task.taskId, event: 'write_checked' })[0]!.detail as Record<string, unknown>;
  expect(write).toMatchObject({ branch: `chorus/${task.taskId}/d${id}`, filesChanged: 1 });
  expect((write.gates as { passed: boolean; output: string }[])[0]).toMatchObject({ passed: true });
  expect((write.gates as { output: string }[])[0]!.output).toContain('gate says hi');
  expect(typeof write.commit).toBe('string');
  const approval = store.listApprovals({ taskId: task.taskId })[0]!;
  expect(Date.parse(approval.expiresAt) - Date.parse(approval.createdAt)).toBe(15 * 60_000);
});

it('worker 正常退出但回复为空：算失败，不再记成成功', async () => {
  const task = store.createTask({ title: 't', goal: 'g', repoPath: repo });
  const r = await runDispatch(store, { taskId: task.taskId, vendor: 'claude', mode: 'read' }, {
    adapterFor: () => adapter(() => {}, { outcome: 'failed', finalText: '', stderrTail: 'worker 正常退出，但没有给出任何回复' }),
    home,
  });
  expect(r.dispatch.status).toBe('failed');
  expect(r.dispatch.error).toContain('没有给出任何回复');
});
