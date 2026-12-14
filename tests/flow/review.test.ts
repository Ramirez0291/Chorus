import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { FlowService } from '../../src/flow/index.js';
import { emptySession } from '../../src/flow/extractors/log-utils.js';
import { CommitAttribution, type EditSource, type NormalizedEdit } from '../../src/flow/attribution.js';
import { emptyGit, type GitCommit } from '../../src/flow/extractors/git.js';
import { weekBounds, weeklyActivity, type WeekProject } from '../../src/flow/week.js';
import { MemoryStore } from '../../src/memory/store.js';

const dirs: string[] = [];
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(),'chorus-review-'));
  dirs.push(root);
  const home = path.join(root,'home');
  const repo = path.join(root,'notebook');
  const logs = path.join(root,'logs');
  for (const dir of [home,repo,logs]) mkdirSync(dir);
  return { home,repo,logs };
}
afterEach(() => {
  for (const root of dirs.splice(0)) rmSync(root,{ recursive:true,force:true });
});

it('两个来源编辑同一文件，分开计人、合并路径，按调用去重，与读取顺序无关', () => {
  const {repo} = fixture();
  const now = Date.now();
  const a = emptySession('claude','abc','');
  const b = emptySession('codex','abc','');
  const edit = { path:'doc.ts', at:now, callId:'tool', kind:'code_file' as const, insertions:1, deletions:0 };
  a.edits = [edit,edit,{ ...edit,callId:'tool2' }];
  b.edits = [{ ...edit,path:path.join(repo,'doc.ts') }];
  const project:WeekProject = {
    project:{ projectId:repo,name:'demo',repoRoot:null,gitCommonDir:null,isGitRepo:false },
    sessions:[a,b], chorus:{tasks:[],dispatches:[],board:[],approvals:[],audit:[],warnings:[]},
  };
  const review = () => weeklyActivity([project],weekBounds(now,0).slice(-4),now).projects[0]!;
  const first = review();
  project.sessions.reverse();
  expect(review()).toEqual(first);
  expect(first.days.at(-1)).toMatchObject({ files:1, actors:{claude:2,codex:1} });
  expect(first.digest.contributors.map(c => [c.actor,c.files])).toEqual([['claude',1],['codex',1]]);
});

it('首次打开补回历史，跨界请求只进原文，迟到的成功回执只算一次，决策只用可核实的工作记忆',async () => {
  const {home,repo,logs} = fixture();
  const now = Date.now();
  const start = weekBounds(now,0)[4]!;
  const file = path.join(logs,'test.jsonl');
  const row = (type:string,content:unknown,at:number) => JSON.stringify({type,cwd:repo,timestamp:new Date(at).toISOString(),message:{content}})+'\n';
  const write = (id:string) => ({type:'tool_use',id,name:'Edit',input:{file_path:id+'.ts'}});
  const receipt = (id:string,is_error:boolean) => ({type:'tool_result',tool_use_id:id,is_error,content:'result'});
  writeFileSync(file,row('user','先解释为什么',start-1) +
    row('assistant','因为日志已在本机，所以选择离线解析。',start+1) +
    row('assistant',[write('a'),write('b')],start+2) + row('user',[receipt('b',true)],start+3) +
    row('assistant','因为 password=examplevalue12345',start+4) +
    Array.from({length:16},(_,i)=>row('assistant','后续消息'+i,start+5+i)).join(''));
  const memory = new MemoryStore({ chorusHome:home,autoSyncCli:false });
  memory.init();
  try {
    for (const zone of ['work','private'] as const) memory.writeMemory({ summary:zone+' 方案',zone,
      type:'decision',content:'针对本机离线使用',evidence_level:'user_said',source_agent:'claude',
      project:'notebook',evidence_excerpt:'已确认',now:new Date(start+10_000),skipSync:true });
  } finally { memory.close(); }
  const service = new FlowService({ home, sources:{claude:[logs],codex:[],agy:[]},now:()=>now,reviewRepos:[] });
  try {
    const data = await service.week(0,3);
    const p = data.projects[0]!;
    expect(data.dates).toHaveLength(3);
    expect(p.digest.files).toBe(0);
    expect(p.digest.evidence.map(e=>e.kind)).toEqual(['answer','decision']);
    const refs = p.digest.evidence.map(e=>'ref' in e && typeof e.ref === 'string' && service.weekSource(e.ref));
    expect(refs[0]).toContain('先解释为什么');
    expect(refs[1]).toContain('work 方案');
    expect(JSON.stringify(data)).not.toContain('先解释为什么');
    expect(JSON.stringify([data,refs])).not.toMatch(/private 方案|examplevalue/);
    appendFileSync(file,row('user',[receipt('a',false),receipt('a',false)],start+30));
    const updated = await service.week(0,3);
    expect(updated.projects[0]!.digest.files).toBe(1);
    expect(updated.projects[0]!.days[0]!.count).toBe(p.days[0]!.count+1);
    expect(await service.week(0,3)).toEqual(updated);
  } finally { service.close(); }
});

it('重启后已知仓库没有近期会话也能发现新提交，不猜测贡献者，提交中的密钥不进入原文',async () => {
  const {home,repo,logs} = fixture();
  const git = (...args:string[]) => execFileSync('git',['-c','user.name=Test','-c','user.email=test@example.test',...args],{cwd:repo});
  git('init','-q','-b','main');
  const now = Date.now();
  writeFileSync(path.join(logs,'a.jsonl'),JSON.stringify({type:'user',cwd:repo,timestamp:new Date(now).toISOString(),message:{content:'看一下'}}));
  const first = new FlowService({home,reviewRepos:[],sources:{claude:[logs],codex:[],agy:[]}});
  try { expect((await first.week(0,3)).projects).toHaveLength(1); } finally { first.close(); }
  git('commit','--allow-empty','-qm','add notebook');
  git('commit','--allow-empty','-qm','password=examplevalue12345');
  const second = new FlowService({home,reviewRepos:[],sources:{claude:[],codex:[],agy:[]}});
  try {
    const data = await second.week(0,3);
    const digest = data.projects[0]!.digest;
    expect(digest).toMatchObject({commits:2,contributors:[],evidence:[]});
    expect(JSON.stringify(data)).not.toContain('examplevalue');
    const hidden = digest.outcomes.find(e=>e.text.includes('已隐藏'));
    expect(hidden).toBeDefined();
    expect(hidden).not.toHaveProperty('ref');
    const source = digest.outcomes.find(e=>'ref' in e)!;
    expect('ref' in source && second.weekSource(source.ref)).toContain('add notebook');
  } finally { second.close(); }
});

it.each(['并列','嵌套'])('%s仓库的回顾和协作图都只把已确认编辑归到目标仓库，原始对话留在原项目',async layout => {
  const {home,repo,logs} = fixture();
  const other = path.join(layout === '嵌套' ? repo : home,'other');
  mkdirSync(other);
  for (const cwd of [repo,other]) execFileSync('git',['init','-q'],{cwd});
  const memory = new MemoryStore({chorusHome:home,autoSyncCli:false});
  memory.init();
  try {
    memory.writeMemory({summary:'只在原项目显示这条记忆',zone:'work',type:'decision',content:'原项目约定',
      evidence_level:'user_said',source_agent:'codex',project:'notebook',session_pointer:'review',
      evidence_excerpt:'已确认',skipSync:true});
  } finally { memory.close(); }
  const timestamp = new Date().toISOString();
  const rows = [
    {type:'session_meta',payload:{id:'review',cwd:repo,git:{branch:'source-only'}}},
    {type:'event_msg',payload:{type:'user_message',message:'只在原项目显示这条请求'}},
    {type:'event_msg',payload:{type:'agent_message',message:'只在原项目显示这条回复'}},
    {type:'event_msg',payload:{type:'token_count',info:{total_token_usage:{input_tokens:10,output_tokens:5}}}},
    ...['completed','cancelled'].map(status=>({type:'item.completed',
      item:{type:'file_change',id:status,status,changes:[{path:path.join(other,status+'.ts')}]}})),
  ];
  writeFileSync(path.join(logs,'a.jsonl'),rows.map(r=>JSON.stringify({...r,timestamp})).join('\n'));
  const flow = new FlowService({home,reviewRepos:[],sources:{claude:[],codex:[logs],agy:[]}});
  try {
    const {projects} = await flow.week(0,3);
    expect(projects.find(p=>p.name==='notebook')!.digest.files).toBe(0);
    const target = projects.find(p=>p.name==='other')!;
    expect(target.digest.files).toBe(1);
    expect(target.digest.contributors[0]!.paths).toEqual(['completed.ts']);
    expect(JSON.stringify(target)).not.toContain('只在原项目');
    const graph = await flow.getProjectFlow({repoPath:target.path,days:7});
    expect(graph.artifacts).toMatchObject([{relPath:'completed.ts',editCount:1,branches:[]}]);
    expect(graph.stats.totalTokens).toBe(0);
    expect(JSON.stringify(graph)).not.toMatch(/只在原项目|source-only/);
    const original = await flow.getProjectFlow({repoPath:repo,days:7});
    expect(original.artifacts.map(a=>a.kind)).toEqual(['memory']);
    expect(original.stats.totalTokens).toBe(15);
    expect(JSON.stringify(original)).toContain('只在原项目显示这条请求');
    expect(JSON.stringify(original)).toContain('只在原项目显示这条记忆');
    const focused = await flow.getProjectFlow({sessionId:'review'});
    expect(focused.project.name).toBe('notebook');
    expect(focused.stats.filesOutput).toBe(0);
  } finally { flow.close(); }
});

it('不同项目中同名的 Claude 日志保留各自的上下文，镜像日志只展示一次', async () => {
  const {home,repo,logs} = fixture();
  const timestamp = new Date().toISOString();
  for (const folder of ['first','copy','second']) {
    const cwd = folder === 'second' ? home : repo;
    const dir = path.join(logs,folder);
    mkdirSync(dir);
    const lines = ['user','assistant'].map(type => JSON.stringify({timestamp,cwd,type,
      message:{content:path.basename(cwd)+' '+type}}));
    writeFileSync(path.join(dir,'shared.jsonl'),lines.join('\n'));
  }
  const flow = new FlowService({home,reviewRepos:[],sources:{claude:[logs],codex:[],agy:[]}});
  try {
    const {projects} = await flow.week(0,3);
    expect(projects).toHaveLength(2);
    for (const p of projects) {
      expect(p.days[2]!.count).toBe(2);
      const answer = p.days[2]!.events.find(e=>e.kind==='answer')!;
      expect('ref' in answer && flow.weekSource(answer.ref)).toContain(p.name+' user');
    }
  } finally { flow.close(); }
});

it('Antigravity 的未确认写入保留线索但不算成果，三天进展按日选取',async () => {
  const {home,repo,logs} = fixture();
  const now = Date.now();
  const days = weekBounds(now,0).slice(-4);
  const dir = path.join(logs,'conversation');
  mkdirSync(dir);
  const rows = [0,1,2,2,2,2].map((day,i) => JSON.stringify({type:'PLANNER_RESPONSE',cwd:repo,
    timestamp:new Date(day===2 ? now : days[day]!).toISOString(),text:'day '+day,
    tool_calls:i ? [] : [{name:'write_file',args:{Path:'draft.md'}}]}));
  writeFileSync(path.join(dir,'transcript.jsonl'),rows.join('\n'));
  const flow = new FlowService({home,now:()=>now,reviewRepos:[],sources:{claude:[],codex:[],agy:[logs]}});
  try {
    const p = (await flow.week(0,3)).projects[0]!;
    expect(p.digest.files).toBe(0);
    expect(p.days[0]!.events.some(e=>e.kind==='attempt')).toBe(true);
    expect(p.digest.outcomes.map(e=>e.text)).toEqual(['day 0','day 1','day 2']);
    expect((await flow.getProjectFlow({repoPath:repo})).artifacts).toHaveLength(0);
  } finally { flow.close(); }
});

it.each([false,true])('Antigravity 同一次写入的成功回执优先且只计一次，回执在前 %s',async reversed => {
  const {home,repo,logs} = fixture();
  const now = Date.now();
  const dir = path.join(logs,'conversation');
  mkdirSync(dir);
  const rows = [false,true,true].map((success,i) => JSON.stringify({
    type:'PLANNER_RESPONSE',cwd:repo,timestamp:new Date(now - (2-i)*1000).toISOString(),
    tool_calls:[{id:'write1',name:'write_file',args:{Path:success ? path.join(repo,'a.ts') : './a.ts'},
      result:success ? {success:true} : undefined}],
  }));
  writeFileSync(path.join(dir,'transcript.jsonl'),(reversed ? rows.reverse() : rows).join('\n'));
  const flow = new FlowService({home,now:()=>now,reviewRepos:[],sources:{claude:[],codex:[],agy:[logs]}});
  try {
    const p = (await flow.week(0,3)).projects[0]!;
    expect(p.digest.files).toBe(1);
    expect(p.days.flatMap(d=>d.events)).toMatchObject([{kind:'edit',at:now-1000,text:'a.ts'}]);
    const graph = await flow.getProjectFlow({repoPath:repo});
    expect(graph.artifacts).toMatchObject([{relPath:'a.ts',editCount:1,firstAt:now-1000}]);
  } finally { flow.close(); }
});

it('Codex 补丁区分文本成功、结构化失败和未知返回',async () => {
  const {home,repo,logs} = fixture();
  const timestamp = new Date().toISOString();
  const rows = [{type:'session_meta',payload:{id:'test',cwd:repo}},
    ...['Success. Updated the following files:',JSON.stringify({metadata:{exit_code:1}}),''].flatMap((output,i) => [
      {type:'response_item',payload:{type:'custom_tool_call',name:'apply_patch',call_id:'c'+i,
        input:'*** Begin Patch\n*** Add File: '+i+'.ts\n+demo\n*** End Patch'}},
      {type:'response_item',payload:{type:'custom_tool_call_output',call_id:'c'+i,output}},
    ])];
  writeFileSync(path.join(logs,'codex.jsonl'),rows.map(r=>JSON.stringify({...r,timestamp})).join('\n'));
  const flow = new FlowService({home,reviewRepos:[],sources:{claude:[],codex:[logs],agy:[]}});
  try {
    const p = (await flow.week(0,3)).projects[0]!;
    expect(p.digest.contributors[0]!.paths).toEqual(['0.ts']);
    expect(p.days[2]!.events).toContainEqual(expect.objectContaining({kind:'attempt',text:'2.ts'}));
    expect(JSON.stringify(p)).not.toContain('1.ts');
  } finally { flow.close(); }
});

function attributionFixture() {
  const git = emptyGit();
  const commit = (sha:string,at:number,file:string):GitCommit => ({
    sha,at,refs:[],subject:'',author:'',parents:[],edits:[{path:file,insertions:1,deletions:0}],
  });
  git.commits=[commit('a',2000,'one'),commit('b',4000,'two')];
  git.baseSha='b';
  git.ancestors.set('b',new Set(['a','b','c']));
  const edit = (file:string,at:number):NormalizedEdit => ({
    key:file,absPath:file,path:file,relPath:file,checkout:'repo',at,kind:'code_file',insertions:1,deletions:0,
  });
  const edits = [edit('one',1000),edit('two',3500)];
  const source:EditSource = {edits,node:{id:'s',laneId:'l',actor:'codex',at:1000,status:'ok',label:'s',kind:'session_turn'}};
  return {git,commit,edit,edits,source};
}

it('同一路径连续提交，后一次提交的文件匹配度更高也不能抢走前一次编辑', () => {
  const {git,commit,edit,source} = attributionFixture();
  const first = commit('a',2000,'one');
  first.edits.push({path:'unrelated',insertions:1,deletions:0});
  git.commits = [commit('b',4000,'one'),first];
  const edits = [edit('one',1000),edit('one',3500)];
  const matcher = new CommitAttribution(git);
  expect(matcher.batches({...source,edits},edits).map(b=>b.match?.commit.sha)).toEqual(['a','b']);
  expect(matcher.match(source,[edits[0]!])?.commit.sha).toBe('a');
});

it('同秒提交按路径区分，无法区分的同路径编辑不猜测归属', () => {
  const {git,commit,edit,source} = attributionFixture();
  git.commits = [commit('a',2000,'one'),commit('b',2000,'two')];
  const edits = [edit('one',1000),edit('two',1500)];
  const batches = () => new CommitAttribution(git).batches({...source,edits},edits);
  expect(batches().map(b=>b.match?.commit.sha)).toEqual(['a','b']);
  git.commits.push(commit('c',2000,'one'));
  expect(batches().map(b=>b.match?.commit.sha)).toEqual([undefined,'b']);
});

it('首次可达提交匹配度不足时留空，不能跳到更晚的提交', () => {
  const {git,commit,edit,source} = attributionFixture();
  const first = commit('a',2000,'one');
  first.edits.push(...['two','three','four','five'].map(path=>({path,insertions:1,deletions:0})));
  git.commits = [commit('b',4000,'one'),first];
  const matcher = new CommitAttribution(git);
  expect(matcher.match(source,[edit('one',1000)])).toBeNull();
  expect(matcher.match(source,[edit('one',1000),edit('two',1100)])?.commit.sha).toBe('a');
  git.ancestors.get('b')!.delete('a');
  expect(matcher.match(source,[edit('one',1000)])?.commit.sha).toBe('b');
});

it('同一会话多次提交，精确 SHA 不覆盖未提交的路径，歧义归因留空', () => {
  const {git,commit,edits,source} = attributionFixture();
  const matcher = new CommitAttribution(git);
  expect(matcher.batches(source,edits).map(b=>b.match?.commit.sha)).toEqual(['a','b']);
  const match = matcher.match({...source,sha:'a'},edits)!;
  expect(match.matched).toBe(1);
  expect(matcher.includes(match,edits[1]!)).toBe(false);
  git.commits.push(commit('c',2000,'one'));
  expect(new CommitAttribution(git).match(source,[edits[0]!])).toBeNull();
});
