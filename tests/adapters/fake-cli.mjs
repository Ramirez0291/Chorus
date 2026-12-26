import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const [vendor, ...args] = process.argv.slice(2);
if (args.includes('--help')) process.exit(0);
process.stdin.setEncoding('utf8');
let stdin = '';
for await (const chunk of process.stdin) stdin += chunk;

const mode = process.env.CHORUS_FAKE_MODE;
let descendant;
if (mode === 'sleep') {
  descendant = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', shell: false });
}
if (process.env.CHORUS_FAKE_CAPTURE) {
  writeFileSync(process.env.CHORUS_FAKE_CAPTURE, JSON.stringify({ args, stdin, cwd: process.cwd(), descendant: descendant?.pid, env: Object.keys(process.env) }));
}
if (descendant) {
  await new Promise(resolve => descendant.once('close', resolve));
  process.exit(0);
}
const resumeFlag = { codex: 'resume', agy: '--conversation', claude: '--resume' }[vendor];
const idIndex = args.indexOf(resumeFlag);
const badId = '00000000-0000-0000-0000-000000000000';
const fixture = idIndex < 0 ? 'new' : args[idIndex + 1] === badId ? 'badresume' : 'resume';
function read(ext) {
  return readFileSync(new URL(`./fixtures/${vendor}-${fixture}.${ext}`, import.meta.url), 'utf8');
}
let stdout = read(vendor === 'codex' ? 'jsonl' : 'json');
let stderr = read('stderr');
let code = fixture === 'badresume' ? 1 : 0;
if (mode === 'nonzero') {
  stderr = 'x'.repeat(5000) + 'original error';
  code = 2;
} else if (mode === 'protocol-error') {
  if (vendor === 'codex') stdout += '{"type":"turn.failed","error":{"message":"turn failed"}}\n';
  if (vendor === 'agy') stdout = JSON.stringify({ ...JSON.parse(stdout), status: 'ERROR', error: 'turn failed' });
  if (vendor === 'claude') stdout = JSON.stringify({ ...JSON.parse(stdout), is_error: true, result: 'turn failed' });
} else if (mode === 'early-message') {
  stdout = '{"type":"item.completed","item":{"type":"agent_message","text":"earlier reply"}}\r\n' + stdout.trimEnd();
} else if (mode === 'incomplete') {
  stdout = stdout.split('\n').filter(line => !line.includes('"turn.completed"')).join('\n');
} else if (mode === 'error-event') {
  stdout += '{"type":"error","message":"turn failed"}\n';
} else if (mode === 'malformed') {
  stdout = '{broken';
} else if (mode === 'print-timeout') {
  code = 3;
  stderr = '[agy] print timeout after 2s';
} else if (mode === 'empty-reply') {
  // 2026-12-09 实测：agy 的工具在无头模式被拒后，以 SUCCESS、退出码 0 和空回复收尾
  if (vendor === 'codex') stdout = stdout.replace(/"text":"[^"]*"/g, '"text":""');
  if (vendor === 'agy') stdout = JSON.stringify({ ...JSON.parse(stdout), response: '' });
  if (vendor === 'claude') stdout = JSON.stringify({ ...JSON.parse(stdout), result: '' });
  stderr = 'jetski: no output produced — a tool required the "command" permission that headless mode cannot prompt for';
}
// 没登录时三家的原话。codex、claude 是 2026-12-26 实测 0.180.0 和 2.1.358 录的
if (mode === 'signed-out') {
  stdout = vendor === 'claude'
    ? JSON.stringify({ ...JSON.parse(stdout), is_error: true, result: 'Not logged in · Please run /login', terminal_reason: 'api_error' }) : '';
  stderr = { claude: '', codex: 'Error: Not logged in. Run `codex login` or set CODEX_API_KEY.\n',
    agy: 'Authentication required. Please visit the URL to log in: https://login.example.invalid/?state=one-time\n' }[vendor];
  code = 1;
}
// Codex 的原因在事件里，标准错误里只有一段不相干的提醒（同一天实测）
if (mode === 'missing-key') {
  stdout = '{"type":"thread.started","thread_id":"t"}\n{"type":"error","message":"Missing environment variable: `RELAY_API_KEY`."}\n'
    + '{"type":"turn.failed","error":{"message":"Missing environment variable: `RELAY_API_KEY`."}}\n';
  stderr = 'WARNING: This thread is configured to ask a human for approval.' + ' chatter'.repeat(1000);
  code = 1;
}
process.stdout.write(stdout);
process.stderr.write(stderr);
process.exitCode = code;
