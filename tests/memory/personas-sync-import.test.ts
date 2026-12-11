import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { importMemoryLibrary } from '../../src/memory/migrate.js';
import { SecretDetectedError } from '../../src/memory/secret-guard.js';
import { MemoryStore } from '../../src/memory/store.js';
import {
  CHORUS_MEMORY_BEGIN_MARKER,
  CHORUS_MEMORY_END_MARKER,
} from '../../src/memory/sync-instructions.js';

let tmpDir: string;
let store: MemoryStore;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chorus-persona-sync-'));
  store = new MemoryStore({ chorusHome: tmpDir, autoSyncCli: false });
});

afterEach(() => {
  store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('Agent 人格库、全局规则与指令文件安全同步', () => {
  it('支持内置角色模板创建、独立 Agent 绑定、复制、删除回退与密钥拦截', () => {
    store.init();
    const arch = store.createPersonaFromPreset('architect');
    const coder = store.createPersonaFromPreset('coder');
    expect(arch.slug).toBe('architect');
    expect(coder.slug).toBe('coder');

    // 支持 claude-code 别名归一化为 claude
    store.setAgentBinding('claude-code', { persona: 'architect', mcp: true }, { skipSync: true });
    store.setAgentBinding('codex', { persona: 'coder', mcp: true }, { skipSync: true });
    store.setAgentBinding('agy', { persona: 'default', mcp: false }, { skipSync: true });

    const payloadClaude = store.getBootstrapPayload('claude-code');
    expect(payloadClaude.agent).toBe('claude');
    expect(payloadClaude.personaName).toBe('architect');
    expect(payloadClaude.personaBody).toContain('最小变更半径');

    const payloadCodex = store.getBootstrapPayload('codex');
    expect(payloadCodex.personaName).toBe('coder');
    expect(payloadCodex.personaBody).toContain('最小改动原则');

    // 密钥拦截同样保护人格与规则
    expect(() =>
      store.savePersona({
        slug: 'bad',
        name: 'Bad',
        body: '使用 sk-ant-api03-abcdefghijklmnopqrstuvwx123456',
      }),
    ).toThrow(SecretDetectedError);
    expect(() =>
      store.saveRule('bad-rule', 'Bad', 'password = "my_secret_password_1234"'),
    ).toThrow(SecretDetectedError);

    // 复制与删除（删除绑定中的人格时自动回退到 default）
    const copy = store.duplicatePersona('coder', 'coder-strict', '严格实现者');
    expect(copy.slug).toBe('coder-strict');
    expect(() => store.deletePersona('default')).toThrow(/不可删除/);

    expect(store.deletePersona('coder')).toBe(true);
    expect(store.readConfig().agents.codex?.persona).toBe('default');
  });

  it('托管块同步保留块外用户内容、首次备份、并支持清理旧版 mem0sys/v0 块', () => {
    store.init();
    store.createPersonaFromPreset('architect');
    store.saveRule('style', '代码规范', '- 始终使用 TypeScript 严格模式。', true);
    store.setAgentBinding('claude', { persona: 'architect', enabled: true, mcp: true }, { skipSync: true });
    store.setAgentBinding('codex', { persona: 'default', enabled: true, mcp: false }, { skipSync: true });

    const claudeMd = path.join(tmpDir, 'targets', 'CLAUDE.md');
    const codexMd = path.join(tmpDir, 'targets', 'AGENTS.md');
    const agyMd = path.join(tmpDir, 'targets', 'GEMINI.md');
    fs.mkdirSync(path.dirname(claudeMd), { recursive: true });

    // 模拟已存在的用户手写内容 + 旧版 mem0sys 块
    fs.writeFileSync(
      claudeMd,
      '# 我的自定义指令\r\n保留这一行。\r\n\r\n<!-- BEGIN mem0sys -->\r\n旧版内容\r\n<!-- END mem0sys -->\r\n',
      'utf8',
    );

    const targets = { claude: claudeMd, codex: codexMd, agy: agyMd };

    // 预览阶段识别旧块
    const previews = store.previewSync({ targets });
    const claudePreview = previews.find((p) => p.agent === 'claude')!;
    expect(claudePreview.hasLegacyBlocks).toBe(true);
    expect(claudePreview.syncState).toBe('not_synced');

    // 第一次同步（不删旧块）：发出警告 + 自动备份 + 保留用户原话 + 写入新托管块
    const r1 = store.syncInstructions({ targets });
    const c1 = r1.find((r) => r.agent === 'claude')!;
    expect(c1.action).toBe('updated');
    expect(c1.backupPath).toBeTruthy();
    expect(fs.existsSync(c1.backupPath!)).toBe(true);
    expect(c1.warnings?.some((w) => w.includes('旧版'))).toBe(true);

    const content1 = fs.readFileSync(claudeMd, 'utf8');
    expect(content1).toContain('# 我的自定义指令');
    expect(content1).toContain('保留这一行。');
    expect(content1).toContain(CHORUS_MEMORY_BEGIN_MARKER);
    expect(content1).toContain(CHORUS_MEMORY_END_MARKER);
    expect(content1).toContain('最小变更半径');
    expect(content1).toContain('始终使用 TypeScript 严格模式');
    expect(content1).toContain('memory_write'); // mcp: true 才有工具约定

    const codexContent = fs.readFileSync(codexMd, 'utf8');
    expect(codexContent).not.toContain('memory_write'); // codex mcp: false 不写工具约定

    // 清理旧块再同步
    const r2 = store.syncInstructions({ targets, removeLegacy: true });
    expect(r2.find((r) => r.agent === 'claude')?.action).toBe('updated');
    const content2 = fs.readFileSync(claudeMd, 'utf8');
    expect(content2).not.toContain('<!-- BEGIN mem0sys -->');
    expect(content2).toContain('# 我的自定义指令');

    // 再次预览状态应为 synced
    const p2 = store.previewSync({ targets }).find((p) => p.agent === 'claude')!;
    expect(p2.syncState).toBe('synced');
    expect(p2.hasLegacyBlocks).toBe(false);
  });
});

describe('从已有 mem0sys 与 v0 记忆库单向安全导入', () => {
  it('自动识别并幂等导入 mem0sys 目录（含记忆、人格、规则、绑定与密钥拦截）', () => {
    const srcMem0 = path.join(tmpDir, 'fake-mem0sys');
    fs.mkdirSync(path.join(srcMem0, 'memories', 'work', '2026-12'), { recursive: true });
    fs.mkdirSync(path.join(srcMem0, 'personas'), { recursive: true });
    fs.mkdirSync(path.join(srcMem0, 'rules'), { recursive: true });

    fs.writeFileSync(
      path.join(srcMem0, 'config.json'),
      JSON.stringify({
        format_version: 1,
        agents: { 'claude-code': { enabled: true, persona: 'chief' } },
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(srcMem0, 'personas', 'chief.md'),
      '---\nname: 首席架构官\ndescription: mem0sys 迁移测试\n---\n\n- 严控复杂度。\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(srcMem0, 'rules', 'global.md'),
      '# 规则\n\n- 严禁编造测试结果。\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(srcMem0, 'memories', 'work', '2026-12', 'mem_20261205_101010_abc123.md'),
      `---
format_version: 1
id: mem_20261205_101010_abc123
summary: 使用 SQLite FTS5 处理中日文检索
type: decision
zone: work
status: active
project: chorus
tags: [sqlite, fts5]
author: rami
source_agent: claude-code
evidence_level: user_said
confirmations: 1
confirmed_sessions: []
created_at: 2026-12-05T10:10:10+09:00
effective_from: 2026-12-05
superseded_at: null
superseded_by: null
session_pointer: null
---

通过 unicode61 + 预切分 CJK 2-gram 实现零原生编译依赖检索。

## Evidence

用户原话：就用 Node 24 内置 SQLite。
`,
      'utf8',
    );
    // 带密钥的脏文件应被拦截
    fs.writeFileSync(
      path.join(srcMem0, 'memories', 'work', '2026-12', 'mem_bad_secret.md'),
      '---\nid: mem_bad_secret\nsummary: 含密钥\n---\n\nAWS Key: AKIAIOSFODNN7EXAMPLE\n\n## Evidence\n\n无\n',
      'utf8',
    );

    const dry = importMemoryLibrary({ sourceDir: srcMem0, chorusHome: tmpDir, dryRun: true });
    expect(dry.detectedKind).toBe('mem0sys');
    expect(dry.importedCount).toBe(1);
    expect(dry.skippedSecrets).toHaveLength(1);
    expect(store.listMemories()).toHaveLength(0);

    const actual = importMemoryLibrary({ sourceDir: srcMem0, chorusHome: tmpDir });
    expect(actual.importedCount).toBe(1);
    expect(actual.importedPersonas).toEqual(['chief']);
    expect(actual.importedRules).toEqual(['global']);
    expect(actual.skippedSecrets).toHaveLength(1);

    // 重复导入幂等跳过
    const second = importMemoryLibrary({ sourceDir: srcMem0, chorusHome: tmpDir });
    expect(second.importedCount).toBe(0);
    expect(second.skippedDuplicates).toHaveLength(1);

    // 验证源绑定 claude-code -> chief 已自动归一化绑定到 claude
    expect(store.readConfig().agents.claude?.persona).toBe('chief');
  });

  it('自动识别并导入旧版 v0（E:\\memory 格式）且跳过 inbox', () => {
    const srcV0 = path.join(tmpDir, 'fake-v0');
    fs.mkdirSync(path.join(srcV0, 'wiki', 'projects'), { recursive: true });
    fs.mkdirSync(path.join(srcV0, 'inbox'), { recursive: true });
    fs.writeFileSync(
      path.join(srcV0, 'wiki', 'projects', 'customjapan.md'),
      '---\ntitle: CustomJapan\nupdated: 2026-11-20\nsources:\n  - user-said via claude-code\n---\n\n按品牌拆开做 SQP 分析。\n',
      'utf8',
    );
    fs.writeFileSync(path.join(srcV0, 'inbox', 'pending.md'), '未审核草稿', 'utf8');

    const rep = importMemoryLibrary({ sourceDir: srcV0, chorusHome: tmpDir });
    expect(rep.detectedKind).toBe('v0');
    expect(rep.importedCount).toBe(1);
    expect(rep.skippedInbox).toEqual(['inbox/pending.md']);
    const hits = store.searchMemories({ query: 'SQP' });
    expect(hits).toHaveLength(1);
    expect(hits[0]!.project).toBe('customjapan');
    expect(hits[0]!.evidence_level).toBe('user_said');
  });
});
