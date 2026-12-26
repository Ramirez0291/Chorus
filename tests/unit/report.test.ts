import { describe, expect, it } from 'vitest';
import { parseReport } from '../../src/core/report.js';

describe('parseReport', () => {
  it('取最后一个回报块，字段名转成 camelCase', () => {
    const text = `先写个示例 <chorus-report>{"status":"failed","summary":"示例"}</chorus-report>
真正的结论在后面
<chorus-report>
{"status":"done","summary":"改好了","milestones":["加了测试"],"questions":[],"artifacts":["src/a.ts"],"needs_approval":[{"action":"npm publish","scope":"registry"}]}
</chorus-report>`;
    expect(parseReport(text)).toEqual({
      status: 'done',
      summary: '改好了',
      milestones: ['加了测试'],
      questions: [],
      artifacts: ['src/a.ts'],
      needsApproval: [{ action: 'npm publish', scope: 'registry' }],
      messages: [],
    });
  });

  it('块里包了 ```json 围栏也能解析', () => {
    const r = parseReport('<chorus-report>\n```json\n{"status":"question","summary":"s","questions":["中文还是英文？"]}\n```\n</chorus-report>');
    expect(r.status).toBe('question');
    expect(r.questions).toEqual(['中文还是英文？']);
  });

  it('没有块、JSON 坏了、status 不认识，都算 missing 并保留结尾', () => {
    for (const text of ['只是聊天', '<chorus-report>{坏的</chorus-report>', '<chorus-report>{"status":"ok"}</chorus-report>']) {
      const r = parseReport(text);
      expect(r.status).toBe('missing');
      expect(r.summary.length).toBeGreaterThan(0);
    }
  });
});
