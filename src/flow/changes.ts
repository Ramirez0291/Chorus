import { existsSync, lstatSync, readFileSync, readdirSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Vendor } from '../core/types.js';
import { scanSecrets } from '../memory/secret-guard.js';
import type { ChorusData } from './extractors/chorus.js';
import { GitExtractor, pickBase, readRefs, statusEntries, worktrees } from './extractors/git.js';
import type { AheadCommit } from './extractors/git.js';
import type { FileEdit, NativeSession } from './extractors/types.js';
import { pathKey, readGit, relativeTo, runGit } from './project-resolver.js';
import type { ResolvedProject } from './project-resolver.js';
import { ACTIVE_WINDOW_MS, FLOW_SCHEMA_VERSION } from './types.js';
import type { FlowChangeCell, FlowChangeFile, FlowChangeLine, FlowChangeWriter, FlowOverlapResult, FlowSkippedBranch, ProjectChanges } from './types.js';
import { meta } from './week.js';

// 把一个仓库里还没合进主干的改动汇成一张表：每行一个文件，每列一处改动。
// 全程只读、不联网。没提交的内容先在临时目录里做成快照（临时暂存区加临时对象目录），
// 再拿快照去比较和试合并，用完就删，仓库自己的 .git 一个字节都不写。

const DAY = 86_400_000;
const TIMEOUT = 20_000;
/** 最多列这么多处。再多看不过来，两两试合并也慢 */
const MAX_LINES = 12;
const MAX_ROWS = 500;
/** 每个目录最多读这么多没提交的文件，太大的只记名字 */
const MAX_DIRTY = 500;
const MAX_FILE_BYTES = 4 << 20;
const MAX_TOTAL_BYTES = 64 << 20;

interface DirtyFile {
  path: string;
  /** git status 的两位状态码 */
  code: string;
  /** 文件修改时间；已经删掉的为 null */
  at: number | null;
  size: number;
  /** 太大，或者没读成，只知道改过 */
  unread: boolean;
}

interface Cell extends Omit<FlowChangeCell, 'lineId' | 'writers'> {
  /** 内容的哈希，删掉的是一串 0，没读内容的为 null */
  blob: string | null;
}

interface Line extends Pick<FlowChangeLine, 'id' | 'kind' | 'name' | 'directory' | 'isMain'> {
  head: string | null;
  at: number | null;
  dirty: DirtyFile[];
  dirtyTotal: number;
  /** 主干上没有、内容也没进主干的提交 */
  commits: AheadCommit[];
  /** 从哪个提交分出来的，改动都相对它算 */
  fork: string | null;
  /** 和主干没有共同历史，试合并时得指明从哪里分出来的 */
  foreign: boolean;
  /** 拿去比较的提交：head，或者把没提交的内容也算进去的快照 */
  tip: string | null;
  cells: Map<string, Cell>;
}

interface Compared {
  key: string;
  lines: Line[];
  overlaps: Map<string, FlowChangeFile['overlaps']>;
  landed: Line[];
  warnings: string[];
}

export interface ChangesScan extends Omit<Compared, 'key' | 'landed'> {
  baseBranch: string | null;
  remotes: string[];
  fetchedAt: number | null;
  skipped: FlowSkippedBranch[];
  /** 每个起点的历史里，文件最后一次提交的时间 */
  touched: Map<string, Map<string, number>>;
}

/** 同时最多跑 8 个，再多起进程反而更慢 */
async function each<T, R>(items: readonly T[], run: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(8, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await run(items[index], index);
    }
  }));
  return results;
}

const exists = (file: string) => {
  try { return Boolean(lstatSync(file, { throwIfNoEntry: false })); } catch { return false; }
};
const relKey = (file: string) => process.platform === 'win32' ? file.toLowerCase() : file;
const byTime = (a: { at: number | null }, b: { at: number | null }) => (b.at ?? 0) - (a.at ?? 0);
const KIND = { checkout: 0, branch: 1, remote: 2 };
const shortName = (line: Line) => line.kind === 'remote' ? line.name.slice(line.name.indexOf('/') + 1) : line.name;

async function readDirty(directory: string): Promise<{ files: DirtyFile[]; total: number } | null> {
  const status = await runGit(directory, ['-c', 'core.fsmonitor=false', 'status', '--porcelain', '-z', '--no-renames',
    '--untracked-files=all', '--ignore-submodules=all'], { timeoutMs: TIMEOUT });
  if (status?.exitCode !== 0) return null;
  // 跟踪着的排前面，文件太多时先舍掉没跟踪的
  const entries = [...statusEntries(status.stdout)].sort((a, b) => Number(a[1] === '??') - Number(b[1] === '??'));
  let budget = MAX_TOTAL_BYTES;
  const files = entries.slice(0, MAX_DIRTY).map(([file, code]) => {
    let stat;
    try { stat = lstatSync(path.join(directory, file), { throwIfNoEntry: false }); } catch { /* 没权限，按读不到算 */ }
    const size = stat?.size ?? 0;
    const unread = size > MAX_FILE_BYTES || size > budget;
    if (!unread) budget -= size;
    return { path: file, code, at: stat ? Math.round(stat.mtimeMs) : null, size, unread };
  });
  return { files, total: entries.length };
}

/** 上次拉取远端的时间。每个工作树各有一份 FETCH_HEAD，取最近的。没拉取成时 Git 会把它清空，空的不算 */
function lastFetch(gitDir: string): number | null {
  const trees = path.join(gitDir, 'worktrees');
  const dirs = [gitDir, ...(existsSync(trees) ? readdirSync(trees).map(name => path.join(trees, name)) : [])];
  const stats = dirs.map(dir => statSync(path.join(dir, 'FETCH_HEAD'), { throwIfNoEntry: false }));
  return Math.round(Math.max(...stats.map(stat => stat?.size ? stat.mtimeMs : 0))) || null;
}

/** git diff --raw --numstat -z 的结果 */
function parseDiff(input: string): Map<string, Pick<Cell, 'change' | 'insertions' | 'deletions' | 'blob'>> {
  const files: ReturnType<typeof parseDiff> = new Map();
  const tokens = input.split('\0');
  for (let i = 0; i < tokens.length; i++) {
    const raw = /^:\d+ \d+ [0-9a-f]+ ([0-9a-f]+) ([A-Z])/.exec(tokens[i]);
    if (raw) {
      files.set(tokens[++i], { change: raw[2] === 'A' ? 'added' : raw[2] === 'D' ? 'deleted' : 'modified', insertions: null, deletions: null, blob: raw[1] });
      continue;
    }
    const count = /^(\d+)\t(\d+)\t([\s\S]+)$/.exec(tokens[i]);
    const file = count && files.get(count[3]);
    if (file) Object.assign(file, { insertions: Number(count[1]), deletions: Number(count[2]) });
  }
  return files;
}

export class ChangesReader {
  /** 提交不会变，按 SHA 算出来的结果一直有效 */
  private readonly memo = new Map<string, Promise<unknown>>();
  private readonly last = new Map<string, Compared>();

  constructor(private readonly git = new GitExtractor()) {}

  private async once<T>(key: string, run: () => Promise<T | null>): Promise<T | null> {
    let hit = this.memo.get(key) as Promise<T | null> | undefined;
    if (!hit) {
      if (this.memo.size > 4000) this.memo.clear();
      this.memo.set(key, hit = run());
    }
    const value = await hit;
    if (value === null) this.memo.delete(key);
    return value;
  }

  /** 找共同祖先。没有共同历史返回空串 */
  private mergeBase(root: string, commits: string[]) {
    return this.once('base:' + commits, async () => {
      const result = await runGit(root, ['merge-base', ...commits], { timeoutMs: TIMEOUT });
      return result?.exitCode === 0 ? result.stdout.trim() : result?.exitCode === 1 ? '' : null;
    });
  }

  private diff(root: string, from: string, to: string, env: NodeJS.ProcessEnv) {
    return this.once('diff:' + [from, to], async () => {
      const result = await runGit(root, ['diff', '--raw', '--numstat', '-z', '--no-renames', '--no-abbrev', '--no-ext-diff', '--no-textconv', from, to, '--'],
        { env, timeoutMs: TIMEOUT });
      return result?.exitCode === 0 ? parseDiff(result.stdout) : null;
    });
  }

  /** 试着把 b 合进 a，返回合出来的目录树和冲突的文件。只写临时对象，不碰分支和文件 */
  private merge(root: string, a: string, b: string, fork: string | null, drivers: string[], env: NodeJS.ProcessEnv) {
    return this.once('merge:' + [a, b, fork], async () => {
      const result = await runGit(root, [...drivers, 'merge-tree', '--write-tree', '--name-only', '--no-messages', '-z',
        ...(fork ? ['--merge-base=' + fork] : []), a, b], { env, timeoutMs: TIMEOUT });
      if (result?.exitCode !== 0 && result?.exitCode !== 1) return null;
      const [tree, ...conflicts] = result.stdout.split('\0').filter(Boolean);
      return { tree, conflicts };
    });
  }

  /** since 之后，这条历史上每个文件最后一次提交的时间 */
  private touched(root: string, head: string, since: number) {
    return this.once('touched:' + [head, since], async () => {
      const log = await readGit(root, ['log', `--since=@${Math.floor(since / 1000)}`, '--format=%x1e%ct', '--name-only', '-z', '--no-renames',
        '--diff-merges=first-parent', '--no-show-signature', '--no-notes', head, '--']);
      if (log === null) return null;
      const files = new Map<string, number>();
      for (const record of log.split('\x1e')) {
        const [seconds, ...names] = record.split('\0');
        for (const name of names) {
          const file = relKey(name.replace(/^\n/, ''));
          if (file) files.set(file, Math.max(files.get(file) ?? 0, Number(seconds) * 1000));
        }
      }
      return files;
    });
  }

  async scan(project: ResolvedProject, days: number, now: number): Promise<ChangesScan> {
    const root = project.repoRoot!;
    const [refs, checkouts, symbolic, head, remotes] = await Promise.all([
      readRefs(root),
      readGit(root, ['worktree', 'list', '--porcelain', '-z']),
      readGit(root, ['symbolic-ref', '--short', 'HEAD']),
      readGit(root, ['rev-parse', '--verify', 'HEAD']),
      readGit(root, ['remote']),
    ]);
    const base = pickBase(refs, symbolic?.trim() || null);
    const baseSha = base.sha ?? (head?.trim() || null);
    const unmerged = baseSha ? await readGit(root, ['for-each-ref', '--no-merged=' + baseSha, '--format=%(refname)', 'refs/heads/', 'refs/remotes/']) : '';
    const open = new Set(unmerged?.split(/\r?\n/));
    const ahead = (name: string, remote = false) => unmerged === null || open.has(`refs/${remote ? 'remotes' : 'heads'}/${name}`);
    // 远端的主干比本地的新时，从它那里分出来的分支要跟它比，不然会把别人合进去的也算上
    const trunks = refs.filter(ref => ref.isTrunk && ref.name !== base.name && ahead(ref.name, true));

    const warnings: string[] = [];
    const skipped: FlowSkippedBranch[] = [];
    const skip = (line: Line, reason: FlowSkippedBranch['reason'], extra?: Partial<FlowSkippedBranch>) => {
      skipped.push({ name: line.name, reason, commits: line.commits.length || null, at: line.at, ...extra });
    };
    const make = (from: Pick<Line, 'kind' | 'name' | 'head' | 'at'> & Partial<Line>): Line => ({
      id: from.kind + ':' + (from.directory ? pathKey(from.directory) : from.name), directory: null, isMain: false, dirty: [], dirtyTotal: 0,
      commits: [], fork: from.head, foreign: false, tip: from.head, cells: new Map(), ...from });

    // 一、工作目录：主目录和每个工作树各算一处
    const trees = checkouts === null ? [{ path: root, sha: head?.trim() || '0', branch: symbolic?.trim() || null, bare: false }] : worktrees(checkouts);
    const present = trees.filter(tree => !tree.bare && existsSync(tree.path));
    let lines = (await each(present, async tree => {
      const dirty = await readDirty(tree.path);
      if (!dirty) warnings.push(`没能读取 ${tree.path} 里没提交的改动`);
      else if (dirty.total > dirty.files.length) warnings.push(`${tree.path} 里有 ${dirty.total} 个没提交的文件，只看了前 ${dirty.files.length} 个`);
      // 一个提交都还没有的仓库，跟空目录比
      const sha = /^0+$/.test(tree.sha) ? null : tree.sha;
      const fork = sha ?? ((await readGit(root, ['hash-object', '-t', 'tree', '--stdin']))?.trim() || null);
      return make({ kind: 'checkout', name: tree.branch ?? tree.sha.slice(0, 7), directory: tree.path, isMain: tree === trees[0], head: sha, fork,
        at: refs.find(ref => !ref.remote && ref.name === tree.branch)?.at ?? null, dirty: dirty?.files ?? [], dirtyTotal: dirty?.total ?? 0 });
    })).filter(line => line.dirty.length || line.head !== baseSha && (!refs.some(ref => !ref.remote && ref.name === line.name) || ahead(line.name)));
    // 二、没在任何目录里打开的分支，以及拉取过的远端分支。远端和本地停在同一个提交的只算本地的
    const opened = new Set(present.map(tree => tree.branch));
    for (const ref of refs) {
      if (!ahead(ref.name, ref.remote !== null) || !ref.remote && opened.has(ref.name)) continue;
      if (ref.remote && refs.some(other => !other.remote && other.sha === ref.sha)) continue;
      lines.push(make({ kind: ref.remote ? 'remote' : 'branch', name: ref.name, head: ref.sha, at: ref.at }));
    }
    lines = lines.filter(line => {
      if (line.dirty.length || line.at === null || line.at >= now - days * DAY) return true;
      skip(line, 'stale');
      return false;
    }).sort((a, b) => Number(!a.dirty.length) - Number(!b.dirty.length) || byTime(a, b));
    for (const line of lines.splice(40)) skip(line, 'limit');

    // 三、每处比主干多了哪些提交
    lines = (await each(lines, async line => {
      if (!line.head || !baseSha || line.head === baseSha) return line;
      const from = line.kind === 'remote' && trunks.some(ref => ref.name === line.name) ? [baseSha] : [baseSha, ...trunks.map(ref => ref.sha)];
      const [commits, fork, related] = await Promise.all([
        this.git.ahead(root, from, line.head),
        this.mergeBase(root, [line.head, ...from]),
        this.mergeBase(root, [line.head, baseSha]),
      ]);
      if (related === line.head) return line.dirty.length ? line : null;
      line.foreign = related === '';
      line.commits = commits?.filter(commit => !commit.landed) ?? [];
      line.at ??= commits?.[0]?.at ?? null;
      if (!commits || fork === null) warnings.push(`没能比较 ${line.name} 和 ${base.name}`);
      if (fork && line.commits.length) line.fork = fork;
      else line.commits = [];
      if (line.dirty.length || line.commits.length) return line;
      if (fork === '') skip(line, 'unrelated', { commits: commits?.length ?? null });
      else if (commits?.length) skip(line, 'landed', { commits: commits.length });
      else if (commits) {
        // 主干上没有，自己又没有多出来的提交：已经合进了远端的主干，本地还没拉下来
        for (const trunk of trunks) {
          if (await this.mergeBase(root, [line.head, trunk.sha]) !== line.head) continue;
          if (trunk.name !== line.name) skip(line, 'contained', { containedIn: trunk.name });
          break;
        }
      }
      return null;
    })).filter(line => line !== null).sort((a, b) => KIND[a.kind] - KIND[b.kind] || Number(b.isMain) - Number(a.isMain) || byTime(a, b));

    // 四、本地变基过、还没推上去的，远端那份是它的旧版本；提交全都包含在另一处里的，也不重复列
    const outdated = await each(lines, async line => {
      if (line.kind !== 'remote' || !lines.some(other => other.kind !== 'remote' && other.name === shortName(line))) return false;
      const past = await readGit(root, ['reflog', 'show', '--format=%H', 'refs/heads/' + shortName(line), '--']);
      return past?.split(/\r?\n/).includes(line.head!) ?? false;
    });
    lines = lines.filter((_, index) => !outdated[index]);
    const own = new Map(lines.map(line => [line, new Set(line.commits.map(commit => commit.sha))]));
    lines = lines.filter((line, index) => {
      if (line.dirty.length) return true;
      const holder = lines.filter((other, at) => other !== line && line.commits.every(commit => own.get(other)!.has(commit.sha))
        && (other.commits.length > line.commits.length || at < index)).sort((a, b) => b.commits.length - a.commits.length)[0];
      if (holder && !(line.kind === 'remote' && shortName(line) === shortName(holder))) skip(line, 'contained', { containedIn: holder.name });
      return !holder;
    });
    if (lines.length > MAX_LINES) {
      const kept = new Set([...lines].sort((a, b) => Number(!a.dirty.length) - Number(!b.dirty.length) || byTime(a, b)).slice(0, MAX_LINES));
      for (const line of lines) if (!kept.has(line)) skip(line, 'limit');
      lines = lines.filter(line => kept.has(line));
    }

    // 五、比较内容。提交、文件大小和修改时间都没变，就用上一次的结果
    const key = JSON.stringify([baseSha, lines.map(line => [line.id, line.name, line.head, line.fork, line.dirty])]);
    let compared = this.last.get(project.projectId);
    if (compared?.key !== key) {
      compared = { key, ...await this.compare(root, project.gitCommonDir!, baseSha, base.name, lines) };
      this.last.delete(project.projectId);
      // 有没读成、没算成的，下次再试
      if (!compared.warnings.length) this.last.set(project.projectId, compared);
      if (this.last.size > 8) this.last.delete(this.last.keys().next().value!);
    }
    for (const line of compared.landed) skip(line, 'landed');
    // 起点取整到天，同一天里反复刷新能用上缓存
    const since = Math.floor((now - days * DAY) / DAY) * DAY;
    const touched = new Map<string, Map<string, number>>();
    await each([...new Set(compared.lines.flatMap(line => line.fork ?? []))], async fork => { touched.set(fork, await this.touched(root, fork, since) ?? new Map()); });
    return { baseBranch: base.name, remotes: remotes?.split(/\r?\n/).filter(Boolean) ?? [], fetchedAt: lastFetch(project.gitCommonDir!),
      lines: compared.lines, overlaps: compared.overlaps, skipped, warnings: [...warnings, ...compared.warnings], touched };
  }

  private async compare(root: string, gitDir: string, base: string | null, baseName: string | null, lines: Line[]): Promise<Omit<Compared, 'key'>> {
    const warnings: string[] = [];
    const overlaps: Compared['overlaps'] = new Map();
    const landed: Line[] = [];
    const temp = await mkdtemp(path.join(tmpdir(), 'chorus-changes-'));
    try {
      const objects = path.join(temp, 'objects');
      await mkdir(objects);
      // 新对象写到临时目录，仓库的对象目录只当备用来源读
      const env: NodeJS.ProcessEnv = { GIT_OBJECT_DIRECTORY: objects,
        GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(path.join(gitDir, 'objects').split(path.sep).join('/')) };
      await each(lines.filter(line => line.dirty.length), async (line, index) => {
        if (await this.snapshot(line, temp, index, env)) return;
        for (const file of line.dirty) file.unread = true;
        warnings.push(`没能读取 ${line.directory} 里没提交的内容，只列了文件名`);
      });

      const every = new Map<Line, Map<string, Cell>>();
      await each(lines, async line => {
        const [files, differs] = await Promise.all([
          !line.fork || !line.tip || line.tip === line.fork ? new Map() as ReturnType<typeof parseDiff> : this.diff(root, line.fork, line.tip, env),
          // 和主干已经一模一样的文件，合不合都没差别
          base && line.commits.length && line.fork !== base ? this.diff(root, base, line.tip!, env) : null,
        ]);
        if (!files) warnings.push(`没能读取 ${line.name} 的改动`);
        const dirty = new Map(line.dirty.map(file => [file.path, file]));
        const all = new Map<string, Cell>();
        for (const [file, change] of files ?? []) {
          const local = dirty.get(file);
          const commits = line.commits.filter(commit => commit.files.includes(file));
          const cell: Cell = { ...change, uncommitted: Boolean(local), at: local ? local.at : commits[0]?.at ?? line.at };
          all.set(file, cell);
          if (local || commits.length && (!differs || differs.has(file))) line.cells.set(file, cell);
        }
        for (const file of line.dirty) if (file.unread) {
          line.cells.set(file.path, { change: file.at === null ? 'deleted' : /[?A]/.test(file.code) ? 'added' : 'modified',
            insertions: null, deletions: null, uncommitted: true, at: file.at, blob: null });
        }
        every.set(line, all);
      });

      const note = (file: string, pair: Line[], result: FlowOverlapResult) => {
        const list = overlaps.get(file) ?? [];
        list.push({ lines: [pair[0].id, pair[1]?.id ?? 'base'], result });
        overlaps.set(file, list);
        // 会冲突的文件哪怕内容已经进过主干，也要列出来
        for (const line of pair) {
          const cell = every.get(line)?.get(file);
          if (cell && !line.cells.has(file)) line.cells.set(file, cell);
        }
      };
      // 自己配的合并程序可能很慢，还可能联网（比如重跑 npm install），预检里不跑，按冲突算
      const custom = await readGit(root, ['config', '--name-only', '--get-regexp', '^merge\\..*\\.driver$']);
      const drivers = [...new Set(custom?.split(/\r?\n/).filter(Boolean))].flatMap(name => ['-c', name + '=false']);
      let failed = 0;

      // 每处和主干试一次。合进去什么都不会变的，说明内容早就进主干了（压缩合并过）
      const baseTree = base ? (await readGit(root, ['rev-parse', '--verify', base + '^{tree}']))?.trim() : null;
      await each(lines.filter(line => base && line.tip && line.fork !== base), async line => {
        const result = await this.merge(root, base!, line.tip!, line.foreign ? line.fork : null, drivers, env);
        if (!result) failed += 1;
        else if (!result.conflicts.length && result.tree === baseTree && !line.dirty.length) landed.push(line);
        else for (const file of result.conflicts) note(file, [line], 'conflict');
      });
      lines = lines.filter(line => !landed.includes(line));

      // 改到同一个文件的，两两试一次
      const pairs = lines.flatMap((a, index) => lines.slice(index + 1).map(b => ({ a, b, shared: [...a.cells.keys()].filter(file => b.cells.has(file)) })))
        .filter(pair => pair.shared.length);
      const results = await each(pairs, ({ a, b }) => a.tip && b.tip
        ? this.merge(root, a.tip, b.tip, a.foreign === b.foreign ? null : a.foreign ? a.fork : b.fork, drivers, env) : Promise.resolve(null));
      for (const [index, { a, b, shared }] of pairs.entries()) {
        const result = results[index];
        if (!result) failed += 1;
        const conflicts = new Set(result?.conflicts);
        for (const file of new Set([...shared, ...conflicts])) {
          const [x, y] = [a.cells.get(file)?.blob, b.cells.get(file)?.blob];
          // 只有一边在改这个文件，它又本来就和主干撞上，那撞的是主干，不是另一边
          if ((!a.cells.has(file) || !b.cells.has(file)) && overlaps.get(file)?.some(({ lines: [id, other] }) => other === 'base' && (id === a.id || id === b.id))) continue;
          note(file, [a, b], conflicts.has(file) ? 'conflict' : x && x === y ? 'same' : result && x && y ? 'clean' : 'unknown');
        }
      }
      if (failed) {
        const version = /(\d+)\.(\d+)/.exec(await readGit(root, ['--version']) ?? '');
        const old = version && (Number(version[1]) < 2 || Number(version[1]) === 2 && Number(version[2]) < 38);
        warnings.push(old ? `Git ${version[0]} 不支持预检冲突，需要 2.38 或更新` : `有 ${failed} 组改动没能预检冲突`);
      }
      return { lines, overlaps, landed, warnings };
    } finally {
      await rm(temp, { recursive: true, force: true, maxRetries: 3 }).catch(() => { /* 杀毒软件占着，留给系统清理 */ });
    }
  }

  /** 把没提交的内容做成一个临时提交，记在 line.tip 上。内容一样，算出来的 SHA 就一样 */
  private async snapshot(line: Line, temp: string, index: number, objects: NodeJS.ProcessEnv): Promise<boolean> {
    const directory = line.directory!;
    const env = { ...objects, GIT_INDEX_FILE: path.join(temp, 'index-' + index), GIT_LITERAL_PATHSPECS: '1',
      GIT_AUTHOR_NAME: 'chorus', GIT_AUTHOR_EMAIL: 'chorus@localhost', GIT_AUTHOR_DATE: '@0 +0000',
      GIT_COMMITTER_NAME: 'chorus', GIT_COMMITTER_EMAIL: 'chorus@localhost', GIT_COMMITTER_DATE: '@0 +0000' };
    const original = (await readGit(directory, ['rev-parse', '--path-format=absolute', '--git-path', 'index']))?.trim();
    if (!original) return false;
    // 写暂存区会触发仓库的 post-index-change 钩子，换个空目录让它找不到
    const quiet = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=' + temp];
    // 状态读完到这里文件可能又变了，失败了再来一次
    for (let attempt = 0; attempt < 2; attempt++) {
      try { await copyFile(original, env.GIT_INDEX_FILE); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
      }
      // 不在了的文件，只有暂存区里还留着的才需要登记删除
      const files = line.dirty.filter(file => !file.unread && (/D$|U|^AA/.test(file.code) || exists(path.join(directory, file.path))));
      // LFS 会往 .git/lfs 里存文件，也跳过
      const add = files.length ? await runGit(directory, [...quiet, '-c', 'core.safecrlf=false', '-c', 'core.splitIndex=false',
        '-c', 'filter.lfs.clean=', '-c', 'filter.lfs.process=', '-c', 'filter.lfs.required=false',
        'add', '-A', '--ignore-errors', '--pathspec-from-file=-', '--pathspec-file-nul'],
      { env, stdin: files.map(file => file.path).join('\0'), timeoutMs: TIMEOUT }) : null;
      if (add && add.exitCode !== 0 && add.exitCode !== 1) continue;
      const tree = (await runGit(directory, [...quiet, 'write-tree', '--missing-ok'], { env, timeoutMs: TIMEOUT }))?.stdout.trim();
      if (!tree) return false;
      const commit = await runGit(directory, ['commit-tree', '--no-gpg-sign', ...(line.head ? ['-p', line.head] : []), '-m', 'snapshot', tree], { env, timeoutMs: TIMEOUT });
      if (commit?.exitCode !== 0) return false;
      line.tip = commit.stdout.trim();
      if (add?.exitCode === 1) {
        // 有文件被别的程序锁着读不了，其余的照常
        const read = await this.diff(directory, line.head ?? line.fork!, line.tip, env);
        for (const file of files) if (read && !read.has(file.path)) file.unread = true;
      }
      return true;
    }
    return false;
  }
}

/** 拉取所有远端，没成就返回原因。整个汇总里只有这一步联网，用户要求时才跑 */
export async function fetchRemotes(root: string, gitDir: string): Promise<string | null> {
  // 没拉取成时 Git 也会清空 FETCH_HEAD，上次是什么时候拉取的就看不出来了。先留一份，没成就放回去
  const file = path.join(gitDir, 'FETCH_HEAD');
  const before = statSync(file, { throwIfNoEntry: false });
  const saved = before?.size ? readFileSync(file) : null;
  const result = await runGit(root, ['fetch', '--all', '--quiet', '--recurse-submodules=no'], { env: { GIT_NO_LAZY_FETCH: '0', GCM_INTERACTIVE: 'never' }, timeoutMs: 120_000 });
  if (result?.exitCode === 0) return null;
  if (saved && !statSync(file, { throwIfNoEntry: false })?.size) {
    writeFileSync(file, saved);
    utimesSync(file, before!.atime, before!.mtime);
  }
  if (result?.timedOut) return '拉取超过两分钟没有结束，已停止';
  // 原因写在最前面，后面几行是套话
  return result?.stderr.split(/\r?\n/).find(line => line.trim() && !/^(?:warning:|hint:|\*\*)/i.test(line))?.trim() ?? '拉取失败';
}

interface Source {
  writer: FlowChangeWriter;
  cwd: string;
  branch?: string;
  edits: FileEdit[];
}

const title = (text?: string) => {
  const line = text?.replace(/\s+/g, ' ').trim();
  return line && !scanSecrets(line).length ? line.slice(0, 24) : null;
};

/** 每个窗口改过哪些文件。子代理算在开它的那个窗口头上 */
function editSources(root: string, sessions: NativeSession[], chorus: ChorusData | undefined, now: number): Source[] {
  const keyOf = (session: { vendor: Vendor; id: string }) => session.vendor + ':' + session.id;
  const index = new Map(sessions.map(session => [keyOf(session), session]));
  const parents = new Map<string, string>();
  for (const session of sessions) {
    if (session.parentId) parents.set(keyOf(session), keyOf({ vendor: session.vendor, id: session.parentId }));
    for (const spawn of session.spawns) if (spawn.agentId) parents.set(keyOf({ vendor: session.vendor, id: spawn.agentId }), keyOf(session));
  }
  const tasks = new Map(chorus?.tasks.map(task => [task.id, task.title]));
  const dispatched = new Map(chorus?.dispatches.map(dispatch =>
    [dispatch.nativeSessionId ? keyOf({ vendor: dispatch.vendor, id: dispatch.nativeSessionId }) : 'dispatch:' + dispatch.id, dispatch]));
  const writers = new Map<string, FlowChangeWriter>();
  const writer = (key: string, vendor: Vendor, lastAt: number, label: () => string | null, sessionId: string | null) => {
    let found = writers.get(key);
    if (!found) {
      const dispatch = dispatched.get(key);
      found = { key, source: 'session', vendor, sessionId, lastAt: 0, active: dispatch?.status === 'running',
        label: dispatch ? `d${dispatch.id} · ${title(tasks.get(dispatch.taskId)) ?? vendor}` : label() ?? vendor };
      writers.set(key, found);
    }
    found.lastAt = Math.max(found.lastAt, lastAt);
    found.active ||= now - lastAt <= ACTIVE_WINDOW_MS;
    return found;
  };
  const sources = sessions.map(session => {
    let key = keyOf(session);
    for (const seen = new Set([key]); parents.has(key) && !dispatched.has(key) && !seen.has(parents.get(key)!); seen.add(key)) key = parents.get(key)!;
    const owner = index.get(key) ?? session;
    const text = owner.client ? owner.turns[0]?.text : owner.turns.find(turn => turn.kind === 'human' && !meta.test(turn.text.trimStart()))?.text;
    return { writer: writer(key, session.vendor, session.lastAt, () => title(text) ?? owner.client ?? null, key.slice(key.indexOf(':') + 1)),
      cwd: session.cwd ?? session.workspacePaths[0] ?? root, branch: session.branch, edits: session.edits };
  });
  // 没留下会话记录的派单，按它交回来的改动算
  for (const [key, dispatch] of dispatched) if (!index.has(key) && dispatch.edits.length) {
    sources.push({ writer: writer(key, dispatch.vendor, dispatch.finishedAt ?? dispatch.at, () => null, null),
      cwd: dispatch.worktreePath ?? dispatch.cwd ?? root, branch: dispatch.branch, edits: dispatch.edits });
  }
  return sources;
}

/** 提交上的署名：作者和共同署名，不带邮箱 */
function signedBy(commit: AheadCommit): FlowChangeWriter {
  const names = [...new Set(commit.signers.map(signer => signer.replace(/\s*<[^>]*>\s*$/, '').trim()))].filter(Boolean);
  const label = names.filter(name => !names.some(other => other !== name && other.startsWith(name))).join('、');
  const by = (pattern: RegExp) => commit.signers.some(signer => pattern.test(signer));
  const vendor = by(/@anthropic\.com>/i) ? 'claude' : by(/@openai\.com>|^codex\b/i) ? 'codex' : by(/^(?:antigravity|gemini)\b/i) ? 'agy' : null;
  return { key: 'commit:' + label, source: 'commit', vendor, label: label || '未署名', sessionId: null, lastAt: commit.at, active: false };
}

function skippedNotes(skipped: FlowSkippedBranch[], base: string, days: number): string[] {
  const about = (reason: FlowSkippedBranch['reason'], note: string, holder?: string) => {
    const names = skipped.filter(item => item.reason === reason && item.containedIn === holder).map(item => item.name);
    return names.length ? [names.slice(0, 3).join('、') + (names.length > 3 ? ` 等 ${names.length} 个` : '') + '：' + note] : [];
  };
  return [
    ...about('landed', `内容都已经在 ${base} 里`),
    ...[...new Set(skipped.flatMap(item => item.containedIn ?? []))].flatMap(holder => about('contained', `已经包含在 ${holder} 里`, holder)),
    ...about('unrelated', `和 ${base} 没有共同的历史，比不了`),
    ...about('stale', `超过 ${days} 天没动`),
    ...about('limit', '太多了，只列最近动过的'),
  ];
}

const SEVERITY = ['unresolved', 'conflict', 'windows', 'unknown', 'clean', 'same', null] as const;

/** 给每处改动找到是谁改的，再排出最要紧的 */
export function describeChanges(scan: ChangesScan, input: { project: ResolvedProject; sessions: NativeSession[]; chorus?: ChorusData; days: number; now: number }): ProjectChanges {
  const { project, now, days } = input;
  const names = new Set(scan.lines.flatMap(line => [...line.cells.keys()].map(file => relKey(path.posix.basename(file)))));
  const paths = new Map(scan.lines.map(line => [line, new Map([...line.cells.keys()].map(file => [relKey(file), file]))]));
  const checkouts = scan.lines.filter(line => line.directory).sort((a, b) => b.directory!.length - a.directory!.length);
  const branches = scan.lines.filter(line => !line.directory);
  const claims = new Map<Line, Map<string, Map<string, number>>>();
  const writers = new Map<string, FlowChangeWriter>();
  const claim = (line: Line, file: string, writer: FlowChangeWriter, at: number) => {
    const files = claims.get(line) ?? claims.set(line, new Map()).get(line)!;
    const list = files.get(file) ?? files.set(file, new Map()).get(file)!;
    list.set(writer.key, Math.max(list.get(writer.key) ?? 0, at));
    writers.set(writer.key, writer);
  };
  // 分出来之前提交过的编辑已经在主干历史里，不是这处改动的来源。Git 的时间只到秒
  const recent = (line: Line, file: string, at: number) => at >= (scan.touched.get(line.fork ?? '')?.get(relKey(file)) ?? 0) - 999;
  for (const { writer, cwd, branch, edits } of editSources(project.repoRoot!, input.sessions, input.chorus, now)) {
    for (const edit of edits) {
      if (edit.unconfirmed || !names.has(relKey(path.basename(edit.path)))) continue;
      const file = path.resolve(cwd, edit.path);
      const slashed = relKey(file.split(path.sep).join('/'));
      // 在某个分支上改完并提交了的，算那个分支的，哪怕目录后来切去了别的分支
      const branchName = edit.branch ?? branch;
      const committed = branches.flatMap(line => shortName(line) !== branchName ? [] : [...paths.get(line)!].filter(([key, name]) =>
        slashed.endsWith('/' + key) && edit.at <= (line.cells.get(name)!.at ?? 0) + 999 && recent(line, name, edit.at)).map(([, name]) => ({ line, name })));
      for (const { line, name } of committed) claim(line, name, writer, edit.at);
      if (committed.length) continue;
      const line = checkouts.find(line => relativeTo(line.directory!, file) !== null);
      const name = line && paths.get(line)!.get(relKey(relativeTo(line.directory!, file)!));
      if (!line || !name || !recent(line, name, edit.at)) continue;
      const cell = line.cells.get(name)!;
      if (cell.uncommitted || edit.at <= (cell.at ?? 0) + 999) claim(line, name, writer, edit.at);
    }
  }

  const rows = new Map<string, FlowChangeFile>();
  const row = (file: string) => rows.get(file) ?? rows.set(file, { path: file, cells: [], verdict: null, overlaps: [] }).get(file)!;
  const lines = scan.lines.map((line): FlowChangeLine => {
    const mine = new Map<string, number>();
    for (const [file, { blob, ...cell }] of line.cells) {
      const claimed = claims.get(line)?.get(file) ?? new Map<string, number>();
      if (!claimed.size && !cell.uncommitted) {
        for (const commit of line.commits) if (commit.files.includes(file)) {
          const writer = signedBy(commit);
          writer.lastAt = Math.max(writer.lastAt, writers.get(writer.key)?.lastAt ?? 0);
          writers.set(writer.key, writer);
          claimed.set(writer.key, Math.max(claimed.get(writer.key) ?? 0, commit.at));
        }
      }
      for (const [key, at] of claimed) mine.set(key, Math.max(mine.get(key) ?? 0, at));
      const target = row(file);
      target.cells.push({ lineId: line.id, ...cell, writers: [...claimed].sort((a, b) => b[1] - a[1]).map(([key]) => key) });
      if (!cell.uncommitted) continue;
      // 上次提交以后还有两个窗口动过它，这个文件里就混着两边的改动
      const committedAt = Math.max(0, ...line.commits.filter(commit => commit.files.includes(file)).map(commit => commit.at));
      if ([...claimed.values()].filter(at => at >= committedAt - 999).length > 1) target.verdict = 'windows';
      if (/U|^AA|^DD/.test(line.dirty.find(item => item.path === file)?.code ?? '')) target.verdict = 'unresolved';
    }
    const cells = [...line.cells.values()];
    const sum = (key: 'insertions' | 'deletions') => cells.reduce((total, cell) => total + (cell[key] ?? 0), 0);
    return { id: line.id, kind: line.kind, name: line.name, directory: line.directory, isMain: line.isMain, headSha: line.head,
      commits: line.commits.length, uncommitted: line.dirtyTotal, files: cells.length, insertions: sum('insertions'), deletions: sum('deletions'),
      lastAt: Math.max(line.commits.length ? line.at ?? 0 : 0, ...line.dirty.map(file => file.at ?? 0)) || null,
      writers: [...mine].sort((a, b) => b[1] - a[1]).map(([key]) => key) };
  });
  const rank = (verdict: FlowChangeFile['verdict']) => SEVERITY.indexOf(verdict);
  for (const [file, overlaps] of scan.overlaps) {
    const target = row(file);
    target.overlaps = [...overlaps].sort((a, b) => rank(a.result) - rank(b.result));
    if (rank(target.overlaps[0].result) < rank(target.verdict)) target.verdict = target.overlaps[0].result;
  }
  const files = [...rows.values()].sort((a, b) => rank(a.verdict) - rank(b.verdict) || (a.path < b.path ? -1 : 1));
  return { schemaVersion: FLOW_SCHEMA_VERSION, generatedAt: new Date(now).toISOString(),
    project: { projectId: project.projectId, name: project.name, repoRoot: project.repoRoot, isGitRepo: project.isGitRepo },
    baseBranch: scan.baseBranch, days, remotes: scan.remotes, fetchedAt: scan.fetchedAt, lines, writers: [...writers.values()],
    files: files.slice(0, MAX_ROWS), totalFiles: files.length, skipped: scan.skipped,
    notes: skippedNotes(scan.skipped, scan.baseBranch ?? '主干', days), warnings: scan.warnings };
}
