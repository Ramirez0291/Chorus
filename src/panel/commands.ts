import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ChorusConfig, CommandAction } from './types.js';

// 面板给出的命令只是文本，供人复制到终端里执行；服务端从不执行它们。
// Windows 按 PowerShell 的规则写（这台机器上终端默认是 PowerShell），其余系统按 POSIX shell 的规则写。
// 双引号在 PowerShell 里会展开 $变量 和 $(子表达式)，所以一律用单引号字面量（2026-12-09 Codex 安全审查指出）。

const WIN = process.platform === 'win32';

// PowerShell 把弯单引号 ‘ ’ ‚ ‛ 也当作单引号：字面量里出现任何一种都要双写（2026-12-09 Codex 复查指出）
const PS_SINGLE_QUOTES = /['‘’‚‛]/g;

export function quoteArg(a: string, win = WIN): string {
  // 纯安全字符不加引号；@ 和 , 在 PowerShell 里有特殊含义，不算安全
  if (/^[A-Za-z0-9_\-.:/=]+$/.test(a)) return a;
  return win ? `'${a.replace(PS_SINGLE_QUOTES, (q) => q + q)}'` : `'${a.replace(/'/g, `'\\''`)}'`;
}

export function cdCommand(dir: string, win = WIN): string {
  return win ? `Set-Location -LiteralPath ${quoteArg(dir, true)}` : `cd -- ${quoteArg(dir, false)}`;
}

function onPath(name: string): boolean {
  const dirs = (process.env.PATH ?? '').split(path.delimiter).filter((d) => d && path.isAbsolute(d));
  const exts = WIN ? ['.cmd', '.exe', '.ps1', '.bat', ''] : [''];
  return dirs.some((d) => exts.some((e) => existsSync(path.join(d, name + e))));
}

export function cliScriptPath(): string {
  // dist/panel/commands.js → dist/cli/index.js；用 tsx 跑源码时也指向构建产物
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  return path.join(root, 'dist', 'cli', 'index.js');
}

// 命令前缀只能从固定的几种里选，不接受自由文本：设置项改不出别的命令来
export function detectCliPrefix(mode: ChorusConfig['panel']['cliPrefix']): string {
  const node = `node ${quoteArg(cliScriptPath())}`;
  if (mode === 'chorus') return 'chorus';
  if (mode === 'node') return node;
  return onPath('chorus') ? 'chorus' : node;
}

export class CommandBuilder {
  constructor(
    private readonly prefix: string,
    private readonly home: string,
  ) {}

  // 一律带上绝对的 --home：复制到环境变量不同的终端里执行，也不会落到另一套库上
  build(label: string, args: string[], hint: string | null = null): CommandAction {
    return { label, command: [this.prefix, ...args.map((a) => quoteArg(a)), '--home', quoteArg(this.home)].join(' '), hint };
  }

  // 不是 chorus 子命令的普通命令（git、进目录），调用方负责用 quoteArg 拼好
  raw(label: string, command: string, hint: string | null = null): CommandAction {
    return { label, command, hint };
  }
}
