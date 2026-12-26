// chorus changes：排版、参数检查、拉取远端
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { main } from '../../src/cli/index.js';
import { changesText } from '../../src/flow/changes-text.js';
import type { FlowChangeCell, FlowChangeFile, FlowChangeLine, ProjectChanges } from '../../src/flow/types.js';
import { MIN, cleanUp, git, repository } from './repository.js';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  cleanUp();
});

const NOW = Date.parse('2026-12-26T12:00:00Z');
const line = (id: string, extra: Partial<FlowChangeLine>): FlowChangeLine => ({ id, kind: 'branch', name: id, directory: null, isMain: false, headSha: 'a'.repeat(40),
  commits: 0, uncommitted: 0, lastAt: NOW - 5 * MIN, files: 0, insertions: 0, deletions: 0, writers: [], ...extra });
const cell = (lineId: string, extra: Partial<FlowChangeCell> = {}): FlowChangeCell => ({ lineId, change: 'modified', insertions: 3, deletions: 1, uncommitted: false, at: NOW, writers: [], ...extra });
const file = (name: string, cells: FlowChangeCell[], extra: Partial<FlowChangeFile> = {}): FlowChangeFile => ({ path: name, cells, verdict: null, overlaps: [], ...extra });
const sample = (extra: Partial<ProjectChanges> = {}): ProjectChanges => ({
  schemaVersion: 1, generatedAt: new Date(NOW).toISOString(), project: { projectId: 'shop', name: 'shop', repoRoot: 'D:/shop', isGitRepo: true },
  baseBranch: 'main', days: 14, remotes: ['origin'], fetchedAt: NOW - 130 * MIN,
  lines: [line('home', { kind: 'checkout', name: 'main', directory: 'D:/shop', isMain: true, uncommitted: 3, writers: ['claude:1', 'codex:2'] }),
    line('tree', { kind: 'checkout', name: 'feat/首页', directory: 'D:/shop-home', commits: 2, writers: ['claude:3'] })],
  writers: [{ key: 'claude:1', source: 'session', vendor: 'claude', label: '改下单接口', sessionId: '1', lastAt: NOW - MIN, active: true },
    { key: 'codex:2', source: 'session', vendor: 'codex', label: '查总价', sessionId: '2', lastAt: NOW - 20 * MIN, active: false },
    { key: 'claude:3', source: 'session', vendor: 'claude', label: '重做首页', sessionId: '3', lastAt: NOW - 30 * MIN, active: false }],
  files: [file('src/ui.ts', [cell('home', { uncommitted: true, writers: ['claude:1'] }), cell('tree', { writers: ['claude:3'] })], { verdict: 'conflict', overlaps: [{ lines: ['home', 'tree'], result: 'conflict' }] }),
    file('文档/说明.md', [cell('tree', { writers: ['claude:3'] })], { verdict: 'conflict', overlaps: [{ lines: ['tree', 'base'], result: 'conflict' }] }),
    file('src/api.ts', [cell('home', { uncommitted: true, writers: ['claude:1', 'codex:2'] })], { verdict: 'windows' }),
    file('logo.png', [cell('home', { uncommitted: true, change: 'added', insertions: null, deletions: null })])],
  totalFiles: 4, skipped: [], notes: [], warnings: [], ...extra });

describe('排版', () => {
  it('表格里每处一个数字、每个窗口一个字母，中文也对得齐', () => {
    const text = changesText(sample());
    expect(text).toContain('2 处，4 个文件。2 个合并会冲突，1 个有几个窗口都改过');
    expect(text).toMatch(/1 {2}主目录 {2}main .*3 个没提交 .*a,b/);
    expect(text).toMatch(/2 {2}工作树 {2}feat\/首页 .*2 个提交 .*c +D:\/shop-home/);
    expect(text).toContain('a  Claude  改下单接口（在用）');
    const rows = text.split('\n').filter(row => /^[!~ ] (?:src|logo|文档|文件)/.test(row));
    expect(rows).toEqual([
      '  文件          1           2',
      '! src/ui.ts     +3 -1* a    +3 -1 c  1 和 2 会冲突',
      '! 文档/说明.md              +3 -1 c  2 和 main 会冲突',
      '~ src/api.ts    +3 -1* a,b           a,b 都改过',
      '  logo.png      新增* ?',
    ]);
    expect(text).toContain('? 来源不明');
    expect(text).toContain('远端分支是 2 小时前拉取的');
  });

  it('终端窄就改成每个文件两行；只有一处在改的太多先收起来', () => {
    const narrow = changesText(sample(), { columns: 50 });
    expect(narrow).toContain('! src/ui.ts\n    [1] +3 -1* a   [2] +3 -1 c   1 和 2 会冲突');
    const quiet = Array.from({ length: 45 }, (_, i) => file(`gen/${i}.ts`, [cell('home', { uncommitted: true })]));
    const many = sample({ files: [...sample().files.slice(0, 1), ...quiet], totalFiles: 46 });
    expect(changesText(many)).toContain('另有 15 个文件只有一处在改，加 --all 列出来');
    expect(changesText(many, { all: true }).match(/gen\//g)).toHaveLength(45);
    expect(changesText({ ...many, totalFiles: 700 }, { all: true })).toContain('另有 654 个文件没列');
  });

  it('没有改动但有分支没列时，不说都合完了', () => {
    const text = changesText(sample({ lines: [], files: [], totalFiles: 0, notes: ['old：超过 14 天没动'], skipped: [{ name: 'old', reason: 'stale', commits: null, at: NOW }] }));
    expect(text).toContain('没有。工作目录是干净的，有 1 条分支没列，原因在下面。\n\n没列出来的分支\n  old：超过 14 天没动');
  });

  it('名字里的控制字符不会原样进终端', () => {
    const text = changesText(sample({ lines: [line('home', { name: 'x\x1b[31m\u202eevil' })], files: [file('a\nb.ts', [cell('home')])], totalFiles: 1,
      notes: ['old\x07：超过 14 天没动'], warnings: ['没能读取 \x1b[2J'] }));
    expect(text).not.toMatch(/[\x07\x1b\u202e]/);
    expect(text).toContain('a?b.ts');
    expect(text).toContain('没列出来的分支\n  old?：超过 14 天没动');
  });
});

describe('命令', () => {
  async function run(repo: string, ...args: string[]) {
    // 不去读本机真实的会话记录
    const user = path.join(path.dirname(repo), 'user');
    for (const name of ['USERPROFILE', 'HOME']) vi.stubEnv(name, user);
    const log = vi.spyOn(console, 'log').mockReset().mockImplementation(() => {});
    const code = await main(['changes', '--project', repo, '--home', path.join(path.dirname(repo), 'chorus'), ...args]);
    return { code, out: log.mock.calls.map(call => call.join(' ')).join('\n') };
  }

  it('没有改动时说清楚；目录不对、天数不对、管道里用 --watch 都直接报错', async () => {
    const { root, repo } = repository(['a.ts']);
    const { code, out } = await run(repo);
    expect(code).toBe(0);
    expect(out).toContain('没有。工作目录是干净的，分支也都进了 main。');
    mkdirSync(path.join(root, 'plain'));
    await expect(run(path.join(root, 'plain'))).rejects.toThrow('不在 Git 仓库里');
    await expect(run(path.join(root, 'missing'))).rejects.toThrow('找不到目录');
    await expect(run(repo, '--days', 'x')).rejects.toThrow('--days');
    await expect(run(repo, '--watch')).rejects.toThrow('--watch');
  });

  it('不带 --fetch 不碰远端；带上才拉取，拉不到也照样给出上次的样子', async () => {
    const { root, repo, put, commit } = repository(['a.ts']);
    const cloud = path.join(root, 'cloud');
    git(root, ['clone', '-q', repo, cloud]);
    git(repo, ['remote', 'add', 'origin', cloud]);
    git(cloud, ['switch', '-q', '-c', 'feat/cloud']);
    put(cloud, 'a.ts', { 1: 'x' });
    commit(cloud, 'cloud');
    expect((await run(repo)).out).toContain('没有。');
    const fetched = await run(repo, '--fetch');
    expect(fetched.code).toBe(0);
    expect(fetched.out).toContain('origin/feat/cloud');
    const head = path.join(repo, '.git', 'FETCH_HEAD'), before = new Date(NOW - 180 * MIN);
    utimesSync(head, before, before);
    git(repo, ['remote', 'set-url', 'origin', path.join(root, 'gone')]);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failed = await run(repo, '--fetch', '--json');
    expect(failed.code).toBe(1);
    expect(error.mock.calls.join()).toMatch(/没能拉取远端.*gone/);
    const data = JSON.parse(failed.out) as ProjectChanges;
    expect(data.lines.map(item => item.name)).toEqual(['origin/feat/cloud']);
    // 没拉取成时 Git 会清空 FETCH_HEAD，「上次拉取」不能跟着变成刚刚
    expect(data.fetchedAt).toBe(before.getTime());
    writeFileSync(head, '');
    expect((await run(repo)).out).toContain('远端分支没有拉取记录');
  });

  it('--watch 一直开着，按 Ctrl+C 干净退出', async () => {
    const { repo } = repository(['a.ts']);
    writeFileSync(path.join(repo, 'new.ts'), 'x\n');
    const { isTTY, rows } = process.stdout;
    const clear = vi.spyOn(console, 'clear').mockImplementation(() => {});
    const before = process.listeners('SIGINT');
    Object.assign(process.stdout, { isTTY: true, rows: 10 });
    try {
      const running = run(repo, '--watch');
      await vi.waitFor(() => expect(clear).toHaveBeenCalled(), 20_000);
      const [stop] = process.listeners('SIGINT').filter(listener => !before.includes(listener));
      stop!('SIGINT');
      const { code, out } = await running;
      expect(code).toBe(0);
      expect(out).toContain('还有');
      expect(out.split('\n').length).toBeLessThanOrEqual(10);
    } finally {
      Object.assign(process.stdout, { isTTY, rows });
    }
  });
});
