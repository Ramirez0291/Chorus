import type { TokenUsage } from '../core/types.js';

// 三家 CLI 的用量字段各不相同，这里统一成 TokenUsage：inputTokens 含缓存命中，outputTokens 含推理。
// 字段缺失或不是数字时返回 null，宁可不显示也不瞎估。

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
}

function obj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

// codex exec --json：每个 turn.completed 带 usage，input_tokens 已含 cached_input_tokens
export function codexTurnUsage(event: Record<string, unknown>): TokenUsage | null {
  const u = obj(event.usage);
  if (!u) return null;
  const input = num(u.input_tokens);
  const output = num(u.output_tokens);
  if (input === null || output === null) return null;
  return { inputTokens: input, cachedInputTokens: num(u.cached_input_tokens) ?? 0, outputTokens: output, costUsd: null };
}

export function addUsage(a: TokenUsage | null, b: TokenUsage | null): TokenUsage | null {
  if (!a) return b;
  if (!b) return a;
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    cachedInputTokens: a.cachedInputTokens + b.cachedInputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    costUsd: a.costUsd === null && b.costUsd === null ? null : (a.costUsd ?? 0) + (b.costUsd ?? 0),
  };
}

// claude -p --output-format json：input_tokens 不含缓存，要加上 cache_creation 和 cache_read
export function claudeUsage(event: Record<string, unknown> | null): TokenUsage | null {
  const u = obj(event?.usage);
  if (!u) return null;
  const input = num(u.input_tokens);
  const output = num(u.output_tokens);
  if (input === null || output === null) return null;
  const created = num(u.cache_creation_input_tokens) ?? 0;
  const read = num(u.cache_read_input_tokens) ?? 0;
  return { inputTokens: input + created + read, cachedInputTokens: read, outputTokens: output, costUsd: num(event?.total_cost_usd) };
}

// agy -p --output-format json：input_tokens 不含 cache_read_tokens（2026-12-09 实测缓存命中远大于 input_tokens），output_tokens 已含 thinking_tokens
export function agyUsage(event: Record<string, unknown> | null): TokenUsage | null {
  const u = obj(event?.usage);
  if (!u) return null;
  const input = num(u.input_tokens);
  const output = num(u.output_tokens);
  if (input === null || output === null) return null;
  if (input === 0 && output === 0) return null;
  const cached = num(u.cache_read_tokens) ?? 0;
  return { inputTokens: input + cached, cachedInputTokens: cached, outputTokens: output, costUsd: null };
}
