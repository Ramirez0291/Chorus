import { createInterface } from 'node:readline/promises';
import { insideWorker } from '../core/proc.js';
import { ChorusStore } from '../core/store.js';
import { ChorusError, VENDORS } from '../core/types.js';
import type { EvidenceLevel, SearchMemoryHit } from '../memory/schema.js';
import type { MemoryStore, TidyRun } from '../memory/store.js';
import { tally, type Suggestion } from '../memory/tidy.js';
import { askModel, type Asked } from '../tidy.js';

// chorus memory tidy：按规则整理一遍，再把拿不准的一对一对给本人看。
// 留哪条只能在真实终端里亲手选；Agent 的 shell 没有 TTY，只会看到清单。

const EVIDENCE: Record<EvidenceLevel, string> = {
  user_confirmed: '本人确认',
  user_said: '本人口述',
  agent_inferred: 'Agent 推断',
  imported: '外部导入',
  external: '外部内容',
};
const KIND = { conflict: '说法相反', alike: '可能重复' };

const flat = (text: string) => text.replace(/\s+/g, ' ').trim();

function itemLines(m: SearchMemoryHit, no: number): string[] {
  const about = [m.created_at.slice(0, 10), m.project || '通用', EVIDENCE[m.evidence_level], `确认 ${m.confirmations} 次`, m.id].join(' · ');
  return [`  ${no}  ${flat(m.summary)}`, `     ${about}`, ...(flat(m.content) === flat(m.summary) ? [] : [`     ${flat(m.content).slice(0, 200)}`])];
}

function pairText(s: Suggestion, i: number, total: number): string {
  return [`${i + 1}/${total}  ${KIND[s.kind]}：${s.why}`, ...s.items.flatMap((m, n) => itemLines(m, n + 1))].join('\n');
}

function mergedText({ merged }: TidyRun, dryRun: boolean): string {
  if (!merged.length) return '没有一字不差的重复条目。';
  const gone = merged.reduce((n, g) => n + g.gone.length, 0);
  return [
    `${dryRun ? '会合并' : '合并了'} ${gone} 条一字不差的，多出来的只标失效，不删除：`,
    ...merged.map((g) => `  ${flat(g.kept.summary)}（留 ${g.kept.id}，收掉 ${g.gone.map((m) => m.id).join('、')}）`),
  ].join('\n');
}

/** 一对一对问本人。返回处理了几对 */
export async function walk(mem: MemoryStore, open: Suggestion[], ask: (question: string) => Promise<string>, print: (text: string) => void): Promise<number> {
  let done = 0;
  for (const [i, s] of open.entries()) {
    const ids = [s.items[0].id, s.items[1].id] as const;
    // 前面刚收掉的，后面还会跟别的条目凑成一对
    if (ids.some((id) => (mem.getMemory(id)?.status ?? 'superseded') === 'superseded')) continue;
    print(`\n${pairText(s, i, open.length)}`);
    let answer: string;
    do answer = (await ask('留哪条？1 或 2，另一条标失效；b 都留着；回车跳过；q 不看了：')).trim().toLowerCase();
    while (!['1', '2', 'b', 'q', ''].includes(answer));
    if (answer === 'q') break;
    if (answer === '') continue;
    mem.settle(ids, answer === 'b' ? null : ids[Number(answer) - 1]!, 'human');
    done++;
  }
  return done;
}

export async function tidyCommand(mem: MemoryStore, home: string, opts: { dryRun?: boolean; ask?: string; json?: boolean }): Promise<number> {
  const vendor = VENDORS.find((v) => v === opts.ask);
  if (opts.ask !== undefined && !vendor) throw new ChorusError('invalid_input', `--ask 只能是 ${VENDORS.join(' / ')}`);
  if (vendor && opts.dryRun) throw new ChorusError('invalid_input', '--dry-run 只看不动，不能和 --ask 一起用');

  const run = mem.tidy({ dryRun: opts.dryRun });
  let asked: Asked | null = null;
  if (vendor) {
    const store = ChorusStore.open({ home });
    try {
      asked = askModel(store, mem, home, vendor);
    } finally {
      store.close();
    }
  }
  // 预演时，会合并掉的还没标失效，别又当成可能重复列一遍
  const going = new Set(run.merged.flatMap((g) => g.gone.map((m) => m.id)));
  const open = mem.suggestions().filter((s) => !s.items.some((m) => going.has(m.id)));
  const state = mem.tidyState();
  if (opts.json) {
    console.log(JSON.stringify({ merged: run.merged, suggestions: open, asked, state }, null, 2));
    return 0;
  }

  console.log(mergedText(run, opts.dryRun ?? false));
  if (vendor) {
    console.log(asked ? `请 ${vendor} 去看 ${asked.pairs} 对了（任务 ${asked.taskId}，只读），几分钟后再运行 chorus memory tidy 看它怎么说。` : '没有要问模型的。');
    return 0;
  }
  if (state.asked?.error) console.log(`上次请模型看，没问成：${state.asked.error}`);
  const apart = Object.values(state.opinions).filter((o) => o.verdict === 'different').length;
  if (apart) console.log(`模型看过、认为是两回事的 ${apart} 对，不列在下面。`);
  if (!open.length) {
    console.log('没有要你拿主意的。');
    return 0;
  }
  console.log(`${tally(open)}。`);

  if (opts.dryRun || insideWorker() || !process.stdin.isTTY || !process.stdout.isTTY) {
    console.log(open.map((s, i) => `\n${pairText(s, i, open.length)}`).join('\n'));
    console.log('\n留哪条由本人定：在终端里运行 chorus memory tidy，或者打开桌面应用的记忆页。');
    return 0;
  }
  if (open.some((s) => s.kind === 'alike' && !s.opinion)) console.log('拿不准的可以先请一家看看：chorus memory tidy --ask codex（用那家的额度，只读）。');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    // Ctrl+D 关掉输入时 question 不会返回，当成不看了
    const closed = new Promise<string>((resolve) => rl.once('close', () => resolve('q')));
    const done = await walk(mem, open, (q) => Promise.race([rl.question(q), closed]), (text) => console.log(text));
    if (done) console.log(`\n处理了 ${done} 对。标失效的都还在，chorus memory restore <id> 能恢复。`);
  } finally {
    rl.close();
  }
  return 0;
}
