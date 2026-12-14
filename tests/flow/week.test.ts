import { expect, it } from 'vitest';
import { weekBounds, weeklyActivity, type WeekProject } from '../../src/flow/week.js';
import { registerClient } from '../../src/panel/connect.js';
import type { runProcess } from '../../src/adapters/process.js';

it('本地自然日分桶，跨日会话按原时间显示，同日其他 Agent 的记录不会混入原文', () => {
  const now = new Date(2026,11,12,11).getTime();
  const bounds = weekBounds(now,0);
  expect(weekBounds(now,1)[7]).toBe(bounds[0]);
  const midnight = bounds[6]!;
  const project: WeekProject = {
    project:{projectId:'demo', name:'demo',repoRoot:null,gitCommonDir:null,isGitRepo:false},
    sessions:[{
      id:'A',vendor:'claude',sourcePath:'',workspacePaths:[],usage:null,startedAt:midnight-1,lastAt:midnight+2,
      anchors:[],spawns:[],messages:[],edits:[],
      turns:[
        {id:'u1',at:midnight-1,kind:'human',text:'为什么改？'},
        {id:'a1',at:midnight+1,kind:'agent',text:'原来的方案太慢了'},
        {id:'u2',at:midnight+2,kind:'human',text:'password=examplevalue12345'},
        {id:'u3',at:now+1,kind:'human',text:'未来'},
      ],
    }],
    chorus:{tasks:[],dispatches:[],audit:[],approvals:[],board:[],warnings:[]},
  };
  project.sessions.push({...project.sessions[0]!,id:'B',vendor:'codex',turns:[{id:'u1',at:midnight,kind:'human',text:'另一条请求'}]});
  const sources = new Map<string,string>();
  const data = weeklyActivity([project],bounds,now,sources);
  const days = data.projects[0]!.days;
  expect(days[5]!.count).toBe(1);
  expect(days[6]!.actors).toEqual({claude:1,human:2});
  expect(days[6]!.events).toContainEqual(expect.objectContaining({actor:'human',via:'codex',kind:'request'}));
  const reply = [...sources.values()].find(t => t.includes('太慢'));
  expect(reply).toContain('为什么改');
  expect(reply).not.toContain('另一条请求');
  expect(JSON.stringify([data,...sources.values()])).not.toContain('examplevalue');
  expect(weeklyActivity([project], weekBounds(now,1),now).projects).toHaveLength(0);
});

it('MCP 注册仅传固定参数，不覆盖已存在的同名服务',async () => {
  const calls: string[][] = [];
  let list = '';
  const invoke: typeof runProcess = async input => {
    calls.push(input.args);
    return { stdout:list, stderr:'',exitCode:0,pid:42,timedOut:false,interrupted:false,spawnError:null };
  };
  for (const vendor of ['claude','agy','codex'] as const) {
    await registerClient(vendor,'D:/Chorus Test',invoke,process.execPath);
    expect(calls.at(-1)).toEqual(['mcp','add',...(vendor==='claude'?['--scope','user']:[]),'chorus','--',process.execPath,process.execPath,'mcp','--agent',vendor,'--home','D:/Chorus Test']);
  }
  list = 'chorus  stdio';
  await expect(registerClient('agy','test',invoke,process.execPath)).rejects.toThrow('同名');
  expect(calls.at(-1)).toEqual(['mcp','list']);
});
