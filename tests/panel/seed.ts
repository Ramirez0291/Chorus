import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { applyConfigPatch } from '../../src/core/config.js';
import { ChorusStore } from '../../src/core/store.js';
import { ChorusError } from '../../src/core/types.js';
import { MemoryStore } from '../../src/memory/store.js';

// 面板的演示数据：五个任务，覆盖面板要呈现的每一种状态（运行中、待审批、追问、门禁失败、熔断、结果未知、
// 被替换后迟到回报被拒、已完成）。全部走 ChorusStore 的正常接口写入，和真实运行留下的数据同构。
// 仓库路径、提交号、会话 id 都是编的，只用于展示。

export interface SeedResult {
  home: string;
  tasks: Record<'checkout' | 'logrotate' | 'upgrade' | 'export' | 'readme', string>;
  dispatches: Record<string, number>;
  pendingApprovalId: string;
}

export function seedPanelDemo(home: string, base = new Date()): SeedResult {
  let clock = new Date(base);
  const at = (minutesAgo: number) => {
    clock = new Date(base.getTime() - minutesAgo * 60_000);
  };
  const store = ChorusStore.open({ home, now: () => clock });
  const logs = path.join(home, 'logs');
  mkdirSync(logs, { recursive: true });
  const log = (id: number, ext: string, text: string) => writeFileSync(path.join(logs, `d${id}.${ext}`), text, 'utf8');
  const d: Record<string, number> = {};

  const run = (taskId: string, id: number, detail: Record<string, unknown>) => store.audit('run_finished', { taskId, dispatchId: id, detail });
  const start = (taskId: string, vendor: 'codex' | 'agy' | 'claude', mode: 'read' | 'write', minutesAgo: number, opts: { replace?: boolean } = {}) => {
    at(minutesAgo);
    const { dispatch } = store.createDispatch({ taskId, vendor, mode, replace: opts.replace });
    store.claimDispatch(taskId, dispatch.dispatchId, { pid: 40000 + dispatch.dispatchId });
    if (mode === 'write') store.markRunning(taskId, dispatch.dispatchId, { worktreePath: path.join(home, 'worktrees', taskId, `d${dispatch.dispatchId}`) });
    store.audit('worker_spawned', { taskId, dispatchId: dispatch.dispatchId, detail: { pid: 50000 + dispatch.dispatchId, vendor } });
    return dispatch.dispatchId;
  };

  // ---- 1. 结账页：成功的写派遣 → 只读复查提了问题 → 正在跑的写派遣申请审批 ----
  at(120);
  const checkout = store.createTask({
    title: '结账页改版：会员价与折扣码',
    goal: '把会员价和折扣码的叠加规则做进结账页，窄屏下价格区不能换行错位。',
    repoPath: 'D:/shop',
    gates: ['npm test'],
    coordinator: 'claude-code',
  }).taskId;
  store.postEntry({ taskId: checkout, kind: 'contract', body: '会员价和折扣码不能叠加，取对用户更优惠的一个。', author: 'claude-code' });
  store.postEntry({ taskId: checkout, kind: 'contract', body: '金额一律用整数分计算，显示时再格式化成元。', author: 'claude-code' });

  d.checkoutWrite = start(checkout, 'codex', 'write', 95);
  at(82);
  run(checkout, d.checkoutWrite, {
    vendor: 'codex', mode: 'write', outcome: 'completed', exitCode: 0,
    handoff: { mode: 'fresh', estimatedTokens: 4210, includedEntries: 2, droppedEntries: 0 },
    resumed: false, usage: { inputTokens: 48200, cachedInputTokens: 30100, outputTokens: 3900, costUsd: null },
    model: null, timeoutMs: 1_200_000, instruction: '先写 bestPrice()，再接到结账页。', cwd: path.join(home, 'worktrees', checkout, `d${d.checkoutWrite}`),
  });
  store.postEntry({ taskId: checkout, kind: 'milestone', body: 'bestPrice() 已接入结账页，会员价与折扣码取较低者。', author: `codex#d${d.checkoutWrite}`, dispatchId: d.checkoutWrite });
  const stat = ' src/pricing.ts       | 42 ++++++++++++\n src/checkout.tsx     | 18 +++---\n test/pricing.test.ts | 61 ++++++++++++++++\n 3 files changed, 115 insertions(+), 6 deletions(-)';
  store.audit('write_checked', {
    taskId: checkout, dispatchId: d.checkoutWrite,
    detail: { branch: `chorus/${checkout}/d${d.checkoutWrite}`, filesChanged: 3, diffStat: stat, commit: 'a3f9c21', gates: [{ command: 'npm test', passed: true, exitCode: 0, timedOut: false, durationMs: 41200, output: 'Test Files  4 passed (4)\n     Tests  31 passed (31)' }] },
  });
  store.postEntry({ taskId: checkout, kind: 'artifact_ref', body: `d${d.checkoutWrite} 改动 3 个文件，待协调者验收合并。\n${stat}`, refs: [`chorus/${checkout}/d${d.checkoutWrite}`, 'a3f9c21'], author: 'chorus', dispatchId: d.checkoutWrite });
  store.reportDispatch(checkout, d.checkoutWrite, { outcome: 'succeeded', summary: '新增 src/pricing.ts 的 bestPrice()，结账页改用它；补了 12 个用例，npm test 通过。', nativeSessionId: 'th-demo-codex-0001' });
  store.confirmDelivery({ taskId: checkout, vendor: 'codex', workdir: path.join(home, 'worktrees', checkout, `d${d.checkoutWrite}`), nativeSessionId: 'th-demo-codex-0001', uptoSeq: store.lastSeq(checkout), dispatchId: d.checkoutWrite });
  log(d.checkoutWrite, 'final.md', '改完了：\n\n- src/pricing.ts 新增 bestPrice(member, coupon)，返回整数分；\n- src/checkout.tsx 改用 bestPrice()；\n- test/pricing.test.ts 补了 12 个用例。\n\n<chorus-report>{"status":"done","summary":"新增 bestPrice()","milestones":[],"questions":[],"artifacts":[],"needs_approval":[]}</chorus-report>\n\n<!-- outcome=completed exit=0 session=th-demo-codex-0001 -->\n');
  log(d.checkoutWrite, 'diff', [
    'diff --git a/src/pricing.ts b/src/pricing.ts', 'new file mode 100644', '--- /dev/null', '+++ b/src/pricing.ts', '@@ -0,0 +1,6 @@',
    '+// 金额一律用整数分', '+export function bestPrice(memberCents: number, couponCents: number): number {', '+  return Math.min(memberCents, couponCents);', '+}',
    'diff --git a/src/checkout.tsx b/src/checkout.tsx', '--- a/src/checkout.tsx', '+++ b/src/checkout.tsx', '@@ -10,3 +10,3 @@',
    '-  const total = member ? memberPrice : price - coupon;', '+  const total = bestPrice(memberPrice, price - coupon);', '   return <Price cents={total} />;', '',
  ].join('\n'));

  d.checkoutReview = start(checkout, 'claude', 'read', 70);
  at(66);
  run(checkout, d.checkoutReview, {
    vendor: 'claude', mode: 'read', outcome: 'completed', exitCode: 0,
    handoff: { mode: 'fresh', estimatedTokens: 3880, includedEntries: 5, droppedEntries: 0 },
    resumed: false, usage: { inputTokens: 51000, cachedInputTokens: 26000, outputTokens: 900, costUsd: 0.0412 },
    model: 'claude-sonnet-5-5', timeoutMs: 1_200_000, instruction: null, cwd: path.join(home, 'worktrees', checkout, `d${d.checkoutWrite}`),
  });
  store.postEntry({ taskId: checkout, kind: 'question', body: '会员日的双倍积分能和折扣码同时用吗？目前代码按「不能」处理。', author: `claude#d${d.checkoutReview}`, dispatchId: d.checkoutReview });
  store.reportDispatch(checkout, d.checkoutReview, { outcome: 'succeeded', summary: '（有问题待回答）实现符合两条硬约束；会员日双倍积分和折扣码的关系没写清楚。', nativeSessionId: 'demo-claude-session-0001' });

  d.checkoutRunning = start(checkout, 'codex', 'write', 6);
  at(4);
  const approval = store.requestApproval({
    taskId: checkout, dispatchId: d.checkoutRunning, kind: 'human_permission',
    action: '运行 npm install decimal.js', scope: '本次派遣的 worktree（D:/shop 的副本）', ttlMinutes: 60,
  });

  // ---- 2. 日志轮转：agy 写完门禁没过 ----
  at(50);
  const logrotate = store.createTask({ title: '日志轮转脚本', goal: '按天切分 app.log，保留 14 天，旧文件压缩成 .gz。', repoPath: 'D:/ops-scripts', gates: ['npm test'], coordinator: 'codex' }).taskId;
  store.postEntry({ taskId: logrotate, kind: 'contract', body: '只删 14 天以前的文件，永远不碰当天的 app.log。', author: 'codex' });
  d.logrotateWrite = start(logrotate, 'agy', 'write', 40);
  at(31);
  run(logrotate, d.logrotateWrite, {
    vendor: 'agy', mode: 'write', outcome: 'completed', exitCode: 0,
    handoff: { mode: 'fresh', estimatedTokens: 2950, includedEntries: 1, droppedEntries: 0 },
    resumed: false, usage: { inputTokens: 88000, cachedInputTokens: 61000, outputTokens: 5200, costUsd: null },
    model: null, timeoutMs: 1_200_000, instruction: null, cwd: path.join(home, 'worktrees', logrotate, `d${d.logrotateWrite}`),
  });
  const gateOut = ' FAIL  test/rotate.test.js > keeps 14 days\n AssertionError: expected 15 to be 14\n Tests  1 failed | 6 passed (7)';
  store.audit('write_checked', {
    taskId: logrotate, dispatchId: d.logrotateWrite,
    detail: { branch: `chorus/${logrotate}/d${d.logrotateWrite}`, filesChanged: 2, diffStat: ' rotate.js            | 37 +++++++++++\n test/rotate.test.js  | 22 +++++++\n 2 files changed, 59 insertions(+)', commit: null, gates: [{ command: 'npm test', passed: false, exitCode: 1, timedOut: false, durationMs: 8300, output: gateOut }] },
  });
  store.reportDispatch(logrotate, d.logrotateWrite, { outcome: 'failed', summary: '写好了 rotate.js 和用例。', error: `gate_blocked: \`npm test\` exit=1\n${gateOut}`, nativeSessionId: 'demo-agy-conv-0001' });
  log(d.logrotateWrite, 'diff', ['diff --git a/rotate.js b/rotate.js', 'new file mode 100644', '--- /dev/null', '+++ b/rotate.js', '@@ -0,0 +1,3 @@', '+const KEEP_DAYS = 14;', '+// 删掉 KEEP_DAYS 天以前的 app-YYYYMMDD.log.gz', '+export function rotate(dir) {}', ''].join('\n'));

  // ---- 3. 依赖升级：连续失败 3 次，熔断 ----
  at(300);
  const upgrade = store.createTask({ title: '依赖升级到 Node 24', goal: '把 CI 和 engines 升到 Node 24，修掉随之而来的类型错误。', repoPath: 'D:/api-server', gates: ['npm run typecheck', 'npm test'], coordinator: 'claude-code' }).taskId;
  const fail = (vendor: 'codex' | 'claude', minutesAgo: number, error: string) => {
    const id = start(upgrade, vendor, 'write', minutesAgo);
    at(minutesAgo - 3);
    store.reportDispatch(upgrade, id, { outcome: 'failed', error });
    return id;
  };
  d.upgrade1 = fail('codex', 280, 'timeout: 超时被终止（exit=1）');
  d.upgrade2 = fail('codex', 240, 'start_failed: 拉不起 worker（exit=null）\nspawn codex ENOENT');
  d.upgrade3 = fail('claude', 200, 'gate_blocked: `npm run typecheck` exit=2\nsrc/server.ts(41,7): error TS2322');

  // ---- 4. 导出报表：runner 进程没了，结果未知 ----
  at(30);
  const exportTask = store.createTask({ title: '导出月度报表 CSV', goal: '把订单按月汇总导出成 CSV，字段和财务给的模板一致。', repoPath: 'D:/reports', gates: [], coordinator: 'claude-code' }).taskId;
  d.exportWrite = start(exportTask, 'claude', 'write', 25);
  at(12);
  store.markUnknown(exportTask, d.exportWrite, 'runner 进程 40014 已不在，结果未知');

  // ---- 5. README 翻译：被新派遣替换，旧派遣迟到的回报被围栏拒绝；已完成 ----
  at(600);
  const readme = store.createTask({ title: 'README 翻译成日文', goal: '把 README 翻成日文版 README.ja.md，术语表沿用 docs/glossary.md。', repoPath: 'D:/oss-tool', gates: [], coordinator: 'agy' }).taskId;
  d.readmeOld = start(readme, 'agy', 'write', 580);
  d.readmeNew = start(readme, 'claude', 'write', 560, { replace: true });
  at(540);
  try {
    store.reportDispatch(readme, d.readmeOld, { outcome: 'succeeded', summary: '翻译完成（迟到）' });
  } catch (err) {
    if (!(err instanceof ChorusError && err.code === 'stale_dispatch')) throw err;
  }
  const ok = store.requestApproval({ taskId: readme, dispatchId: d.readmeNew, kind: 'human_permission', action: '覆盖已有的 README.ja.md', scope: 'D:/oss-tool/README.ja.md', ttlMinutes: 60 });
  at(535);
  store.decideApproval(ok.approvalId, 'approved', { actor: 'human', name: 'cli', via: 'tty' });
  at(520);
  run(readme, d.readmeNew, {
    vendor: 'claude', mode: 'write', outcome: 'completed', exitCode: 0,
    handoff: { mode: 'fresh', estimatedTokens: 2210, includedEntries: 3, droppedEntries: 0 },
    resumed: false, usage: { inputTokens: 64000, cachedInputTokens: 40000, outputTokens: 7400, costUsd: 0.1185 },
    model: 'claude-sonnet-5-5', timeoutMs: 1_200_000, instruction: null, cwd: path.join(home, 'worktrees', readme, `d${d.readmeNew}`),
  });
  store.audit('write_checked', { taskId: readme, dispatchId: d.readmeNew, detail: { branch: `chorus/${readme}/d${d.readmeNew}`, filesChanged: 1, diffStat: ' README.ja.md | 188 ++++++++++++++++\n 1 file changed, 188 insertions(+)', commit: '7c1e0b4', gates: [] } });
  store.reportDispatch(readme, d.readmeNew, { outcome: 'succeeded', summary: '新增 README.ja.md，术语按 glossary 统一；保留了英文代码块。', nativeSessionId: 'demo-claude-session-0002' });
  at(500);
  store.setTaskStatus(readme, 'done');

  // ---- 设置改过一次（改动记录在 config-changes.jsonl，不进主库）----
  at(15);
  applyConfigPatch(home, { dispatch: { models: { claude: 'claude-sonnet-5-5' } } }, { via: 'desktop' });

  // ---- 6. 集中本地记忆、Agent 人格与全局规则演示数据 ----
  const mem = new MemoryStore({ chorusHome: home, autoSyncCli: false });
  try {
    mem.init();
    mem.createPersonaFromPreset('architect');
    mem.createPersonaFromPreset('coder');
    mem.createPersonaFromPreset('reviewer');
    mem.createPersonaFromPreset('researcher');
    mem.setAgentBinding('claude', { persona: 'architect', enabled: true, mcp: true }, { skipSync: true });
    mem.setAgentBinding('codex', { persona: 'coder', enabled: true, mcp: true }, { skipSync: true });
    mem.setAgentBinding('agy', { persona: 'researcher', enabled: true, mcp: true }, { skipSync: true });
    mem.setAgentBinding('claude-desktop', { persona: 'default', enabled: true, mcp: false }, { skipSync: true });

    mem.saveRule(
      'work-habits',
      '通用工程与沟通习惯',
      '- 回复先给结论再给细节，优先使用简洁中文。\n- 未经本人明确同意，禁止修改生产配置或推送远端分支。',
      true,
    );

    const m1 = mem.writeMemory({
      summary: '结账页金额一律使用整数分计算，展示时再格式化成元',
      content: '电商结账页所有价格计算（原价、会员价、折扣码）统一采用整数分（cents），杜绝浮点数精度漂移；仅在 UI 渲染层格式化为人民币元。',
      type: 'decision',
      zone: 'work',
      project: 'shop',
      tags: ['pricing', 'checkout', 'cents'],
      source_agent: 'claude',
      evidence_level: 'user_confirmed',
      confirmations: 2,
      evidence_excerpt: '用户确认：“金额一律用整数分算，千万别用浮点数加减。”',
      now: new Date(base.getTime() - 2 * 60_000),
      skipSync: true,
    });
    mem.writeMemory({
      summary: '楽天与 Amazon SQP 报表各品牌趋势冲突时按品牌拆开下结论',
      content: '做电商搜索查询表现（SQP）与楽天店铺复盘时，不同自有品牌走势分化时不强行合并总表，按品牌分别给出结论与动作建议。',
      type: 'practice',
      zone: 'work',
      project: 'customjapan',
      tags: ['amazon', 'sqp', 'rakuten'],
      source_agent: 'codex',
      evidence_level: 'user_said',
      evidence_excerpt: '用户原话：“SQP 和楽天各品牌结果打架的时候别硬凑总表，按品牌分开写结论。”',
      now: new Date(base.getTime() - 45 * 60_000),
      skipSync: true,
    });
    mem.writeMemory({
      summary: 'Windows 上按裸名 spawn git/cli 会优先搜 cwd，必须先解析绝对路径',
      content: '在 Windows 下调用 child_process.spawn 传裸命令名时，libuv 会先搜索工作目录。所有适配器与 git 命令一律通过 PATH 解析绝对路径后再启动。',
      type: 'pitfall',
      zone: 'work',
      project: 'chorus',
      tags: ['windows', 'security', 'spawn'],
      source_agent: 'codex',
      evidence_level: 'user_confirmed',
      confirmations: 3,
      evidence_excerpt: 'Codex 安全审查发现：仓库内放置同名 exe 可被劫持。',
      now: new Date(base.getTime() - 3 * 86_400_000),
      skipSync: true,
    });
    mem.writeMemory({
      summary: '偏好简洁直接的汇报风格，不需要客套开场白',
      content: '日常对话与代码审查结论直接进入重点，减少“当然可以”“这是一个很好的问题”等客套话。',
      type: 'preference',
      zone: 'private',
      project: '',
      tags: ['communication', 'style'],
      source_agent: 'claude',
      evidence_level: 'user_said',
      evidence_excerpt: '用户原话：“别说客套话，直接说结论和风险。”',
      now: new Date(base.getTime() - 5 * 86_400_000),
      skipSync: true,
    });
    const oldMem = mem.writeMemory({
      summary: '旧版结账页曾计划使用浏览器浮层网页面板展示状态',
      content: '早期原型尝试用本机 HTTP 网页面板展示任务状态，后因命令行启动门槛过高改为常驻托盘 WinUI 3 桌面应用。',
      type: 'fact',
      zone: 'work',
      project: 'chorus',
      tags: ['desktop', 'panel'],
      source_agent: 'agy',
      evidence_level: 'agent_inferred',
      evidence_excerpt: 'DESKTOP.md 2026-12-10 架构决议记录。',
      now: new Date(base.getTime() - 10 * 86_400_000),
      skipSync: true,
    });
    mem.deprecateMemory(
      { id: oldMem.id, reason: '已全面切换为 WinUI 3 桌面应用', actorAgent: 'claude', isAgentCall: false },
      new Date(base.getTime() - 2 * 86_400_000),
    );
    // 模拟检索命中与一条漏记反馈
    mem.searchMemories({ query: '结账页 整数分' }, { agent: 'codex', now: base });
    mem.searchMemories({ query: '楽天 SQP' }, { agent: 'claude', now: base });
    mem.recordMissed({
      topic: 'WinUI 3 桌面应用打包命令是 npm run desktop',
      reason: '上次新开会话又重新问了一遍发布脚本位置',
      agent: 'claude',
      now: new Date(base.getTime() - 30 * 60_000),
    });
    void m1;
  } finally {
    mem.close();
  }

  store.close();
  return { home, tasks: { checkout, logrotate, upgrade, export: exportTask, readme }, dispatches: d, pendingApprovalId: approval.approvalId };
}
