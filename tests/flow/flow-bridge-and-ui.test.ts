import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import type { ProjectChanges } from '../../src/flow/types.js';
import { runBridge } from '../../src/panel/bridge.js';
import { seedPanelDemo } from '../panel/seed.js';
import { cleanUp, repository } from './repository.js';

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  cleanUp();
});

describe('Chorus Flow：Bridge 协议方法与离线 WebView2 前端安全红线', () => {
  it('Assets/flow 里的文件满足 MakePri 简单命名、有效语法、严格 CSP 与零危险 DOM/网络槽', () => {
    const dir = path.resolve('desktop', 'Chorus.Desktop', 'Assets', 'flow');
    for (const file of ['index.html', 'flow.css', 'flow.js', 'changes.css', 'changes.js']) {
      const full = path.join(dir, file);
      expect(existsSync(full), `Missing ${file}`).toBe(true);
      expect(readFileSync(full, 'utf8').length).toBeGreaterThan(100);
    }

    const html = readFileSync(path.join(dir, 'index.html'), 'utf8');
    expect(html).toContain('Content-Security-Policy');
    expect(html).toContain("connect-src 'none'");
    expect(html).toContain("object-src 'none'");
    expect(html).toContain('name="color-scheme"');
    expect(html).not.toMatch(/https?:\/\//i);

    for (const script of ['flow.js', 'changes.js']) {
      const js = readFileSync(path.join(dir, script), 'utf8');
      for (const forbidden of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'eval(', 'fetch(', 'XMLHttpRequest', 'WebSocket']) {
        expect(js, `Forbidden sink/network API found in ${script}: ${forbidden}`).not.toContain(forbidden);
      }
      // 使用 Node.js 原生语法检查校验
      execFileSync(process.execPath, ['--check', path.join(dir, script)], { stdio: 'pipe' });
    }
  });

  it('chorus bridge 只读暴露 flowProjects / projectFlow / projectChanges / flowNodeDetail / exportFlow 并严格校验参数', async () => {
    const home = mkdtempSync(path.join(tmpdir(), 'chorus-flow-bridge-'));
    tempDirs.push(home);
    mkdirSync(home, { recursive: true });
    const seed = seedPanelDemo(home);

    const input = new PassThrough();
    const output = new PassThrough();
    const lines: Record<string, unknown>[] = [];
    let buf = '';
    output.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      let nl: number;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const raw = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (raw) lines.push(JSON.parse(raw) as Record<string, unknown>);
      }
    });

    const bridgePromise = runBridge({ home, input, output, pollMs: 60_000, flowSources: { claude: [], agy: [], codex: [] } });
    const call = async (id: number, method: string, params: Record<string, unknown> = {}) => {
      input.write(JSON.stringify({ id, method, params }) + '\n');
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const hit = lines.find((m) => m.id === id);
        if (hit) return hit;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error(`timeout waiting for bridge response id=${id} (${method})`);
    };

    try {
      const flowRes = await call(1, 'projectFlow', { taskId: seed.tasks.checkout, days: 7 });
      expect(flowRes.type).toBe('result');
      const graph = flowRes.result as { project: { projectId: string }; nodes: { id: string }[]; edges: unknown[]; stats: { crossVendorDispatches: number } };
      expect(graph.nodes.length).toBeGreaterThan(0);
      expect(graph.edges.length).toBeGreaterThan(0);

      const firstNodeId = graph.nodes[0]!.id;
      const detailRes = await call(2, 'flowNodeDetail', { projectId: graph.project.projectId, nodeId: firstNodeId, days: 7 });
      expect(detailRes.type).toBe('result');
      expect((detailRes.result as { node: { id: string } }).node.id).toBe(firstNodeId);

      const exportRes = await call(3, 'exportFlow', { projectId: graph.project.projectId, format: 'mermaid', days: 7, redact: true });
      expect(exportRes.type).toBe('result');
      expect((exportRes.result as { content: string }).content).toContain('flowchart');

      // 非法导出格式被白名单拒绝
      const badFmt = await call(4, 'exportFlow', { projectId: graph.project.projectId, format: 'exe' });
      expect(badFmt.type).toBe('error');

      const { repo, put } = repository(['a.ts']);
      put(repo, 'a.ts', { 3: 'x' });
      const changes = (await call(5, 'projectChanges', { repoPath: repo, days: 30 })).result as ProjectChanges;
      expect(changes).toMatchObject({ days: 30, baseBranch: 'main', totalFiles: 1, files: [{ path: 'a.ts', cells: [{ uncommitted: true, writers: [] }] }] });
      expect((await call(6, 'projectChanges', { repoPath: repo, text: true })).result).toMatch(/a\.ts +\+1 -1\* \?/);
      expect((await call(7, 'projectChanges', { days: 14 })).type).toBe('error');
    } finally {
      input.end();
      await bridgePromise;
    }
  });
});
