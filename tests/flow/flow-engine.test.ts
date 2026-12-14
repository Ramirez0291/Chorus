import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { zstdCompressSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { ChorusStore } from '../../src/core/store.js';
import { recordActivity } from '../../src/core/activity.js';
import { ReadOnlyDb } from '../../src/panel/readonly.js';
import { NativeUsage } from '../../src/panel/native-usage.js';
import { FlowCacheDb, FlowService, ProjectResolver, exportFlowGraph, traceLineage } from '../../src/flow/index.js';
import { MemoryStore } from '../../src/memory/store.js';

const line = (obj: unknown) => JSON.stringify(obj) + '\n';
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_AUTHOR_NAME: 'Chorus Test', GIT_AUTHOR_EMAIL: 'test@chorus.local', GIT_COMMITTER_NAME: 'Chorus Test', GIT_COMMITTER_EMAIL: 'test@chorus.local' };
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE']) delete env[k];
  return execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Chorus Flow 引擎：多厂商日志抽取、项目归并、波次聚类、Git 归因与脱敏导出', () => {
  it('没有原生日志也能按客户端汇总会话，Git 现场独立于上报、历史和导出', async () => {
    const root = makeTempDir('chorus-activity-');
    const home = path.join(root, 'home');
    const project = path.join(root, 'project');
    mkdirSync(project);
    git(project, ['init', '-b', 'main']);
    writeFileSync(path.join(project, 'demo.ts'), 'first');
    git(project, ['add', 'demo.ts']);
    git(project, ['commit', '-m', 'init']);
    writeFileSync(path.join(project, 'demo.ts'), 'second');
    writeFileSync(path.join(project, '未归属.txt'), 'private');
    const store = ChorusStore.open({ home });
    const db = new ReadOnlyDb(path.join(home, 'chorus.db'));
    const sources = { claude: [], agy: [], codex: [] };
    const service = new FlowService({ home, sources });
    try {
      const before = await service.getProjectFlow({ repoPath: project });
      expect(before.workingChanges?.total).toBe(2);
      expect(before.workingChanges?.groups[0].files).toContain('未归属.txt');
      expect(before.artifacts).toEqual([]);
      expect(before.stats.sessions).toBe(0);
      const base = { client: 'work' as const, project, summary: '研究工作台' };
      const { session } = recordActivity(store, base);
      recordActivity(store, { ...base, session, summary: '调整标题', files: ['demo.ts', './demo.ts'] });
      recordActivity(store, { ...base, session, client: 'cowork', summary: '核对改动' });
      expect(store.listTasks()).toEqual([]);
      const usage = new NativeUsage(sources);
      const report = usage.report(new Date(), 7, undefined, db);
      expect(report.sessions).toHaveLength(2);
      expect(report.total.requests).toBe(0);
      const work = usage.report(new Date(), 7, 'codex', db).sessions;
      expect(work).toMatchObject([{ client: 'ChatGPT Work', cwd: project, title: base.summary }]);
      const graph = await service.getProjectFlow({ sessionId: work[0].id, days: 7 });
      expect(graph.stats.sessions).toBe(2);
      expect(graph.lanes.some(l => l.sublabel === 'Claude Cowork')).toBe(true);
      expect(graph.nodes.some(n => n.label === '调整标题')).toBe(true);
      expect(graph.artifacts).toMatchObject([{ relPath: 'demo.ts', editCount: 1, vendors: ['codex'] }]);
      expect(graph.edges.filter(e => e.kind === 'file_write')).toMatchObject([{ confidence: 'strong' }]);
      expect(exportFlowGraph(graph, 'json').content).not.toContain('未归属.txt');
      const today = (await service.week()).projects[0].days.at(-1)!;
      expect(today.files).toBe(1);
      expect(today.events).toContainEqual(expect.objectContaining({ actor: 'Claude Cowork', kind: 'activity', text: '核对改动' }));
      git(project, ['restore', 'demo.ts']);
      expect((await service.getProjectFlow({ repoPath: project })).workingChanges?.total).toBe(1);
    } finally {
      db.close();
      service.close();
      store.close();
    }
  });

  it('能把主仓与 Chorus worktree 归并到同一项目，并精确提取三厂商子代理、波次、记忆共振、诈尸拦截与 Git 合并树', async () => {
    const root = makeTempDir('chorus-flow-e2e-');
    const home = path.join(root, 'chorus-home');
    const repo = path.join(root, 'demo-repo');
    const claudeDir = path.join(root, 'claude-projects');
    const agyDir = path.join(root, 'agy-brain');
    const codexDir = path.join(root, 'codex-sessions');
    for (const d of [home, repo, claudeDir, agyDir, codexDir]) mkdirSync(d, { recursive: true });

    // 1. 初始化真实 Git 仓库 + base commit
    git(repo, ['init', '-b', 'main']);
    writeFileSync(path.join(repo, 'README.md'), '# Demo\n', 'utf8');
    mkdirSync(path.join(repo, 'src'), { recursive: true });
    writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const v = 1;\n', 'utf8');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-m', 'init']);

    // 2. 创建 Chorus 任务、记忆、跨厂派遣（含 worktree 提交 + 合并 + stale_dispatch）
    const baseMs = Date.now() - 20 * 60_000;
    const ts = (offsetSec: number) => new Date(baseMs + offsetSec * 1000).toISOString();
    let clock = new Date(baseMs);
    const store = ChorusStore.open({ home, now: () => clock });
    const memStore = new MemoryStore({ chorusHome: home, autoSyncCli: false });
    memStore.init();
    const mem = memStore.writeMemory({
      summary: '所有价格一律使用整数分存储',
      content: '避免浮点误差，展示层再格式化。',
      type: 'decision',
      zone: 'work',
      project: 'demo-repo',
      source_agent: 'agy',
      evidence_excerpt: '架构评审拍板',
      now: new Date(baseMs + 5_000),
      skipSync: true,
    });
    memStore.close();

    clock = new Date(baseMs + 10_000);
    const task = store.createTask({ title: '并发定价引擎', goal: '重构定价并验证并发安全', repoPath: repo, baseRef: 'main', coordinator: 'agy' });
    store.postEntry({ taskId: task.taskId, kind: 'contract', body: '金额必须用整数分', author: 'human' });

    // 2a. 创建真实 linked worktree（分支 chorus/<task>/d1）并在其上提交，再合入 main
    const wt1 = path.join(home, 'worktrees', task.taskId, 'd1');
    mkdirSync(path.dirname(wt1), { recursive: true });
    const branch1 = `chorus/${task.taskId}/d1`;
    git(repo, ['worktree', 'add', '-b', branch1, wt1, 'main']);
    writeFileSync(path.join(wt1, 'src', 'pricing.ts'), 'export const cents = (n: number) => Math.round(n * 100);\n', 'utf8');
    git(wt1, ['add', '-A']);
    git(wt1, ['commit', '-m', `chorus ${task.taskId} d1: add pricing`]);
    const commit1 = git(wt1, ['rev-parse', 'HEAD']);
    // 合并进 main
    git(repo, ['merge', '--no-ff', branch1, '-m', `Merge ${branch1}`]);

    // 2b. 第二个未合入的 worktree 分支（检验 unmerged 检测）
    const wt2 = path.join(home, 'worktrees', task.taskId, 'd2');
    const branch2 = `chorus/${task.taskId}/d2`;
    git(repo, ['worktree', 'add', '-b', branch2, wt2, 'main']);
    writeFileSync(path.join(wt2, 'src', 'draft.ts'), 'export const draft = true;\n', 'utf8');
    git(wt2, ['add', '-A']);
    git(wt2, ['commit', '-m', 'wip draft']);

    // 写入 d1（成功 + exact SHA + softMemoryIds）与 d2（被放弃 + 模拟 stale_dispatch 诈尸拦截）
    clock = new Date(baseMs + 20_000);
    const d1 = store.createDispatch({ taskId: task.taskId, vendor: 'codex', mode: 'write' }).dispatch;
    store.claimDispatch(task.taskId, d1.dispatchId, { pid: 9001, worktreePath: wt1 });
    clock = new Date(baseMs + 50_000);
    store.audit('run_finished', {
      taskId: task.taskId,
      dispatchId: d1.dispatchId,
      detail: {
        vendor: 'codex', mode: 'write', outcome: 'completed', exitCode: 0,
        handoff: { mode: 'fresh', estimatedTokens: 1200, includedEntries: 1, droppedEntries: 0, softMemoryIds: [mem.id] },
        resumed: false, usage: { inputTokens: 12000, cachedInputTokens: 4000, outputTokens: 1500, costUsd: null },
        model: 'gpt-5-codex', cwd: wt1,
      },
    });
    store.audit('write_checked', {
      taskId: task.taskId,
      dispatchId: d1.dispatchId,
      detail: { branch: branch1, filesChanged: 1, diffStat: ' src/pricing.ts | 1 +', commit: commit1, gates: [{ command: 'npm test', passed: true, exitCode: 0, timedOut: false, durationMs: 320, output: 'ok' }] },
    });
    store.reportDispatch(task.taskId, d1.dispatchId, { outcome: 'succeeded', summary: '完成定价模块', nativeSessionId: 'codex-thread-d1' });

    clock = new Date(baseMs + 60_000);
    const d2 = store.createDispatch({ taskId: task.taskId, vendor: 'claude', mode: 'write' }).dispatch;
    store.claimDispatch(task.taskId, d2.dispatchId, { pid: 9002, worktreePath: wt2 });
    store.requestApproval({ taskId: task.taskId, dispatchId: d2.dispatchId, kind: 'human_permission', action: 'run deploy', scope: wt2, ttlMinutes: 60 });
    clock = new Date(baseMs + 70_000);
    store.abandonDispatch(task.taskId, d2.dispatchId, 'superseded');
    try {
      store.reportDispatch(task.taskId, d2.dispatchId, { outcome: 'succeeded', summary: 'zombie return' });
    } catch { /* expected stale_dispatch */ }
    store.close();

    // 3. 构造 Antigravity 主会话 + 4 个并行调研子代理（触发 DeepSearch BurstWave）+ 1 份文档 Artifact + 含密钥摘要测试脱敏
    const agyMainId = '11111111-1111-1111-1111-111111111111';
    const agyMainLogs = path.join(agyDir, agyMainId, '.system_generated', 'logs');
    const agyMainSubs = path.join(agyDir, agyMainId, '.system_generated', 'subagents');
    const agyMainMsgs = path.join(agyDir, agyMainId, '.system_generated', 'messages');
    for (const d of [agyMainLogs, agyMainSubs, agyMainMsgs]) mkdirSync(d, { recursive: true });

    const subIds = [
      { id: '22222222-2222-2222-2222-222222222201', role: 'Codebase Researcher', chars: 4200, ok: true },
      { id: '22222222-2222-2222-2222-222222222202', role: 'Paper Research Agent', chars: 3800, ok: true },
      { id: '22222222-2222-2222-2222-222222222203', role: 'Security Audit Agent', chars: 2900, ok: true },
      { id: '22222222-2222-2222-2222-222222222204', role: 'Empty Explorer', chars: 0, ok: false },
    ];
    const repoUri = pathToFileURL(repo).href;
    const parentRows = [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: ts(0), content: '帮我做 DeepSearch 调研并重构定价，不要泄露 sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ123456' },
      {
        step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: ts(3),
        model: 'gemini-4-neon', input_tokens: 10000, cache_read_tokens: 4000, output_tokens: 800,
        tool_calls: subIds.map((s) => ({ name: 'invoke_subagent', args: { TypeName: 'research', Role: s.role, Prompt: `Research ${s.role}` } })),
      },
      ...subIds.map((s, idx) => ({
        step_index: 2 + idx, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: ts(4 + idx),
        content: JSON.stringify({ conversationId: s.id, workspaceUris: [repoUri] }),
      })),
      {
        step_index: 10, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: ts(40),
        model: 'gemini-4-neon', input_tokens: 18000, cache_read_tokens: 9000, output_tokens: 1200,
        content: '综合 4 路调研结果，结论已落盘。',
        tool_calls: [{ name: 'write_file', result: { success: true }, args: { Path: path.join(repo, 'design-plan.md'), Content: '# Plan', ArtifactMetadata: { UserFacing: true, Summary: '架构计划' } } }],
      },
    ];
    writeFileSync(path.join(agyMainLogs, 'transcript_full.jsonl'), parentRows.map(line).join(''), 'utf8');

    for (const [idx, s] of subIds.entries()) {
      writeFileSync(path.join(agyMainSubs, `${s.id}.json`), JSON.stringify({
        conversationId: s.id,
        subagentDescriptor: { typeName: 'research', role: s.role },
        state: s.ok ? 'SUBAGENT_STATE_COMPLETED' : 'SUBAGENT_STATE_FAILED',
        spawnStepIndex: 2 + idx,
        workspaceUris: [repoUri],
      }), 'utf8');
      const childLogs = path.join(agyDir, s.id, '.system_generated', 'logs');
      mkdirSync(childLogs, { recursive: true });
      writeFileSync(path.join(childLogs, 'transcript_full.jsonl'),
        line({ step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', created_at: ts(4 + idx), content: `[Message] sender=${agyMainId}` }) +
        line({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: s.ok ? 'DONE' : 'ERROR', created_at: ts(18 + idx * 2), model: 'gemini-4-flash', input_tokens: 4000, output_tokens: 500, content: s.chars ? 'x'.repeat(s.chars) : '' }),
        'utf8');
      if (s.ok) {
        writeFileSync(path.join(agyMainMsgs, `msg-${idx}.json`), JSON.stringify({
          id: `msg-${idx}`, sender: s.id, recipient: agyMainId, timestamp: ts(22 + idx * 2),
          content: 'y'.repeat(s.chars),
          sourceMetadata: { tool: { toolCall: { name: 'send_message' } } },
        }), 'utf8');
      }
    }

    // 4. 构造 Claude Code 主会话（含 subagents/meta.json + file-history-delta + Edit → 原生修改 app.ts 后由人工提交）
    const claudeProj = path.join(claudeDir, 'demo-proj');
    const claudeSid = 'claude-sess-001';
    const claudeSubs = path.join(claudeProj, claudeSid, 'subagents');
    mkdirSync(claudeSubs, { recursive: true });
    writeFileSync(path.join(claudeProj, `${claudeSid}.jsonl`),
      line({ type: 'user', uuid: 'u1', sessionId: claudeSid, cwd: repo, gitBranch: 'main', timestamp: ts(80), origin: { kind: 'human' }, message: { role: 'user', content: '顺手把 app.ts 版本升到 2' } }) +
      line({ type: 'assistant', uuid: 'a1', sessionId: claudeSid, cwd: repo, gitBranch: 'main', timestamp: ts(82), message: { id: 'm1', model: 'claude-opus-5-5', usage: { input_tokens: 3000, cache_read_input_tokens: 1500, output_tokens: 400 }, content: [
        { type: 'tool_use', id: 'toolu_agent_1', name: 'Agent', input: { description: 'Check app.ts callers', subagent_type: 'Explore' } },
        { type: 'tool_use', id: 'toolu_edit_1', name: 'Edit', input: { file_path: path.join(repo, 'src', 'app.ts'), old_string: '1', new_string: '2' } },
      ] } }) +
      line({ type: 'user', uuid: 'u2', sessionId: claudeSid, cwd: repo, gitBranch: 'main', timestamp: ts(90), toolUseResult: { status: 'completed', agentId: 'subc1', totalTokens: 2100 }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_agent_1', content: 'Found 2 callers </script><img src=x>' }] } }) +
      line({ type: 'user', timestamp: ts(89), message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_edit_1', content: 'File updated' }] } }) +
      line({ type: 'file-history-delta', timestamp: ts(85), trackingPath: 'src\\app.ts', backup: { realParentDir: path.join(repo, 'src'), version: 1 } }),
      'utf8');
    writeFileSync(path.join(claudeSubs, 'agent-subc1.meta.json'), JSON.stringify({
      agentType: 'Explore', description: 'Check app.ts callers', toolUseId: 'toolu_agent_1', spawnDepth: 1, requestShape: 'foreground', model: 'claude-haiku-5-5', finished: true,
    }), 'utf8');
    writeFileSync(path.join(claudeSubs, 'agent-subc1.jsonl'),
      line({ type: 'assistant', isSidechain: true, agentId: 'subc1', sessionId: claudeSid, cwd: repo, timestamp: ts(88), message: { id: 'ms1', model: 'claude-haiku-5-5', usage: { input_tokens: 1200, output_tokens: 300 }, content: [{ type: 'text', text: 'Found 2 callers' }] } }),
      'utf8');

    // 原生编辑 app.ts 后由人工提交到 main（测试 Tier 2 strong 归因）
    writeFileSync(path.join(repo, 'src', 'app.ts'), 'export const v = 2;\n', 'utf8');
    git(repo, ['add', 'src/app.ts']);
    git(repo, ['commit', '-m', 'bump app version to 2']);

    // 5. 构造 Zstd 压缩的 Codex rollout (.jsonl.zst) 位于 worktree wt1（验证 worktree 归一化 + zstd 解压 + FileChange！）
    const codexRaw =
      line({ timestamp: ts(22), type: 'session_meta', payload: { id: 'codex-thread-d1', session_id: 'codex-thread-d1', cwd: wt1, source: 'exec', git: { branch: branch1, commit_hash: commit1 } } }) +
      line({ timestamp: ts(25), type: 'event_msg', payload: { type: 'item_completed', item: { type: 'UserMessage', id: 'um1', content: [{ type: 'text', text: '实现整数分 pricing' }] } } }) +
      line({ timestamp: ts(35), type: 'event_msg', payload: { type: 'item_completed', item: { type: 'FileChange', id: 'fc1', status: 'completed', changes: { [path.join(wt1, 'src', 'pricing.ts')]: { type: 'add', unified_diff: '+export const cents = (n: number) => Math.round(n * 100);\n' } } } } }) +
      line({ timestamp: ts(45), type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { total_tokens: 13500 }, last_token_usage: { input_tokens: 12000, cached_input_tokens: 4000, output_tokens: 1500 } } } }) +
      line({ timestamp: ts(48), type: 'event_msg', payload: { type: 'task_complete', turn_id: 't1', last_agent_message: 'done' } });
    writeFileSync(path.join(codexDir, 'rollout-2026-12-12T01-00-00-codex-thread-d1.jsonl.zst'), zstdCompressSync(Buffer.from(codexRaw, 'utf8')));

    // 验证 ProjectResolver 将主仓和 worktree 归并到同一 projectId
    const resolver = new ProjectResolver();
    const pMain = await resolver.resolve(repo);
    const pWt = await resolver.resolve(wt1);
    expect(pMain.isGitRepo).toBe(true);
    expect(pWt.projectId).toBe(pMain.projectId);

    // 6. 运行 FlowService
    const service = new FlowService({
      home,
      userHome: root,
      cache: new FlowCacheDb(':memory:'),
      sources: { claude: [claudeDir], agy: [agyDir], codex: [codexDir] },
      now: () => baseMs + 120_000,
    });
    try {
      const projects = await service.listProjects({ days: 7 });
      const demo = projects.find((p) => p.projectId === pMain.projectId);
      expect(demo).toBeDefined();
      expect(demo!.unmergedBranches).toBe(1);

      const graph = await service.getProjectFlow({ repoPath: repo, days: 7 });
      expect(graph.project.projectId).toBe(pMain.projectId);
      // 3 厂商全部汇聚进同一个 Project
      expect(graph.project.vendors).toEqual(expect.arrayContaining(['agy', 'claude', 'codex']));
      // Agy 4 子代理（无重复鬼影）+ Claude 1 子代理 = 5 子代理
      expect(graph.stats.subagents).toBe(5);
      // Agy 真实 token 非零
      expect(graph.stats.byVendor.agy.tokens).toBeGreaterThan(0);
      // 自动聚出 DeepSearch 波次，且识别出失败空跑的 Empty Explorer 为 pruned
      expect(graph.waves.length).toBeGreaterThanOrEqual(1);
      const wave = graph.waves[0]!;
      expect(wave.memberCount).toBe(4);
      expect(wave.topContributors.length).toBeGreaterThanOrEqual(1);
      expect(wave.prunedIds.length).toBeGreaterThanOrEqual(1);
      // 跨厂派遣、诈尸拦截、记忆共振、文档产物、待审批全部命中
      expect(graph.stats.staleFenced).toBe(1);
      expect(graph.stats.memoryLinks).toBeGreaterThanOrEqual(1);
      expect(graph.stats.docArtifacts).toBeGreaterThanOrEqual(1);
      expect(graph.stats.approvalsPending).toBe(1);
      // Git 河道：包含 exact SHA 边、strong 原生归因边、git_merge 边
      expect(graph.edges.some((e) => e.kind === 'file_to_commit' && e.confidence === 'exact')).toBe(true);
      expect(graph.edges.some((e) => e.kind === 'file_to_commit' && e.confidence === 'strong')).toBe(true);
      expect(graph.edges.some((e) => e.kind === 'git_merge')).toBe(true);

      // 双向血缘与节点详情（含安全审批/合并命令）
      const commitNode = graph.nodes.find((n) => n.kind === 'git_commit' && n.commitSha === commit1);
      expect(commitNode).toBeDefined();
      const lineage = traceLineage(graph, commitNode!.id);
      expect(lineage.upstreamIds.length).toBeGreaterThan(0);

      const approvalNode = graph.nodes.find((n) => n.kind === 'human_approval');
      expect(approvalNode).toBeDefined();
      const approvalDetail = await service.getNodeDetail({ projectId: graph.project.projectId, nodeId: approvalNode!.id, days: 7 });
      expect(approvalDetail.actions.some((a) => a.command.includes('approve'))).toBe(true);

      // 四种格式导出 + 密钥脱敏 + 防 </script> 闭合注入
      for (const fmt of ['svg', 'html', 'mermaid', 'json'] as const) {
        const exp = exportFlowGraph(graph, fmt, { redact: true });
        expect(exp.content.length).toBeGreaterThan(50);
        expect(exp.content).not.toContain('sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ123456');
        expect(exp.redactedSecrets).toBeGreaterThanOrEqual(1);
        if (fmt === 'html') {
          expect(exp.content).not.toContain('Found 2 callers </script>');
        }
      }
    } finally {
      service.close();
    }
  });
});
