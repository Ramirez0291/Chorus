import type { ParsedReport } from './types.js';

const BLOCK_RE = /<chorus-report>([\s\S]*?)<\/chorus-report>/g;

function strings(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map((x) => x.trim());
}

function records(v: unknown): Record<string, unknown>[] {
  return Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object') : [];
}

function missing(finalText: string): ParsedReport {
  return { status: 'missing', summary: finalText.trim().slice(-500), milestones: [], questions: [], artifacts: [], needsApproval: [], messages: [] };
}

// 取最后一个 <chorus-report> 块；块里允许包一层 ```json 代码围栏
export function parseReport(finalText: string): ParsedReport {
  const text = finalText ?? '';
  const blocks = [...text.matchAll(BLOCK_RE)];
  if (blocks.length === 0) return missing(text);
  let raw = blocks[blocks.length - 1]![1]!.trim();
  raw = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  let data: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return missing(text);
    data = parsed as Record<string, unknown>;
  } catch {
    return missing(text);
  }
  const status = data.status;
  if (status !== 'done' && status !== 'question' && status !== 'failed') return missing(text);
  const needsApproval = records(data.needs_approval)
    .map((x) => ({ action: String(x.action ?? '').trim(), scope: String(x.scope ?? '').trim() }))
    .filter((x) => x.action !== '' && x.scope !== '');
  const messages = records(data.messages)
    .map((x) => ({ to: String(x.to ?? '').trim(), body: String(x.body ?? '').trim() }))
    .filter((x) => x.to !== '' && x.body !== '');
  return {
    status,
    summary: typeof data.summary === 'string' ? data.summary.trim() : '',
    milestones: strings(data.milestones),
    questions: strings(data.questions),
    artifacts: strings(data.artifacts),
    needsApproval,
    messages,
  };
}
