import { rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { GitExtractor, ProjectResolver, buildProjectFlow } from '../../src/flow/index.js';
import type { NativeSession } from '../../src/flow/extractors/types.js';
import { DAY, MIN, cleanUp, git, repository, session } from './repository.js';

afterEach(cleanUp);

async function graph(repo: string, sessions: NativeSession[]) {
  const project = await new ProjectResolver().resolve(repo);
  return buildProjectFlow({ project, sessions, git: await new GitExtractor().extract(repo), now: Date.now(), days: 14 });
}

it('文件状态看它现在在哪，不再把对不上提交的都算成未提交', async () => {
  const { root, repo, put, commit } = repository(['dirty.ts', 'later.ts', 'branch.ts', 'reverted.ts', '.gitignore']);
  writeFileSync(path.join(repo, '.gitignore'), 'cache/\n');
  put(repo, 'later.ts', { 1: 'x' });
  // 一次提交带上几十个文件，和会话改过的对不上，没法认定就是它
  for (let i = 0; i < 40; i++) put(repo, `bulk/${i}.ts`);
  commit(repo, 'big commit', Date.now() - 40 * MIN);
  git(repo, ['switch', '-q', '-c', 'side']);
  put(repo, 'branch.ts', { 1: 'x' });
  for (let i = 0; i < 40; i++) put(repo, `side/${i}.ts`);
  commit(repo, 'side', Date.now() - 40 * MIN);
  git(repo, ['switch', '-q', 'main']);
  put(repo, 'dirty.ts', { 1: 'x' });
  put(repo, 'cache/build.json');
  const outside = path.join(root, 'notes.txt');
  const result = await graph(repo, [session('claude', 'a', repo, '改', [['dirty.ts', 50], ['later.ts', 50], ['branch.ts', 50], ['reverted.ts', 50],
    ['cache/build.json', 50], ['never-committed.ts', 50], [outside, 50]])]);
  expect(Object.fromEntries(result.artifacts.map(item => [path.basename(item.relPath), item.status]))).toEqual({
    'dirty.ts': 'uncommitted', 'later.ts': 'merged', 'branch.ts': 'in_worktree', 'reverted.ts': 'superseded',
    'build.json': 'artifact_only', 'never-committed.ts': 'superseded', 'notes.txt': 'artifact_only' });
  // 只改状态，不凭空连一条提交的线
  expect(result.edges.filter(edge => edge.kind === 'file_to_commit')).toEqual([]);
});

it('十分钟内有动静才算在用，日志断在半路的 Codex 不会一直显示运行中', async () => {
  const { repo } = repository(['a.ts']);
  const running = (id: string, minutes: number) => session('codex', id, repo, id, [], { status: 'running', startedAt: Date.now() - 2 * DAY, lastAt: Date.now() - minutes * MIN });
  const result = await graph(repo, [running('working', 3), running('killed', 60), session('claude', 'typing', repo, 'typing', [], { lastAt: Date.now() - MIN }),
    session('claude', 'waiting-for-child', repo, 'waiting-for-child', [], { lastAt: Date.now() - 30 * MIN }),
    session('claude', 'child', repo, '子代理', [], { parentId: 'waiting-for-child', lastAt: Date.now() - MIN })]);
  expect(result.lanes.filter(lane => lane.active).map(lane => lane.label).sort()).toEqual(['typing', 'waiting-for-child', 'working']);
  expect(result.project.activeCount).toBe(3);
  const node = (id: string) => result.nodes.find(item => item.sessionId === id && item.kind === 'session_turn' && item.id.startsWith('session:'))!;
  expect(node('working')).toMatchObject({ status: 'running' });
  expect(node('killed').status).toBe('ok');
  expect(node('killed').endAt).toBeLessThan(Date.now() - 59 * MIN);
});

it('只在远端的分支也列出来，摘取进主干的提交算已合入，很久没动的不算待合并', async () => {
  const { repo, put, commit } = repository(['a.ts', 'b.ts']);
  git(repo, ['switch', '-q', '-c', 'cloud']);
  put(repo, 'a.ts', { 1: 'x' });
  const first = commit(repo, 'picked');
  git(repo, ['update-ref', 'refs/remotes/origin/picked', 'HEAD']);
  put(repo, 'b.ts', { 1: 'x' });
  commit(repo, 'pending');
  git(repo, ['update-ref', 'refs/remotes/origin/cloud', 'HEAD']);
  git(repo, ['switch', '-q', '--detach', 'main']);
  put(repo, 'old.ts');
  git(repo, ['update-ref', 'refs/remotes/origin/zz-abandoned', commit(repo, 'abandoned', Date.now() - 40 * DAY)]);
  git(repo, ['switch', '-q', 'main']);
  git(repo, ['branch', '-q', '-D', 'cloud']);
  put(repo, 'other.ts');
  commit(repo, 'main moves');
  git(repo, ['cherry-pick', first]);
  git(repo, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  rmSync(path.join(repo, '.git', 'ORIG_HEAD'), { force: true });
  const result = await graph(repo, []);
  expect(result.gitBranches.map(({ name, isRemote, isBase, mergedIntoBase, aheadOfBase }) => [name, isRemote, isBase, mergedIntoBase, aheadOfBase])).toEqual([
    ['main', false, true, true, 0], ['origin/cloud', true, false, false, 1], ['origin/picked', true, false, true, 0], ['origin/zz-abandoned', true, false, false, 1]]);
  expect(result.project.unmergedBranches).toBe(1);
  expect(result.nodes.filter(node => node.kind === 'git_commit' && !node.mergedIntoBase).map(node => node.label)).toEqual(['pending']);
});
