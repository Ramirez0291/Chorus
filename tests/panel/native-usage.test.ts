import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import * as cli from '../../src/adapters/process.js';
import { NativeUsage } from '../../src/panel/native-usage.js';
import { parseAgyUsageEnvelope, parseClaudeOAuthUsage, ProviderQuotas } from '../../src/panel/provider-quotas.js';

const line = (value: unknown) => JSON.stringify(value) + '\n';

describe('原生会话用量', () => {
  it('增量读取 Codex，合并 Claude 消息块和 Antigravity 快照，保留模型与 effort', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'chorus-usage-'));
    try {
      const sources = {
        codex: [path.join(root, 'codex')],
        claude: [path.join(root, 'claude')],
        agy: [path.join(root, 'brain')],
      };
      const codex = path.join(sources.codex[0]!, 'rollout.jsonl');
      const claude = path.join(sources.claude[0]!, 'conversation.jsonl');
      const logs = path.join(sources.agy[0]!, 'agy-session', '.system_generated', 'logs');
      const chunkDir = path.join(logs, 'chunks', 'transcript');
      for (const dir of [...sources.codex, ...sources.claude, chunkDir]) mkdirSync(dir, { recursive: true });
      const now = new Date();
      now.setHours(12, 30, 0, 0);
      const at = new Date(+now - 1000).toISOString();
      const earlier = new Date(+now - 11 * 60_000).toISOString();
      const codexCount = (total: number, input: number, output: number) => ({
        type: 'event_msg', timestamp: at,
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { total_tokens: total },
            last_token_usage: { input_tokens: input, cached_input_tokens: 10, output_tokens: output },
          },
          rate_limits: { primary: { used_percent: 25, window_minutes: 300, resets_at: Math.floor(+now / 1000) + 900 } },
        },
      });
      writeFileSync(codex, line({ type: 'session_meta', timestamp: earlier, payload: { cwd: 'C:\\work' } }) +
        line({ type: 'turn_context', timestamp: at, payload: { model: 'codex-test', effort: 'medium', cwd: 'C:\\work\\sample' } }) +
        line({ type: 'event_msg', timestamp: at, payload: { type: 'user_message', message: '  Check the\n config  ' } }) +
        line({ type: 'event_msg', timestamp: at, payload: { type: 'user_message', message: 'Later prompt' } }) +
        line(codexCount(30, 25, 5)) + line(codexCount(30, 25, 5)));
      const assistant = (output: number) => ({
        type: 'assistant', timestamp: earlier, perTurnEffort: 'high',
        message: { id: 'msg-1', model: 'claude-test', usage: { input_tokens: 5, cache_creation_input_tokens: 7, cache_read_input_tokens: 9, output_tokens: output } },
      });
      writeFileSync(claude, line({ type: 'user', timestamp: earlier, cwd: '/work/claude', message: { content: '<command-name>/clear</command-name>' } }) +
        line({ type: 'user', timestamp: earlier, message: { content: [
          { type: 'tool_result', content: 'ignore this tool result' },
          { type: 'text', text: '<system-reminder>ignore this note</system-reminder>\n  Review the   quotas  ' },
        ] } }) + line(assistant(2)) + line(assistant(4)));
      const step = line({ step_index: 1, created_at: at, model: 'agy-test', input_tokens: 10, cache_read_tokens: 5, output_tokens: 3 });
      writeFileSync(path.join(logs, 'transcript.jsonl'), step);
      writeFileSync(path.join(chunkDir, '00000001.jsonl'),
        line({ created_at: earlier, role: 'user', workspace: '/work/agy', content: '  Find the\n quota  ' }) + step);
      writeFileSync(path.join(chunkDir, '00000002.jsonl'),
        line({ step_index: 2, created_at: now.toISOString(), model: 'agy-new', input_tokens: 2, output_tokens: 1 }));

      const source = new NativeUsage(sources, 0);
      await source.refresh();
      const all = source.report(now, 1);
      expect(all.total).toEqual({ requests: 4, inputTokens: 63, cachedInputTokens: 24, outputTokens: 13 });
      expect(all.quotas[0]).toMatchObject({ vendor: 'codex', usedPercent: 25, minutes: 300 });
      expect(source.report(now, 2).daily.at(-1)?.byVendor).toEqual({ codex: 30, claude: 25, agy: 21 });
      expect(all.daily.reduce((sum, period) => ({
        codex: sum.codex + period.byVendor.codex,
        claude: sum.claude + period.byVendor.claude,
        agy: sum.agy + period.byVendor.agy,
      }), { codex: 0, claude: 0, agy: 0 })).toEqual({ codex: 30, claude: 25, agy: 21 });
      expect(all.daily.find(period => period.requests === 0)?.byVendor).toEqual({ codex: 0, claude: 0, agy: 0 });
      expect(all.sessions.map(session => session.id)).toEqual(['agy:agy-session', 'codex:rollout', 'claude:conversation']);
      expect(all.sessions[0]).toMatchObject({
        cwd: '/work/agy', workspace: 'agy', title: 'Find the quota', model: 'agy-new', active: true,
        startedAt: Date.parse(earlier), lastAt: +now, requests: 2, inputTokens: 17, cachedInputTokens: 5, outputTokens: 4,
      });
      expect(all.sessions[1]).toMatchObject({ cwd: 'C:\\work\\sample', workspace: 'sample', title: 'Check the config', active: true });
      expect(all.sessions[2]).toMatchObject({ cwd: '/work/claude', workspace: 'claude', title: 'Review the quotas', active: false });
      expect(all.recent.find((record) => record.vendor === 'codex')).toMatchObject({ model: 'codex-test', workspace: 'sample', effort: 'medium' });
      expect(all.models.find((model) => model.vendor === 'claude')).toMatchObject({ effort: 'high', outputTokens: 4 });

      const next = line(codexCount(50, 18, 2));
      appendFileSync(codex, next.slice(0, -4));
      await source.refresh();
      expect(source.report(now, 1, 'codex').total.requests).toBe(1);
      appendFileSync(codex, next.slice(-4));
      await source.refresh();
      const filtered = source.report(now, 1, 'codex');
      expect(filtered.total).toMatchObject({ requests: 2, inputTokens: 43, outputTokens: 7 });
      expect(filtered.sessions).toHaveLength(1);
      expect(filtered.daily.find(period => period.requests > 0)?.byVendor).toEqual({ codex: 50, claude: 0, agy: 0 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('discovers prompt-only sessions and caps and sorts them within the requested window', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'chorus-usage-'));
    try {
      const now = new Date();
      for (let i = 0; i < 41; i++) {
        const timestamp = new Date(+now - i * 1000).toISOString();
        writeFileSync(path.join(root, `session-${i}.jsonl`), line({
          type: 'response_item', timestamp, payload: { role: 'user', content: [{ type: 'input_text', text: 'x'.repeat(20_000) }] },
        }));
      }
      writeFileSync(path.join(root, 'old.jsonl'), line({ type: 'event_msg', timestamp: new Date(+now - 25 * 3_600_000).toISOString() }));
      const source = new NativeUsage({ codex: [root], claude: [], agy: [] });
      await source.refresh();
      const { sessions } = source.report(now, 1);
      expect(sessions.map(s => s.session)).toEqual(Array.from({ length: 40 }, (_, i) => `session-${i}`));
      expect(sessions[0]).toMatchObject({ title: 'x'.repeat(120), requests: 0, startedAt: +now, lastAt: +now, active: true });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('provider quotas', () => {
  const now = Date.parse('2026-12-10T15:00:00Z');
  const reset = '2026-12-10T17:10:13Z';
  const agy = { status: 'SUCCESS', command: { name: 'usage', data: { groups: [{ name: 'Gemini Models', buckets: [
    { id: 'gemini-5h', window: '5h', remaining_fraction: 0.963, reset_time: reset },
    { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.764 },
    { id: 'disabled', remaining_fraction: 0, disabled: true },
    { id: 'bad', remaining_fraction: '0.5' },
    { id: 'custom', remaining_fraction: 1.1, reset_time: 'invalid' },
    { id: 'tied-5h', window: '5h', remaining_fraction: 0.764 },
    { id: 'exhausted', remaining_fraction: -0.1 },
  ] }] } } };

  it('parses, clamps and sorts Antigravity windows', () => {
    const windows = parseAgyUsageEnvelope(agy, now);
    expect(windows.map(w => [w.key, w.usedPercent, w.minutes])).toEqual([
      ['agy:exhausted', 100, 0], ['agy:tied-5h', 23.6, 300], ['agy:gemini-weekly', 23.6, 10080],
      ['agy:gemini-5h', 3.7, 300], ['agy:custom', 0, 0],
    ]);
    expect(windows[3]).toMatchObject({ vendor: 'agy', label: 'Gemini Models', resetsAt: new Date(reset).toISOString(), reportedAt: now });
    expect(windows[4]!.resetsAt).toBe('');
    expect(parseAgyUsageEnvelope({ ...agy, status: 'ERROR' }, now)).toEqual([]);
    expect(parseAgyUsageEnvelope(null, now)).toEqual([]);
  });

  it('parses standard and optional Claude windows with ISO and epoch resets', () => {
    const windows = parseClaudeOAuthUsage({
      five_hour: { utilization: 0, resets_at: reset },
      seven_day: { used_percentage: 100, resets_at: Date.parse(reset) / 1000 },
      seven_day_sonnet: { utilization: 22.5, resets_at: Date.parse(reset) },
      seven_day_opus: { utilization: 101 },
      fable_weekly: { utilization: '33', used_percentage: 33, resets_at: 0 },
    }, now);
    expect(windows.map(w => [w.key, w.usedPercent, w.minutes])).toEqual([
      ['claude:five_hour', 0, 300], ['claude:seven_day', 100, 10080],
      ['claude:seven_day_sonnet', 22.5, 10080], ['claude:fable_weekly', 33, 10080],
    ]);
    for (const w of windows.slice(0, 3)) expect(w).toMatchObject({ vendor: 'claude', resetsAt: new Date(reset).toISOString(), reportedAt: now });
    expect(windows[3]!.resetsAt).toBe('');
    expect(parseClaudeOAuthUsage([], now)).toEqual([]);
  });

  it('shares a refresh in flight, honors the TTL and force, and keeps credentials out of snapshots', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'chorus-quotas-'));
    const resolveBin = vi.spyOn(cli, 'resolveBin').mockReturnValue('agy-test');
    const run = vi.spyOn(cli, 'runProcess').mockResolvedValue({
      exitCode: 0, stdout: JSON.stringify(agy), stderr: '', timedOut: false, interrupted: false, pid: 123, spawnError: null,
    });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    const request = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ five_hour: { utilization: 25 } }));
    vi.stubGlobal('fetch', request);
    vi.stubEnv('CLAUDE_CONFIG_DIR', root);
    try {
      const token = 'fake-oauth-token';
      writeFileSync(path.join(root, '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: token, subscriptionType: 'max' } }));
      await new ProviderQuotas().refresh(true);
      expect(request).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
      const quotas = new ProviderQuotas({ disableLiveProbes: false });
      expect(quotas.getSummary([]).map(p => p.status)).toEqual(['unavailable', 'loading', 'loading']);
      const first = quotas.refresh();
      expect(quotas.refresh(true)).toBe(first);
      await first;
      expect(quotas.getSummary([])).toMatchObject([
        { vendor: 'codex', status: 'unavailable', note: '等待 Codex 会话上报' },
        { vendor: 'claude', status: 'ok', plan: 'max', updatedAt: now },
        { vendor: 'agy', status: 'ok', updatedAt: now },
      ]);
      expect(JSON.stringify(quotas.getSummary([]))).not.toContain(token);
      expect(request).toHaveBeenCalledWith('https://api.anthropic.com/api/oauth/usage', expect.objectContaining({
        headers: { Authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20', 'User-Agent': 'claude-code/2.1.0' },
        signal: expect.any(AbortSignal),
      }));
      expect(run).toHaveBeenCalledWith(expect.objectContaining({
        args: ['-p', '/usage', '--output-format', 'json', '--print-timeout', '20s'],
        env: expect.objectContaining({ AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }), timeoutMs: 25_000, allowWindowsCmd: true,
      }));
      clock.mockReturnValue(now + 3 * 60_000 - 1);
      await quotas.refresh();
      expect(request).toHaveBeenCalledTimes(1);
      clock.mockReturnValue(now + 3 * 60_000);
      await quotas.refresh();
      expect(request).toHaveBeenCalledTimes(2);
      request.mockResolvedValueOnce(new Response(null, { status: 429 }));
      await quotas.refresh(true);
      expect(quotas.getSummary([])[1]).toMatchObject({ status: 'unavailable', note: '暂时无法获取 Claude 额度', windows: [] });
      rmSync(path.join(root, '.credentials.json'));
      await quotas.refresh(true);
      expect(quotas.getSummary([])[1]).toMatchObject({ status: 'unavailable', note: '未检测到 Claude Code 登录', windows: [] });
      expect(request).toHaveBeenCalledTimes(3);
      expect(run).toHaveBeenCalledTimes(4);
    } finally {
      resolveBin.mockRestore();
      run.mockRestore();
      clock.mockRestore();
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
