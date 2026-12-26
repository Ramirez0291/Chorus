import { copyFileSync, existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { ChorusError } from './core/types.js';
import { withFileLock, writeFileAtomic } from './memory/fs-safe.js';
import { assertSafeReadPathInTest } from './memory/paths.js';
import { cliScriptPath } from './panel/commands.js';

// 主窗口门铃装在 Claude Code 的 Stop 钩子上：它每停一轮，就在后台起一个等待进程（见 bell.ts）。
// 只装 Stop，不装 SessionStart：有人报告过 Windows 上后者会把启动卡住，而重开的窗口说完第一句话就会有 Stop。

export const WAIT_HOURS = 6;

export interface HookResult {
  file: string;
  action: 'installed' | 'updated' | 'unchanged' | 'removed' | 'absent';
  backup: string | null;
  /** 用户自己的设置里关掉了全部钩子，装了也不会响 */
  disabled: boolean;
}

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);

export function claudeSettingsPath(): string {
  return path.join(process.env.CLAUDE_CONFIG_DIR?.trim() || path.join(homedir(), '.claude'), 'settings.json');
}

// 直接起 node，不经过 shell：Windows 上 .cmd 垫片当不了钩子命令，路径里有空格也不用转义。
// 等待进程自己会在到点前退出，超时只是兜底。
function handler(home: string, entry: string): Json {
  return {
    type: 'command',
    command: process.execPath,
    args: ['--disable-warning=ExperimentalWarning', entry, 'wait', '--hook', '--home', home],
    asyncRewake: true,
    timeout: WAIT_HOURS * 3600 + 60,
  };
}

function isOurs(h: unknown): boolean {
  if (!isObject(h) || !Array.isArray(h.args)) return false;
  const args = h.args.map(String);
  return args.includes('wait') && args.includes('--hook') && args.some((a) => /[\\/]cli[\\/]index\.js$/.test(a));
}

function read(file: string): { text: string; settings: Json } {
  if (!existsSync(file)) return { text: '', settings: {} };
  const text = readFileSync(file, 'utf8');
  let settings: unknown;
  try {
    settings = text.trim() ? JSON.parse(text.replace(/^﻿/, '')) : {};
  } catch {
    throw new ChorusError('invalid_state', `${file} 不是合法的 JSON，没有动它。改好之后再试`);
  }
  if (!isObject(settings) || (settings.hooks !== undefined && !isObject(settings.hooks))) {
    throw new ChorusError('invalid_state', `${file} 的结构认不出来，没有动它`);
  }
  return { text, settings };
}

const stopGroups = (settings: Json): unknown[] => {
  const stop = (settings.hooks as Json | undefined)?.Stop;
  return Array.isArray(stop) ? stop : [];
};

/** outdated：装过，但 Node、Chorus 或数据目录换了地方，得重装一遍才响 */
export function claudeHookState(home: string, file = claudeSettingsPath(), entry = cliScriptPath()): 'installed' | 'outdated' | 'absent' {
  try {
    assertSafeReadPathInTest(file);
    const { settings } = read(file);
    const ours = stopGroups(settings).flatMap((g) => (isObject(g) && Array.isArray(g.hooks) ? g.hooks.filter(isOurs) : []));
    if (!ours.length) return 'absent';
    return settings.disableAllHooks !== true && ours.length === 1 && JSON.stringify(ours[0]) === JSON.stringify(handler(home, entry)) ? 'installed' : 'outdated';
  } catch {
    return 'absent';
  }
}

export function setClaudeHook(opts: { home: string; file?: string; entry?: string; remove?: boolean; dryRun?: boolean }): HookResult {
  const asked = opts.file ?? claudeSettingsPath();
  assertSafeReadPathInTest(asked);
  // 有人把 settings.json 链到自己的 dotfiles 仓库：改链接指向的文件，别把链接换成普通文件
  const file = existsSync(asked) ? realpathSync(asked) : asked;
  const entry = opts.entry ?? cliScriptPath();
  if (!opts.remove && !existsSync(entry)) throw new ChorusError('invalid_state', `没有找到 ${entry}，先运行 npm run build`);

  const apply = (): HookResult => {
    const { text, settings } = read(file);
    const before = stopGroups(settings);
    // 先摘掉自己以前装的，别人的一个不动
    const others = before
      .map((g) => (isObject(g) && Array.isArray(g.hooks) && g.hooks.some(isOurs) ? { ...g, hooks: g.hooks.filter((h) => !isOurs(h)) } : g))
      .filter((g) => !(isObject(g) && Array.isArray(g.hooks) && g.hooks.length === 0));
    const had = JSON.stringify(others) !== JSON.stringify(before);
    const after = opts.remove ? others : [...others, { hooks: [handler(opts.home, entry)] }];
    const result: HookResult = { file, action: 'unchanged', backup: null, disabled: settings.disableAllHooks === true };
    if (opts.remove && !had) return { ...result, action: 'absent' };
    if (JSON.stringify(after) === JSON.stringify(before)) return result;

    const hooks = { ...(settings.hooks as Json | undefined) };
    if (after.length) hooks.Stop = after;
    else delete hooks.Stop;
    const next: Json = { ...settings, hooks };
    if (!Object.keys(hooks).length) delete next.hooks;
    result.action = opts.remove ? 'removed' : had ? 'updated' : 'installed';
    if (opts.dryRun) return result;
    // 备份放在原文件旁边：设置里可能有密钥，不往别处抄
    if (text) {
      result.backup = `${file}.${new Date().toISOString().replace(/[:.]/g, '-')}.chorus.bak`;
      copyFileSync(file, result.backup);
    }
    writeFileAtomic(file, JSON.stringify(next, null, 2) + '\n', text ? statSync(file).mode & 0o777 : 0o600);
    return result;
  };
  return opts.dryRun ? apply() : withFileLock(`${file}.chorus.lock`, apply);
}
