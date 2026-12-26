// 往 Claude Code 的 settings.json 里装门铃：只动自己那一条
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { claudeHookState, setClaudeHook } from '../../src/hook.js';

let dir: string;
let file: string;
let entry: string;
const put = (settings: unknown) => writeFileSync(file, typeof settings === 'string' ? settings : JSON.stringify(settings));
const get = () => JSON.parse(readFileSync(file, 'utf8')) as { hooks?: { Stop?: { hooks: Record<string, unknown>[] }[] } & Record<string, unknown> } & Record<string, unknown>;
const set = (o: { remove?: boolean; dryRun?: boolean; home?: string } = {}) => setClaudeHook({ home: '/data/chorus', file, entry, ...o });

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'chorus-hook-'));
  file = path.join(dir, 'settings.json');
  entry = path.join(dir, 'cli', 'index.js');
  mkdirSync(path.dirname(entry));
  writeFileSync(entry, '');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('chorus hook claude', () => {
  it('没有设置文件就建一个：只有 Stop、能唤醒、直接起 node 不过 shell', () => {
    expect(set()).toMatchObject({ action: 'installed', backup: null, disabled: false });
    const s = get();
    expect(Object.keys(s)).toEqual(['hooks']);
    expect(Object.keys(s.hooks!)).toEqual(['Stop']);
    const h = s.hooks!.Stop![0]!.hooks[0]!;
    expect(h).toMatchObject({ type: 'command', command: process.execPath, asyncRewake: true });
    expect(h.args).toEqual(expect.arrayContaining([entry, 'wait', '--hook', '--home', '/data/chorus']));
    expect(h.timeout as number).toBeGreaterThan(3600);
    expect(claudeHookState('/data/chorus', file, entry)).toBe('installed');
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('别人的设置和钩子原样留着，动之前备份，再装一次什么都不改', () => {
    const mine = { type: 'command', command: 'say done' };
    const before = { model: 'x', permissions: { allow: ['Read'] }, hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [mine] }], Stop: [{ hooks: [mine] }] } };
    put(before);
    const r = set();
    expect(JSON.parse(readFileSync(r.backup!, 'utf8'))).toEqual(before);
    const s = get();
    expect(s).toMatchObject({ model: 'x', permissions: before.permissions });
    expect(s.hooks!.PreToolUse).toEqual(before.hooks.PreToolUse);
    expect(s.hooks!.Stop![0]).toEqual({ hooks: [mine] });
    const text = readFileSync(file, 'utf8');
    expect(set().action).toBe('unchanged');
    expect(readFileSync(file, 'utf8')).toBe(text);
    expect(set({ remove: true }).action).toBe('removed');
    expect(get()).toEqual(before);
  });

  it('数据目录换了：更新原来那条，不会越装越多', () => {
    set();
    expect(claudeHookState('/data/new', file, entry)).toBe('outdated');
    expect(set({ home: '/data/new' }).action).toBe('updated');
    expect(get().hooks!.Stop).toHaveLength(1);
    expect(claudeHookState('/data/new', file, entry)).toBe('installed');
  });

  it('拆掉之后不留空壳；没装过就拆，什么都不动', () => {
    set();
    set({ remove: true });
    expect(get()).toEqual({});
    put({ model: 'x' });
    expect(set({ remove: true }).action).toBe('absent');
    expect(claudeHookState('/data/chorus', file, entry)).toBe('absent');
  });

  it.each([['坏 JSON', '{"model": "x",}'], ['不是对象', '[]'], ['hooks 不是对象', '{"hooks":[]}']])('%s：报错，一个字都不改', (_, text) => {
    put(text);
    expect(() => set()).toThrow('没有动它');
    expect(readFileSync(file, 'utf8')).toBe(text);
    expect(readdirSync(dir).filter((f) => f.endsWith('.bak'))).toEqual([]);
  });

  it('预演不写文件；停用了全部钩子会提醒', () => {
    put({ disableAllHooks: true });
    expect(set({ dryRun: true })).toMatchObject({ action: 'installed', backup: null, disabled: true });
    expect(get()).toEqual({ disableAllHooks: true });
    set();
    expect(claudeHookState('/data/chorus', file, entry)).toBe('outdated');
  });

  it.skipIf(process.platform === 'win32')('设置文件是链接：改它指向的文件，链接还在，权限不变', () => {
    const real = path.join(dir, 'dotfiles.json');
    writeFileSync(real, '{"model":"x"}', { mode: 0o640 });
    symlinkSync(real, file);
    set();
    expect(lstatSync(file).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(real, 'utf8'))).toMatchObject({ model: 'x', hooks: { Stop: [{}] } });
    expect(statSync(real).mode & 0o777).toBe(0o640);
  });

  it('还没构建就装，会说清楚', () => {
    expect(() => setClaudeHook({ home: dir, file, entry: path.join(dir, 'nope', 'cli', 'index.js') })).toThrow('npm run build');
    expect(existsSync(file)).toBe(false);
  });
});
