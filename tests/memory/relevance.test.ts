import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { topicOf } from '../../src/core/topic.js';
import { sameProject } from '../../src/memory/relevance.js';
import { MemoryStore } from '../../src/memory/store.js';

let dir: string;
let mem: MemoryStore;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chorus-rel-'));
  mem = new MemoryStore({ chorusHome: dir, autoSyncCli: false });
});

afterEach(() => {
  mem.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

// [项目, 一句话, 正文]
const NOTES: Record<string, [string, string, string]> = {
  price: ['shop', '窄屏价格被挤没：价格列要给最小宽度', '320px 下价格和加购按钮抢位置，价格列固定 min-width: 72px。'],
  cents: ['shop', '结账页金额一律按整数分计算', '避免浮点误差，内部按分存储，展示时再除以 100。'],
  stock: ['shop', '库存扣减放在支付回调里做', '下单只预占 15 分钟，支付成功的 webhook 里才真正扣库存，重复回调要幂等。'],
  order: ['shop', '订单列表按下单时间倒序，不按更新时间', '客服反馈按更新时间排序会让老订单跳到前面。分页用游标，不用 offset。'],
  roles: ['shop', '管理后台的权限按角色判断，不按用户 id 写死', '新增页面时要在路由上写需要的角色，漏写时默认拒绝。'],
  login: ['shop', 'Rate limit login attempts per account, not per IP', 'Office users share one IP address, so a per-IP limit locked out a whole team.'],
  cover: ['blog', '博客封面图统一 4:3，窄屏下不裁掉人脸', '封面用 object-position: top，窄屏改成上下排版。'],
  deploy: ['blog', '博客改用 Cloudflare Pages 部署', '构建命令 pnpm build，输出目录 dist。'],
  decimals: ['记账', '记账应用的价格保留两位小数', '导出 CSV 时价格统一两位，日元不带小数。'],
  pet: ['宠物', '宠物用品的价格先比三家再买', '猫砂在超市买更便宜，罐头等大促。'],
  subs: ['mv', '字幕时间轴按修好的人声轨对齐', '转写后手工修，误差控制在 100ms 内。'],
  merge: ['', '不要自动合并分支，合并前先问我', '包括 rebase 到 main。'],
  shots: ['', '改界面要截图对比，桌面和手机宽度都看', '手机宽度用 390px 和 320px。'],
};

function seed(): Map<string, string> {
  const names = new Map<string, string>();
  for (const [name, [project, summary, content]] of Object.entries(NOTES)) {
    const rec = mem.writeMemory({ project, summary, content, type: 'decision', evidence_level: 'user_said', evidence_excerpt: '原话', skipSync: true });
    names.set(rec.id, name);
  }
  return names;
}

describe('交接包带哪几条记忆', () => {
  it('修窄屏价格：只带对的那一条，博客、记账、宠物和 MV 的都不进来', () => {
    const names = seed();
    const topic = { title: '修窄屏价格', goal: '窄屏下商品价格被按钮挤没，修好' };
    for (const projects of [['shop'], []]) {
      expect(mem.findRelevantWorkMemories({ ...topic, projects }).map((h) => names.get(h.id))).toEqual(['price']);
    }
  });

  it.each<[string, string, string, string[]]>([
    ['shop', '结账页价格修复', '检查结账页金额计算是否存在精度问题', ['cents']],
    ['shop', '支付回调偶发重复扣库存', '同一笔订单扣了两次库存。查 webhook 处理，保证重复回调不会多扣。', ['stock']],
    ['shop', '订单页分页错乱', '客服说翻到第二页会看到第一页的订单。涉及排序规则时先看看以前怎么定的。', ['order']],
    ['shop', 'Lock out after repeated failed logins', 'Users are locked out when a coworker mistypes a password. Find out how attempts are counted without weakening the limit.', ['login']],
    ['blog', '博客换部署平台后 404', '迁到 Cloudflare Pages 之后文章刷新就 404，查路由配置和输出目录', ['deploy']],
    ['shop', '合并 feature 分支', '把 feature/coupon 合到 main，有冲突先列出来', ['merge']],
    // 没有相关的就一条不带，长描述里碰巧撞上几个字不算
    ['shop', '写周报', '根据这周的提交记录写一份周报，分成做了什么、遇到什么问题、下周计划三部分，每部分不超过五条。', []],
    ['shop', 'Rename the header component', 'Rename Header to SiteHeader in the whole repo and update the imports. No change in behaviour.', []],
    ['shop', '改页脚文案', '把页脚的公司地址和版权年份更新一下，年份自动取当前年，其他不动', []],
  ])('%s：%s', (project, title, goal, want) => {
    const names = seed();
    expect(mem.findRelevantWorkMemories({ title, goal, projects: [project] }).map((h) => names.get(h.id))).toEqual(want);
  });

  it('库里没有这个仓库的名字时不按项目筛，免得名字对不上就一条也找不到', () => {
    const names = seed();
    const topic = { title: '博客封面在窄屏上被裁', goal: '封面图里的人脸被裁掉一半', projects: ['weblog'] };
    expect(mem.findRelevantWorkMemories(topic).map((h) => names.get(h.id))).toEqual(['cover']);
    // 任务里点名提到的项目，跨仓库也算
    const named = { title: '把博客封面的窄屏排版搬到商品图', goal: '照着博客封面图的窄屏做法改商品图', projects: ['shop'] };
    expect(mem.findRelevantWorkMemories(named).map((h) => names.get(h.id))).not.toContain('cover');
    expect(mem.findRelevantWorkMemories({ ...named, goal: named.goal + '，参考 blog 仓库' }).map((h) => names.get(h.id))).toContain('cover');
  });

  it('只是看看不算读过，真的带出去了才记', () => {
    seed();
    const topic = { title: '修窄屏价格', goal: '窄屏下商品价格被按钮挤没', projects: ['shop'] };
    mem.findRelevantWorkMemories(topic, 5, { recordRead: false });
    expect(mem.getStats().topReads).toEqual([]);
    mem.findRelevantWorkMemories(topic);
    expect(mem.getStats().topReads.map((r) => r.summary)).toEqual([NOTES.price![1]]);
  });
});

describe('一个任务属于哪个项目', () => {
  it('记忆里写的是目录名、全路径或多一截，都认得出来', () => {
    expect(sameProject('Chorus', '/home/me/chorus')).toBe(true);
    expect(sameProject('E:\\code\\Chorus', 'chorus')).toBe(true);
    expect(sameProject('shop', 'rakuten-shop')).toBe(true);
    expect(sameProject('shop-admin', 'rakuten-shop')).toBe(false);
    expect(sameProject('mv', 'mvp')).toBe(false);
    expect(sameProject('', 'shop')).toBe(false);
  });

  it('在 worktree 里派的活认主仓的名字；计划里每一步都有的套话不算内容', async () => {
    const repo = path.join(dir, 'shop');
    const tree = path.join(dir, 'wt', 'fix-price');
    fs.mkdirSync(repo);
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: repo, stdio: 'ignore' });
    git('init', '-q');
    git('commit', '-q', '--allow-empty', '-m', 'init');
    git('worktree', 'add', '-q', tree);

    const goal = ['共同目标：窄屏价格能看全', '你的角色：审查', '只看改动', '在报告中写明结论、依据和留给下一位的事项。'].join('\n');
    const topic = await topicOf({ title: '价格 · 审查', goal, repoPath: tree });
    expect(topic.projects).toEqual(['fix-price', 'shop']);
    expect(topic.goal.trim()).toBe('窄屏价格能看全\n审查\n只看改动');
    expect((await topicOf({ title: 't', goal: 'g', repoPath: null })).projects).toEqual([]);
  });
});
