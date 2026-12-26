// 真进程：后台 runner、命令行、等待命令都是真的，只有 codex / claude 是假的。
// Windows 上造不出不带 .cmd 的假命令，这一份只在 POSIX 上跑；接力规则本身在 tests/unit/relay.test.ts。
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { ChorusStore } from '../../src/core/store.js';
import { planWorkflow, workflowStatus } from '../../src/core/workflow.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');
let home: string;

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), 'chorus-relay-process-'));
  for (const v of ['codex', 'claude']) {
    writeFileSync(path.join(home, v), `#!/bin/sh\nexec "${process.execPath}" "${path.join(here, 'fake-worker.mjs')}" ${v} "$@"\n`, { mode: 0o755 });
  }
});
afterEach(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));

const cli = (...args: string[]) =>
  promisify(execFile)(process.execPath, ['--import', 'tsx', path.join(root, 'src', 'cli', 'index.ts'), ...args, '--home', home], {
    cwd: root,
    env: { ...process.env, PATH: `${home}${path.delimiter}${process.env.PATH}`, FAKE_LOG: path.join(home, 'workers.jsonl') },
  });

it.skipIf(process.platform === 'win32')('只发一条启动命令：同事互相问答，汇总自己开工，写入步骤停下来等人', async () => {
  const store = ChorusStore.open({ home });
  try {
    planWorkflow(store, 'claude', { workflow_id: 'shop', title: '结账页', goal: '窄屏显示价格', repo_path: home, steps: [
      { id: 'api', role: '接口', vendor: 'codex', goal: '看接口' },
      { id: 'ui', role: '界面', vendor: 'claude', goal: '看界面' },
      { id: 'review', role: '评审', vendor: 'codex', goal: '汇总', after: ['api', 'ui'] },
      { id: 'ship', role: '改代码', vendor: 'codex', goal: '改', mode: 'write', after: ['review'] },
    ] });
    await cli('workflow', 'run', 'shop', 'api', 'ui');
    const { stdout } = await cli('wait', 'shop', '--timeout', '45s');
    expect(stdout).toContain('ship 就绪，还没启动');

    const runs = readFileSync(path.join(home, 'workers.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { who: string; resumed: boolean; worker: string; summary: string });
    const by = (who: string) => runs.filter((r) => r.who === who).map((r) => [r.resumed, r.summary]);
    expect(by('界面')).toEqual([[false, '卡在金额格式'], [true, '按「整数分」改好了']]);
    // 开工晚的话，第一趟就顺手答了，不用再叫醒一次：只看最后答的是什么
    expect(by('接口').at(-1)).toEqual([expect.any(Boolean), '整数分']);
    expect(by('评审')).toEqual([[false, '评审做完了']]);
    expect(runs.at(-1)!.who).toBe('评审');
    expect(runs.every((r) => r.worker === '1')).toBe(true);
    expect(workflowStatus(store, 'shop').steps.map((s) => s.state)).toEqual(['succeeded', 'succeeded', 'succeeded', 'ready']);
  } finally {
    store.close();
  }
}, 90_000);
