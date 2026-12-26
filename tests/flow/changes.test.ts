import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChangesReader, describeChanges } from '../../src/flow/changes.js';
import type { ChorusData, ChorusDispatch } from '../../src/flow/extractors/chorus.js';
import type { NativeSession } from '../../src/flow/extractors/types.js';
import { ProjectResolver } from '../../src/flow/project-resolver.js';
import type { ProjectChanges } from '../../src/flow/types.js';
import { DAY, MIN, body, cleanUp, git, repository, session } from './repository.js';

afterEach(() => {
  vi.unstubAllEnvs();
  cleanUp();
});

const reader = new ChangesReader();
async function changes(repo: string, sessions: NativeSession[] = [], chorus?: ChorusData, days = 14) {
  const project = await new ProjectResolver().resolve(repo);
  const now = Date.now();
  return describeChanges(await reader.scan(project, days, now), { project, sessions, chorus, days, now });
}

/** 换成好比对的样子：列用分支名，人用标签 */
function read(result: ProjectChanges) {
  const line = new Map(result.lines.map(item => [item.id, item.name]));
  const writer = new Map(result.writers.map(item => [item.key, item.label]));
  return Object.fromEntries(result.files.map(file => [file.path, {
    verdict: file.verdict,
    cells: Object.fromEntries(file.cells.map(cell => [line.get(cell.lineId), `${cell.change} +${cell.insertions ?? '?'} -${cell.deletions ?? '?'}${cell.uncommitted ? ' 未提交' : ''}`])),
    by: file.cells.map(cell => cell.writers.map(key => writer.get(key)).join('+')),
    overlaps: file.overlaps.map(item => [...item.lines.map(id => line.get(id) ?? '主干').sort(), item.result].join(' ')),
  }]));
}

/** .git 里每个文件的大小和修改时间，加上工作区状态 */
function footprint(repo: string) {
  return [git(repo, ['status', '--porcelain', '-uall']), ...readdirSync(path.join(repo, '.git'), { recursive: true, encoding: 'utf8' }).sort()
    .map(file => ({ file, stat: statSync(path.join(repo, '.git', file)) })).map(({ file, stat }) => stat.isDirectory() ? file : `${file} ${stat.size} ${stat.mtimeMs}`)];
}

describe('改动总览：没合进主干的改动按文件汇总', () => {
  it('主目录两个窗口、一个工作树、一个只在远端的分支，各占一列，撞没撞都试合过，仓库没被写过', async () => {
    const { root, repo, put, commit } = repository(['src/api.ts', 'src/ui.ts', 'src/db.ts']);
    git(repo, ['switch', '-q', '-c', 'tmp']);
    put(repo, 'src/db.ts', { 5: 'cloud' });
    commit(repo, 'cloud: 改查询\n\nCo-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>', undefined, 'Claude');
    git(repo, ['update-ref', 'refs/remotes/origin/claude/faster-query', 'HEAD']);
    git(repo, ['switch', '-q', 'main']);
    git(repo, ['branch', '-q', '-D', 'tmp']);
    const tree = path.join(root, 'shop-ui');
    git(repo, ['worktree', 'add', '-q', '-b', 'feat/new-ui', tree]);
    put(tree, 'src/ui.ts', { 3: 'worktree' });
    commit(tree, 'ui: 新首页');
    put(repo, 'src/api.ts', { 1: 'claude', 28: 'codex' });
    put(repo, 'src/ui.ts', { 3: 'claude' });
    put(repo, 'src/db.ts', { 25: 'codex' });
    put(repo, 'src/gen.ts');
    const before = footprint(repo);
    const temp = path.join(root, 'temp');
    mkdirSync(temp);
    for (const name of ['TEMP', 'TMP', 'TMPDIR']) vi.stubEnv(name, temp);

    const sessions = [
      session('claude', 'a', repo, '改接口', [[path.join(repo, 'src/api.ts'), 12], ['src/ui.ts', 6]]),
      session('codex', 'b', repo, '<environment_context>x</environment_context>', [['src/api.ts', 3], ['src/db.ts', 3]]),
    ];
    const result = await changes(repo, sessions);
    expect(result.baseBranch).toBe('main');
    expect(result.warnings).toEqual([]);
    expect(result.skipped).toEqual([]);
    expect(result.lines).toMatchObject([
      { kind: 'checkout', name: 'main', isMain: true, commits: 0, uncommitted: 4, files: 4, insertions: 34, deletions: 4 },
      { kind: 'checkout', name: 'feat/new-ui', isMain: false, commits: 1, uncommitted: 0, files: 1 },
      { kind: 'remote', name: 'origin/claude/faster-query', directory: null, commits: 1, files: 1 },
    ]);
    expect(result.files.map(file => file.path)).toEqual(['src/ui.ts', 'src/api.ts', 'src/db.ts', 'src/gen.ts']);
    expect(read(result)).toEqual({
      'src/ui.ts': { verdict: 'conflict', cells: { main: 'modified +1 -1 未提交', 'feat/new-ui': 'modified +1 -1' }, by: ['改接口', 'Demo'],
        overlaps: ['feat/new-ui main conflict'] },
      'src/api.ts': { verdict: 'windows', cells: { main: 'modified +2 -2 未提交' }, by: ['codex+改接口'], overlaps: [] },
      'src/db.ts': { verdict: 'clean', cells: { main: 'modified +1 -1 未提交', 'origin/claude/faster-query': 'modified +1 -1' }, by: ['codex', 'Claude Opus 5.6'],
        overlaps: ['main origin/claude/faster-query clean'] },
      'src/gen.ts': { verdict: null, cells: { main: 'added +30 -0 未提交' }, by: [''], overlaps: [] },
    });
    expect(result.writers.map(writer => [writer.label, writer.source, writer.vendor, writer.active]).sort()).toEqual([
      ['Claude Opus 5.6', 'commit', 'claude', false], ['Demo', 'commit', null, false], ['codex', 'session', 'codex', true], ['改接口', 'session', 'claude', true]]);
    expect(JSON.stringify(result)).not.toContain('@');

    // 没有变化时直接用上一次的结果，内容一变马上跟上
    expect((await changes(repo, sessions)).files).toEqual(result.files);
    put(repo, 'src/ui.ts', { 20: 'claude' });
    expect(read(await changes(repo, sessions))['src/ui.ts'].verdict).toBe('clean');
    put(repo, 'src/ui.ts', { 3: 'claude' });
    expect(footprint(repo)).toEqual(before);
    expect(readdirSync(temp)).toEqual([]);
  });

  it('内容已经进了主干的不再列：摘取、压缩合并、已合进远端主干、被别的分支包含、很久没动', async () => {
    const { repo, put, commit } = repository(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']);
    const on = (branch: string, from = 'main') => git(repo, ['switch', '-q', '-c', branch, from]);
    on('picked');
    put(repo, 'a', { 3: 'x' });
    const a = commit(repo, 'a');
    put(repo, 'b', { 3: 'x' });
    const b = commit(repo, 'b');
    on('half');
    put(repo, 'c', { 5: 'x' });
    const c = commit(repo, 'c');
    put(repo, 'd', { 5: 'x' });
    commit(repo, 'd');
    on('squashed');
    put(repo, 'e', { 1: 'x' });
    commit(repo, 'e1');
    put(repo, 'e', { 1: 'x', 20: 'y' });
    commit(repo, 'e2');
    on('stack-1');
    put(repo, 'f', { 1: 'x' });
    commit(repo, 'f');
    on('stack-2', 'stack-1');
    put(repo, 'g', { 1: 'x' });
    commit(repo, 'g');
    on('ancient');
    put(repo, 'g', { 9: 'x' });
    commit(repo, 'old', Date.now() - 40 * DAY);
    on('rebased');
    put(repo, 'h', { 9: 'first' });
    commit(repo, 'h');
    git(repo, ['update-ref', 'refs/remotes/origin/rebased', 'HEAD']);
    put(repo, 'h', { 9: 'second' });
    git(repo, ['commit', '-q', '-a', '--amend', '-m', 'h again']);
    git(repo, ['switch', '-q', 'main']);
    // 摘取时主干已经往前走过，SHA 不同，内容相同
    put(repo, 'main-only');
    commit(repo, 'main moves');
    git(repo, ['cherry-pick', a, b, c]);
    git(repo, ['merge', '-q', '--squash', 'squashed']);
    commit(repo, 'squash');
    // 远端主干比本地多两次提交，其中一次来自本地还留着的分支
    on('done');
    put(repo, 'remote-1');
    commit(repo, 'remote 1');
    git(repo, ['switch', '-q', '--detach']);
    put(repo, 'remote-2');
    git(repo, ['update-ref', 'refs/remotes/origin/main', commit(repo, 'remote 2')]);
    git(repo, ['switch', '-q', 'main']);

    const result = await changes(repo);
    expect(result.warnings).toEqual([]);
    expect(read(result)).toMatchObject({
      d: { cells: { half: 'modified +1 -1' } }, f: { cells: { 'stack-2': 'modified +1 -1' } }, g: { cells: { 'stack-2': 'modified +1 -1' } },
      h: { cells: { rebased: 'modified +1 -1' } }, 'remote-1': { cells: { 'origin/main': 'added +30 -0' } }, 'remote-2': {} });
    expect(result.files).toHaveLength(6);
    expect(result.lines.map(line => [line.name, line.commits]).sort()).toEqual([['half', 1], ['origin/main', 2], ['rebased', 1], ['stack-2', 2]]);
    expect(result.skipped.map(({ name, reason, commits, containedIn }) => [name, reason, commits, containedIn]).sort()).toEqual([
      ['ancient', 'stale', null, undefined], ['done', 'contained', null, 'origin/main'], ['picked', 'landed', 2, undefined],
      ['squashed', 'landed', 2, undefined], ['stack-1', 'contained', 1, 'stack-2']]);
    expect([...result.notes].sort()).toEqual(['ancient：超过 14 天没动', 'done：已经包含在 origin/main 里', 'picked、squashed：内容都已经在 main 里', 'stack-1：已经包含在 stack-2 里']);
    expect((await changes(repo, [], undefined, 60)).lines.map(line => line.name)).toContain('ancient');
  });

  it('文件名、删除、二进制、大文件、嵌套仓库都照实列，没提交过的仓库和不在分支上的工作树也能看', async () => {
    const { root, repo, put, commit } = repository(['keep.ts', 'gone.ts', 'staged.ts']);
    rmSync(path.join(repo, 'gone.ts'));
    git(repo, ['rm', '-q', 'staged.ts']);
    put(repo, '中文 文件.ts');
    put(repo, '[a] {b} !c.ts');
    writeFileSync(path.join(repo, 'pic.bin'), Buffer.from([0, 1, 2, 0]));
    writeFileSync(path.join(repo, 'big.log'), 'x'.repeat((4 << 20) + 1));
    mkdirSync(path.join(repo, 'nested'));
    git(path.join(repo, 'nested'), ['init', '-q']);
    put(path.join(repo, 'nested'), 'inner.ts');
    // Codex 的工作树常常停在某个提交上，没有分支
    const loose = path.join(root, 'loose');
    git(repo, ['worktree', 'add', '-q', '--detach', loose]);
    put(loose, 'keep.ts', { 2: 'x' });
    const sha = commit(loose, 'detached');
    const result = await changes(repo);
    expect(result.warnings).toEqual([]);
    expect(Object.fromEntries(Object.entries(read(result)).map(([file, { cells }]) => [file, Object.entries(cells).join()]))).toEqual({
      'gone.ts': 'main,deleted +0 -30 未提交', 'staged.ts': 'main,deleted +0 -30 未提交', '中文 文件.ts': 'main,added +30 -0 未提交',
      '[a] {b} !c.ts': 'main,added +30 -0 未提交', 'pic.bin': 'main,added +? -? 未提交', 'big.log': 'main,added +? -? 未提交',
      'keep.ts': `${sha.slice(0, 7)},modified +1 -1` });
    expect(result.lines[0]).toMatchObject({ uncommitted: 6, files: 6 });

    const empty = path.join(root, 'empty');
    mkdirSync(empty);
    git(empty, ['init', '-q', '-b', 'main']);
    put(empty, 'first.ts');
    const fresh = await changes(empty);
    expect(fresh.lines).toMatchObject([{ name: 'main', headSha: null, commits: 0, uncommitted: 1 }]);
    expect(read(fresh)['first.ts'].cells).toEqual({ main: 'added +30 -0 未提交' });
  });

  it('冲突：已经写进文件里的、一边删一边改的、一边改名一边改内容的，还有和主干撞上的', async () => {
    const { root, repo, put, commit } = repository(['merge.ts', 'delete.ts', 'rename.ts', 'base.ts', 'same.ts']);
    const work = (name: string) => {
      const dir = path.join(root, name);
      git(repo, ['worktree', 'add', '-q', '-b', name, dir]);
      return dir;
    };
    const one = work('one');
    const two = work('two');
    rmSync(path.join(one, 'delete.ts'));
    renameSync(path.join(one, 'rename.ts'), path.join(one, 'renamed.ts'));
    put(one, 'renamed.ts', { 2: 'one' }, body('rename.ts'));
    put(one, 'base.ts', { 7: 'one' });
    put(one, 'same.ts', { 7: 'both' });
    commit(one, 'one');
    put(two, 'delete.ts', { 7: 'two' });
    put(two, 'rename.ts', { 2: 'two' });
    put(two, 'same.ts', { 7: 'both' });
    put(two, 'big.bin', {}, ['x'.repeat((4 << 20) + 1)]);
    put(one, 'big.bin', {}, ['y'.repeat((4 << 20) + 1)]);
    put(repo, 'base.ts', { 7: 'main' });
    put(repo, 'merge.ts', { 7: 'main' });
    commit(repo, 'main moves');
    // two 里正合并到一半
    git(two, ['switch', '-q', '-c', 'half-merged']);
    git(two, ['stash', '-q', '-u']);
    put(two, 'merge.ts', { 7: 'two' });
    commit(two, 'two');
    expect(() => git(two, ['merge', '-q', 'main'])).toThrow();
    git(two, ['checkout', '-q', 'stash@{0}', '--', 'delete.ts', 'rename.ts', 'same.ts']);
    put(two, 'big.bin', {}, ['x'.repeat((4 << 20) + 1)]);

    const files = read(await changes(repo));
    expect(files['merge.ts']).toMatchObject({ verdict: 'unresolved', cells: { 'half-merged': expect.stringContaining('未提交') } });
    expect(files['delete.ts']).toMatchObject({ verdict: 'conflict', cells: { one: 'deleted +0 -30' }, overlaps: ['half-merged one conflict'] });
    // 冲突落在改名之后的文件上，那里只有一处在改
    expect(files['renamed.ts']).toMatchObject({ verdict: 'conflict', overlaps: ['half-merged one conflict'] });
    expect(files['base.ts'].overlaps).toContain('one 主干 conflict');
    expect(files['same.ts']).toMatchObject({ verdict: 'same', overlaps: ['half-merged one same'] });
    expect(files['big.bin']).toMatchObject({ verdict: 'unknown', overlaps: ['half-merged one unknown'] });
  });

  it('公开分支和主干没有共同历史时，跟它自己的远端主干比，再试着合进本地主干', async () => {
    const { repo, put, commit } = repository(['a.ts', 'b.ts', 'c.ts']);
    git(repo, ['switch', '-q', '--orphan', 'public']);
    for (const file of ['a.ts', 'b.ts', 'c.ts']) put(repo, file);
    git(repo, ['update-ref', 'refs/remotes/github/main', commit(repo, 'public: init')]);
    git(repo, ['symbolic-ref', 'refs/remotes/github/HEAD', 'refs/remotes/github/main']);
    git(repo, ['switch', '-q', '-c', 'cloud']);
    put(repo, 'a.ts', { 4: 'cloud' });
    put(repo, 'b.ts', { 4: 'cloud' });
    commit(repo, 'cloud');
    git(repo, ['update-ref', 'refs/remotes/github/cloud', 'HEAD']);
    git(repo, ['switch', '-q', 'main']);
    git(repo, ['branch', '-q', '-D', 'cloud']);
    put(repo, 'a.ts', { 4: 'main' });
    commit(repo, 'main moves');
    put(repo, 'b.ts', { 25: 'local' });
    const result = await changes(repo);
    expect(result.lines.map(line => [line.name, line.commits])).toEqual([['main', 0], ['github/cloud', 1]]);
    expect(read(result)).toMatchObject({
      'a.ts': { verdict: 'conflict', cells: { 'github/cloud': 'modified +1 -1' }, overlaps: ['github/cloud 主干 conflict'] },
      'b.ts': { verdict: 'clean', overlaps: ['github/cloud main clean'] } });
    // 本地那条停在远端主干上，自己没有多出来的东西
    expect(result.skipped).toMatchObject([{ name: 'public', reason: 'contained', containedIn: 'github/main' }]);
    put(repo, 'b.ts');
    git(repo, ['branch', '-q', '-D', 'public']);
    git(repo, ['update-ref', '-d', 'refs/remotes/github/cloud']);
    expect(await changes(repo)).toMatchObject({ lines: [], files: [], skipped: [{ name: 'github/main', reason: 'unrelated', commits: 1 }],
      notes: ['github/main：和 main 没有共同的历史，比不了'] });
  });

  it('不跑仓库的钩子和自定义合并程序，合并程序管的文件按冲突算', async () => {
    const { root, repo, put, commit } = repository(['lock.json', 'other.ts']);
    const marker = path.join(root, 'ran').split(path.sep).join('/');
    writeFileSync(path.join(repo, '.gitattributes'), 'lock.json merge=npm\n');
    commit(repo, 'attributes');
    git(repo, ['config', 'merge.npm.driver', `echo merged > "${marker}"`]);
    writeFileSync(path.join(repo, '.git', 'hooks', 'post-index-change'), `#!/bin/sh\necho hook > "${marker}"\n`, { mode: 0o755 });
    git(repo, ['switch', '-q', '-c', 'side']);
    put(repo, 'lock.json', { 1: 'side' });
    commit(repo, 'side');
    git(repo, ['switch', '-q', 'main']);
    put(repo, 'lock.json', { 25: 'main' });
    rmSync(marker, { force: true });
    expect(read(await changes(repo))['lock.json'].overlaps).toEqual(['main side conflict']);
    expect(existsSync(marker)).toBe(false);
  });

  it('只认确实写成功、而且在上次提交之后的编辑；子代理算在它的窗口头上，派单写任务名', async () => {
    const { root, repo, put, commit } = repository(['a.ts', 'b.ts', 'c.ts', 'd.ts']);
    put(repo, 'a.ts', { 1: 'x' });
    commit(repo, 'a', Date.now() - 60 * MIN);
    put(repo, 'a.ts', { 1: 'y' });
    put(repo, 'b.ts', { 1: 'y' });
    put(repo, 'c.ts', { 1: 'y' });
    const tree = path.join(root, 'worktrees', 'd1');
    git(repo, ['worktree', 'add', '-q', '-b', 'chorus/t_demo/d1', tree]);
    put(tree, 'd.ts', { 1: 'y' });
    commit(tree, 'chorus t_demo d1', Date.now() - 20 * MIN);
    const stamp = new Date(Date.now() - 5 * MIN);
    utimesSync(path.join(repo, 'a.ts'), stamp, stamp);
    const parent = session('claude', 'parent', repo, '# Chorus 交接包\n别的', []);
    parent.turns.push({ id: 't2', at: Date.now() - 25 * MIN, kind: 'human', text: '  修一下\n登录页面的那个按钮，顺便把旁边的说明文字也改短一点  ' });
    const secret = session('codex', 'secret', repo, '用这个 sk-ant-api03-' + 'a1B2'.repeat(24), [['c.ts', 4]]);
    secret.edits.push({ ...secret.edits[0], path: 'b.ts', unconfirmed: true });
    const dispatch = { id: 1, taskId: 't_demo', vendor: 'codex', status: 'running', at: Date.now() - 40 * MIN, branch: 'chorus/t_demo/d1', worktreePath: tree,
      edits: [{ path: 'd.ts', at: Date.now() - 21 * MIN, kind: 'code_file', insertions: 1, deletions: 1 }] } as unknown as ChorusDispatch;
    const chorus = { tasks: [{ id: 't_demo', title: '并发定价' }], dispatches: [dispatch] } as unknown as ChorusData;
    const result = await changes(repo, [parent,
      session('claude', 'child', repo, '子代理的任务', [['b.ts', 3]], { parentId: 'parent' }),
      session('agy', 'earlier', repo, '早先改过又提交了', [['a.ts', 90]]), secret], chorus);
    expect(Object.fromEntries(Object.entries(read(result)).map(([file, { by }]) => [file, by]))).toEqual({
      'a.ts': [''], 'b.ts': ['修一下 登录页面的那个按钮，顺便把旁边的说明文字'], 'c.ts': ['codex'], 'd.ts': ['d1 · 并发定价'] });
    expect(result.files.find(file => file.path === 'a.ts')!.cells[0].at).toBe(stamp.getTime());
    expect(result.writers.find(writer => writer.label.startsWith('d1'))).toMatchObject({ active: true, vendor: 'codex' });
    expect(JSON.stringify(result)).not.toContain('sk-ant');
  });
});
