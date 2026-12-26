import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AGY_HEADLESS_NOTE } from '../../src/adapters/agy.js';
import { createAdapter, listAdapters } from '../../src/adapters/index.js';
import { VENDORS, type AdapterRunInput, type Vendor } from '../../src/core/types.js';

const script = fileURLToPath(new URL('./fake-cli.mjs', import.meta.url));
const tmp = resolve('.chorus-dev/tmp');
const prompt = '请保留引号 " & % !\n第二行';
const badId = '00000000-0000-0000-0000-000000000000';
const ids = {
  codex: '01a250b5-3e08-7363-a0b2-bd1512ece080',
  agy: 'dd84eeae-0b2c-4e36-9cd4-d0625820c0e7',
  claude: '96c05fad-7cee-4fed-89ef-ecfc3cbbe6b3',
};
let dir: string;
let capture: string;
beforeEach(() => {
  mkdirSync(tmp, { recursive: true });
  dir = mkdtempSync(join(tmp, 'adapter-'));
  capture = join(dir, 'capture');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function adapter(vendor: Vendor, mode = '', extraArgs?: string[]) {
  return createAdapter(vendor, {
    bin: process.execPath, binArgs: [script, vendor], extraArgs,
    env: { CHORUS_HOME: dir, CHORUS_FAKE_MODE: mode, CHORUS_FAKE_CAPTURE: capture },
  });
}
function input(overrides?: Partial<AdapterRunInput>): AdapterRunInput {
  return { prompt, cwd: dir, mode: 'read', timeoutMs: 5000, ...overrides };
}
function captured(): { args: string[]; stdin: string; cwd: string; descendant: number; env: string[] } {
  return JSON.parse(readFileSync(capture, 'utf8'));
}
function expectExited(pid: number) {
  expect(() => process.kill(pid, 0)).toThrowError(expect.objectContaining({ code: 'ESRCH' }));
}

it('lists the registered vendors', () => expect(listAdapters()).toEqual(VENDORS));

describe.each(VENDORS)('%s', vendor => {
  it.each(['read', 'write'] as const)('starts a %s session with the requested permissions', async mode => {
    const onEvent = vi.fn();
    const onSpawn = vi.fn();
    const cli = adapter(vendor, '', ['--model', 'some-model']);
    expect(await cli.isAvailable()).toBe(true);
    expect(cli.capabilities).toEqual({
      observable: vendor === 'codex', askable: false, approvable: false, interruptible: true, resumable: true,
    });
    const message = vendor === 'agy' ? prompt : prompt + '长'.repeat(35000);
    const result = await cli.run(input({ mode, onEvent, onSpawn, prompt: message }));
    expect(result).toMatchObject({ outcome: 'completed', nativeSessionId: ids[vendor], resumed: false,
      finalText: vendor === 'agy' ? 'OK\n' : 'OK', exitCode: 0, stderrTail: '' });
    expect(onSpawn).toHaveBeenCalledExactlyOnceWith(result.pid);
    expect(onEvent.mock.calls.map(([event]) => event.type)).toEqual(vendor === 'codex'
      ? ['thread.started', 'item.completed', 'item.completed', 'turn.started', 'item.completed', 'turn.completed']
      : ['result']);
    const { args, stdin, cwd } = captured();
    expect(stdin).toBe(vendor === 'agy' ? '' : message);
    expect(resolve(cwd)).toBe(resolve(dir));
    expect(args.join(' ')).not.toMatch(/danger|yolo|skip-permissions|bypass/i);
    const extra = ['--model', 'some-model'];
    if (vendor === 'codex') expect(args).toEqual(['exec', '--json', '-s', mode === 'read' ? 'read-only' : 'workspace-write', '-C', dir, '--skip-git-repo-check', ...extra, '-']);
    if (vendor === 'claude') expect(args).toEqual(['-p', '--output-format', 'json', '--permission-mode', mode === 'read' ? 'plan' : 'acceptEdits', ...extra]);
    if (vendor === 'agy') {
      const duration = args[args.indexOf('--print-timeout') + 1];
      expect(duration).toMatch(/^[\d.]+s$/);
      expect(parseFloat(duration)).toBeGreaterThan(0);
      expect(parseFloat(duration)).toBeLessThan(5);
      expect(args).toEqual(['-p', AGY_HEADLESS_NOTE + message, '--output-format', 'json', '--mode', mode === 'read' ? 'plan' : 'accept-edits', '--print-timeout', duration, ...extra]);
    }
  });

  it('resumes only when a successful turn returns the requested id', async () => {
    const cli = adapter(vendor);
    const result = await cli.run(input({ resumeSessionId: ids[vendor] }));
    expect(result).toMatchObject({ outcome: 'completed', nativeSessionId: ids[vendor], resumed: true });
    const args = captured().args;
    // 续会话也必须带上本次的沙箱，否则会沿用默认配置的权限
    if (vendor === 'codex') expect(args).toEqual(['exec', 'resume', ids.codex, '-c', 'sandbox_mode="read-only"', '--json', '--skip-git-repo-check', '-']);
    else expect(args.slice(-2)).toEqual([vendor === 'agy' ? '--conversation' : '--resume', ids[vendor]]);
    expect((await cli.run(input({ resumeSessionId: 'different-id' }))).resumed).toBe(false);
  });

  it('preserves the original bad-id diagnostic', async () => {
    const result = await adapter(vendor).run(input({ resumeSessionId: badId }));
    expect(result).toMatchObject({ outcome: 'failed', resumed: false, exitCode: 1 });
    expect(result.stderrTail).toContain(badId);
    expect(result.stderrTail).toMatch(/no rollout found|not found|No conversation found/);
  });

  it('treats a nonzero exit as failure and limits the diagnostic to 4000 characters', async () => {
    const result = await adapter(vendor, 'nonzero').run(input({ resumeSessionId: ids[vendor] }));
    expect(result).toMatchObject({ outcome: 'failed', resumed: false, exitCode: 2 });
    expect(result.stderrTail.length).toBe(4000);
    expect(result.stderrTail.endsWith('original error')).toBe(true);
  });

  it.each(['protocol-error', 'malformed'])('rejects %s on exit zero', async mode => {
    expect(await adapter(vendor, mode).run(input())).toMatchObject({ outcome: 'failed', resumed: false, exitCode: 0 });
  });

  it.each(['timeout', 'interrupted'] as const)('kills the worker and its child before reporting %s', async outcome => {
    const controller = new AbortController();
    const run = adapter(vendor, 'sleep').run(input({
      timeoutMs: outcome === 'timeout' ? 1200 : 4500, signal: controller.signal,
    }));
    if (outcome === 'interrupted') {
      await vi.waitFor(() => expect(existsSync(capture)).toBe(true), { timeout: 2500 });
      controller.abort();
    }
    const result = await run;
    expect(result).toMatchObject({ outcome, resumed: false });
    expectExited(result.pid!);
    expectExited(captured().descendant);
  }, 20000);

  it('reports an unavailable executable without calling onSpawn', async () => {
    const cli = createAdapter(vendor, { bin: join(dir, 'missing-cli') });
    const onSpawn = vi.fn();
    expect(await cli.isAvailable()).toBe(false);
    expect(await cli.run(input({ onSpawn }))).toMatchObject({ outcome: 'start_failed', pid: null,
      exitCode: null, resumed: false, stderrTail: expect.stringContaining('ENOENT') });
    expect(onSpawn).not.toHaveBeenCalled();
  });
});

it('uses the last Codex agent message and flushes a final unterminated line', async () => {
  expect(await adapter('codex', 'early-message').run(input())).toMatchObject({ outcome: 'completed', finalText: 'OK' });
});

it.each(['incomplete', 'error-event'])('rejects a Codex %s stream even with a final message', async mode => {
  expect(await adapter('codex', mode).run(input())).toMatchObject({ outcome: 'failed', finalText: 'OK' });
});

it.each(['--yolo', '--dangerously-skip-permissions', '--dangerously-bypass-approvals-and-sandbox', 'danger-full-access'])(
  'rejects a forbidden extra argument %s before launching the worker', async arg => {
    await expect(adapter('codex', '', [arg]).run(input())).rejects.toThrow('Permission bypass');
    expect(existsSync(capture)).toBe(false);
  },
);

it('recognizes the agy print deadline when the CLI exits before the outer timeout', async () => {
  expect(await adapter('agy', 'print-timeout').run(input())).toMatchObject({ outcome: 'timeout', exitCode: 3 });
});

it('does not launch a worker after cancellation', async () => {
  expect(await adapter('codex').run(input({ signal: AbortSignal.abort() }))).toMatchObject({ outcome: 'interrupted', pid: null });
  expect(existsSync(capture)).toBe(false);
});

it('agy rejects prompts that would overflow the Windows command line', async () => {
  const { createAdapter } = await import('../../src/adapters/index.js');
  const r = await createAdapter('agy', { bin: 'definitely-not-run' }).run({ prompt: 'x'.repeat(30_001), cwd: process.cwd(), mode: 'read', timeoutMs: 1000 });
  expect(r.outcome).toBe('failed');
  expect(r.stderrTail).toContain('30000');
});

it('codex write-mode resume adds the new worktree as a writable root (TOML quoting)', async () => {
  const { tomlString } = await import('../../src/adapters/codex.js');
  // 普通 Windows 路径用单引号字面量，反斜杠原样保留
  expect(tomlString(String.raw`C:\a\d5`)).toBe(String.raw`'C:\a\d5'`);
  // 路径里有单引号时退回双引号，反斜杠要转义
  expect(tomlString(String.raw`C:\o'k`)).toBe(String.raw`"C:\\o'k"`);
});

describe.each(VENDORS)('%s usage and empty replies', vendor => {
  it('treats an exit-0 run with an empty reply as failed', async () => {
    const r = await adapter(vendor, 'empty-reply').run(input());
    expect(r.outcome).toBe('failed');
    expect(r.finalText.trim()).toBe('');
    expect(r.stderrTail).toContain('no output produced');
  });

  it('reports token usage in one shape (input includes cache hits)', async () => {
    const r = await adapter(vendor).run(input());
    const expected = {
      codex: { inputTokens: 20817, cachedInputTokens: 7552, outputTokens: 5, costUsd: null },
      agy: { inputTokens: 23300, cachedInputTokens: 0, outputTokens: 22, costUsd: null },
      claude: { inputTokens: 2 + 24708 + 26145, cachedInputTokens: 26145, outputTokens: 4, costUsd: 0.005205250000000001 },
    }[vendor];
    expect(r.usage).toEqual(expected);
  });
});

describe.each(VENDORS)('%s and API keys', vendor => {
  it('never reaches the worker with a *_API_KEY, whatever its case, and keeps the rest', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'fake');
    vi.stubEnv('Some_Api_Key', 'fake');
    vi.stubEnv('SOME_API_KEY_FILE', 'kept');
    expect(await adapter(vendor).run(input())).toMatchObject({ outcome: 'completed' });
    const names = captured().env;
    expect(names.filter(name => /_API_KEY$/i.test(name))).toEqual([]);
    expect(names).toContain('SOME_API_KEY_FILE');
    // 只是不传给 worker，Chorus 自己和它跑的门禁命令还用得到
    expect(process.env.ANTHROPIC_API_KEY).toBe('fake');
  });

  it('refuses to inject one', async () => {
    const cli = createAdapter(vendor, { bin: process.execPath, binArgs: [script, vendor], env: { OPENAI_API_KEY: 'fake' } });
    await expect(cli.run(input())).rejects.toThrow('API key');
  });

  it('says how to sign in, and that keys in the environment are not passed on', async () => {
    const r = await adapter(vendor, 'signed-out').run(input());
    expect(r).toMatchObject({ outcome: 'failed', exitCode: 1 });
    expect(r.stderrTail).toContain('请先在运行 Chorus 的账户中登录');
    expect(r.stderrTail).toContain('*_API_KEY 不会传给 worker');
    expect(r.stderrTail).not.toContain('one-time');
  });
});

it('puts the reason Codex gives ahead of unrelated stderr chatter', async () => {
  const r = await adapter('codex', 'missing-key').run(input());
  expect(r.outcome).toBe('failed');
  expect(r.stderrTail).toMatch(/^Missing environment variable: `RELAY_API_KEY`\.\n环境变量里的 \*_API_KEY 不会传给 worker.*env_key。\n/);
  expect(r.stderrTail).toMatch(/chatter$/);
  expect(r.stderrTail.length).toBeLessThanOrEqual(4000);
});
