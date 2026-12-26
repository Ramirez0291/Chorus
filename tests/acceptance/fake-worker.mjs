// 假的 codex / claude 命令：读交接包，按角色回话。不联网，不调模型。
import { appendFileSync, readFileSync } from 'node:fs';

const [vendor, ...args] = process.argv.slice(2);
const prompt = readFileSync(0, 'utf8');
const resume = vendor === 'codex' ? (args[1] === 'resume' ? args[2] : null) : args.includes('--resume') ? args[args.indexOf('--resume') + 1] : null;
const session = resume ?? `${vendor}-${/你的角色：(\S+)/.exec(prompt)?.[1]}-${process.pid}`;
const who = session.split('-')[1];

let report = { status: 'done', summary: `${who}做完了` };
if (who === '界面') {
  report = resume
    ? { status: 'done', summary: `按「${/回复 来自 [^\]]*\] (.*)/.exec(prompt)?.[1]}」改好了` }
    : { status: 'question', summary: '卡在金额格式', messages: [{ to: 'api', body: '金额字段是什么格式？' }] };
}
if (who === '接口' && prompt.includes('金额字段是什么格式')) report = { status: 'done', summary: '整数分' };

await new Promise((r) => setTimeout(r, 100));
appendFileSync(process.env.FAKE_LOG, JSON.stringify({ who, resumed: resume !== null, worker: process.env.CHORUS_WORKER, summary: report.summary }) + '\n');
const text = `好的。<chorus-report>${JSON.stringify(report)}</chorus-report>`;
if (vendor === 'codex') {
  console.log(JSON.stringify({ type: 'thread.started', thread_id: session }));
  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } }));
  console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }));
} else console.log(JSON.stringify({ type: 'result', is_error: false, session_id: session, result: text }));
