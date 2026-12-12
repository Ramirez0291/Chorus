import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolveBin, runProcess } from '../adapters/process.js';
import { VENDORS, type Vendor } from '../core/types.js';
import { cliScriptPath } from './commands.js';

export function detectedClients() {
  return VENDORS.filter(v => !!resolveBin(v));
}

// No arbitrary executable, config path, shell string or environment supplied by the UI.
export async function registerClient(agent: Vendor, home: string, invoke = runProcess, entry = cliScriptPath()) {
  if (!VENDORS.includes(agent)) throw Error('不支持这个客户端');
  if (!existsSync(entry)) throw Error('未找到已构建的 Chorus CLI');
  const call = (args: string[]) => invoke({ bin:agent, args:['mcp',...args], cwd:homedir(), timeoutMs:10000 });
  // Codex and agy can update an existing entry. Claude Code's add command
  // refuses duplicate names; avoid probing its other servers with mcp list.
  if (agent !== 'claude') {
    const check = await call(['list']);
    if (check.exitCode !== 0 || check.timedOut) throw Error('无法检查已有 MCP 配置，未写入');
    if (/\bchorus\b/i.test(check.stdout + '\n' + check.stderr)) throw Error('已发现同名配置，保留原设置。请在客户端检查连接。');
  }
  const args = ['add', ...(agent === 'claude' ? ['--scope','user'] : []),
    'chorus','--',process.execPath,entry,'mcp','--agent',agent,'--home',home];
  const result = await call(args);
  if (result.spawnError) throw Error('找不到客户端，请先安装对应的 CLI');
  if (result.timedOut) throw Error('配置命令超时，请先检查客户端里的 MCP 列表');
  if (result.exitCode !== 0) throw Error('客户端未接受配置，请检查是否已注册 Chorus，或使用手动接入');
}
