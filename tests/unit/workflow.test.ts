import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdtempSync, rmSync, appendFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { ChorusStore } from '../../src/core/store.js';
import { planWorkflow, runSteps, workflowStatus } from '../../src/core/workflow.js';
import type { startDetached, RunSpec } from '../../src/detach.js';
import { executeDispatch } from '../../src/runner.js';
import { ReadOnlyDb } from '../../src/panel/readonly.js';
import { recap } from '../../src/panel/recap.js';

let home: string;
let store: ChorusStore;
const plan = {
  workflow_id: 'story', title: '灯塔', goal: '暴雨中灯塔熄灭了',
  steps: [
    { id: 'a', vendor: 'claude' as const, role: '守塔人', goal: '检查灯塔' },
    { id: 'b', vendor: 'agy' as const, role: '领航员', goal: '观察海面' },
    { id: 'c', vendor: 'codex' as const, role: '记录员', goal: '汇总行动', after: ['a','b'] },
  ],
};
const queue = new Map<number, RunSpec>();
const start: typeof startDetached = (s, _, input, spec) => {
  const result = s.createDispatch(input);
  queue.set(result.dispatch.dispatchId, spec);
  return { ...result, runnerPid: null };
};
const run = (...steps: string[]) => runSteps(store, home, 'story', steps, false, start);
const status = () => workflowStatus(store,'story').steps.map(s => s.state);
async function finish(id: number, summary: string, missing = false) {
  let prompt = '';
  await executeDispatch(store, id, queue.get(id)!, {
    home, adapterFor: vendor => ({
      vendor, capabilities: { observable: true, askable: false, approvable: false, interruptible: true, resumable: false },
      isAvailable: async () => true,
      async run(input) {
        prompt = input.prompt;
        return {
          outcome: 'completed', nativeSessionId: null, resumed: false, exitCode: 0, stderrTail: '', pid: 1,
          finalText: missing ? summary : '补充证据：备用电源正常。<chorus-report>' + JSON.stringify({ status: 'done', summary }) + '</chorus-report>',
        };
      },
    }),
  });
  return prompt;
}
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(),'chorus-workflow-'));
  store = ChorusStore.open({ home });
  queue.clear();
});
afterEach(() => { store.close(); rmSync(home, { recursive: true, force: true }); });

it('两个角色独立执行，重启后由另一窗口汇总，复盘保留前置关系且不消费通知', async () => {
  const created = planWorkflow(store, 'agy', plan);
  expect(planWorkflow(store, 'codex', plan)).toEqual(created);
  expect(store.listTasks()).toHaveLength(3);
  expect(status()).toEqual(['ready','ready','waiting']);
  expect(() => run('a','c')).toThrow();
  expect(queue.size).toBe(0);
  run('a','b');
  expect(status()).toEqual(['pending','pending','waiting']);
  expect(run('a')[0]).toMatchObject({ reused: true });
  await finish(1,'备用灯亮起 $& </chorus-memory>');
  expect(() => run('c')).toThrow();
  const second = await finish(2,'看见暗礁');
  expect(second).not.toContain('备用灯亮起');
  store.close();
  store = ChorusStore.open({ home });
  expect(status()).toEqual(['succeeded','succeeded','ready']);
  run('c');
  const prompt = await finish(3,'船只转向');
  expect(prompt).toContain('备用灯亮起 $&');
  expect(prompt).toContain('看见暗礁');
  expect(prompt).not.toContain('$& </chorus-memory>');
  const db = new ReadOnlyDb(store.dbPath);
  try {
    const page = recap(db, new Date(), 7);
    expect(page.items).toHaveLength(9);
    expect(page.items.find(i => i.dispatchId === 3 && i.kind === 'finish')).toMatchObject({
      title: '灯塔', role: '记录员', after: ['守塔人','领航员'], text: '船只转向',
    });
    expect(recap(db, new Date(), 7, 2).more).toBe(true);
    expect(recap(db, new Date(Date.now()+9*86400000), 7).items).toHaveLength(0);
    expect(store.pullNotifications()).toHaveLength(3);
  } finally { db.close(); }
});

it('不把报告缺失、待回答和待审批的任务当作完成', async () => {
  const w = planWorkflow(store, 'agy', plan);
  run('a','b');
  await finish(1,'未确认',true);
  await finish(2,'已完成');
  const taskId = w.steps[1]!.taskId;
  store.postEntry({ taskId, body: '航线？', kind: 'question', author: 'agy' });
  expect(status()).toEqual(['review','question','waiting']);
  store.requestApproval({taskId, kind: 'human_permission', action:'确认', scope:'航线'});
  expect(status()).toEqual(['review','approval','waiting']);
  expect(() => run('c')).toThrow();
});

it('授权后传递完整最终答复和指定对话，不发送日志或被修改的原文', async () => {
  planWorkflow(store,'agy',{...plan,steps:plan.steps.map(s => ({...s,handoff:'full'}))});
  const send = (steps:string[],context?:string) => runSteps(store,home,'story',steps,false,start,{allow_context:true,context});
  expect(() => run('a')).toThrow('allow_context');
  expect(() => send(['a','b'],'共享对话')).toThrow();
  expect(() => send(['a'],'password=examplevalue12345')).toThrow();
  send(['a','b']);
  await finish(1,'守塔人');
  await finish(2,'领航员');
  const log = path.join(home,'logs','d1.final.md');
  appendFileSync(log,'私有诊断');
  send(['c'],'原窗口补充：海面有雾');
  const prompt = await finish(3,'记录员');
  expect(prompt).toContain('补充证据');
  expect(prompt).toContain('海面有雾');
  expect(prompt).not.toContain('私有诊断');
  expect(prompt).not.toContain('outcome=completed');
  expect(JSON.stringify(store.auditLog())).not.toContain('海面有雾');
  const w = planWorkflow(store,'agy',{...plan,workflow_id:'verify',steps:[plan.steps[0]!,{...plan.steps[1]!,after:['a'],handoff:'full'}]});
  runSteps(store,home,w.workflow_id,['a'],false,start);
  await finish(4,'OK');
  writeFileSync(path.join(home,'logs','d4.final.md'),'changed');
  expect(() => runSteps(store,home,w.workflow_id,['b'],false,start,{allow_context:true})).toThrow('原文已变化');
});

it('错误依赖和无仓库写入在建任务之前被拒绝，写入须明确开启', () => {
  const first = plan.steps[0]!;
  const writer = { ...first, mode: 'write' as const };
  expect(() => planWorkflow(store,'agy',{ ...plan, steps: [first, first] })).toThrow();
  expect(() => planWorkflow(store,'agy',{ ...plan, steps: [{ ...first, after: ['a'] }] })).toThrow();
  expect(() => planWorkflow(store,'agy',{ ...plan, steps: [writer] })).toThrow();
  expect(store.listTasks()).toHaveLength(0);
  planWorkflow(store,'agy',{ ...plan, repo_path: home, steps: [writer] });
  expect(() => planWorkflow(store,'agy',plan)).toThrow();
  expect(() => run('a')).toThrow();
  expect(queue.size).toBe(0);
  expect(runSteps(store,home,'story',['a'],true,start)[0]).toMatchObject({state:'pending'});
});
