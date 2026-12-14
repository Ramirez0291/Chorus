import path from 'node:path';
import { homedir } from 'node:os';
import { addUsage, codexTurnUsage } from '../../adapters/usage.js';
import type { FlowCacheDb } from '../cache-db.js';
import { anchor, clipText, emptySession, json, num, obj, parseLog, pathsOf, records, recursiveFiles, statusOf, str, strs, textOf, time, touch } from './log-utils.js';
import type { Obj } from './log-utils.js';
import { diffLines, patchEntries } from './patch.js';
import type { AgentSpawn, FileEdit, NativeSession } from './types.js';

interface ToolCall {
  name: string;
  args: Obj;
  raw: string;
  at: number;
  turnId?: string;
  output?: Obj;
  outputAt?: number;
  failed?: boolean;
}

function itemType(value: unknown): string {
  return (str(value) ?? '').replace(/_/g, '').toLowerCase();
}

function targetIds(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  return Array.isArray(value) ? value.flatMap(item => str(item) ?? str(obj(item).thread_id ?? obj(item).id) ?? []) : [];
}

function threadId(item: Obj): string | undefined {
  return str(item.agent_thread_id ?? item.agentThreadId ?? item.thread_id ?? item.agent_id ?? item.agentId ?? item.new_thread_id ?? item.id);
}

function toolOutput(value: unknown): Obj {
  const direct = obj(json(value));
  if (Object.keys(direct).length) return direct;
  const text = textOf(value);
  return obj(json(text) ?? json(text.slice(text.indexOf('{'))));
}

function readCodex(file: string, cache?: FlowCacheDb): Promise<NativeSession> {
  const session = emptySession('codex', path.basename(file).replace(/\.jsonl(?:\.zst)?$/, ''), file);
  const calls = new Map<string, ToolCall>();
  const drafts: FileEdit[] = [];
  const editsByTool = new Set<string>();
  const agents = new Map<string, AgentSpawn>();
  let turnId: string | undefined;
  let lastHuman: { at: number; text: string; channel: string } | undefined;
  let sequence = 0;
  let totalUsage = false;
  let pending = false;

  const user = (row: Obj, at: number, channel: string) => {
    const text = textOf(row.message ?? row.content ?? row.text ?? row);
    if (!text.trim() || /^\s*# Chorus 交接包(?:\s|$)/.test(text)
        || /^\s*<(?:environment_context|collaboration_mode|task-notification|system-reminder)(?:\s|>)/.test(text)
        || row.synthetic === true || row.is_synthetic === true) return;
    if (lastHuman?.text === text && lastHuman.channel !== channel && Math.abs(lastHuman.at - at) < 2000) return;
    lastHuman = { at, text, channel };
    turnId = str(row.id) ?? turnId ?? 'user:' + sequence;
    session.turns.push({ id: str(row.id) ?? 'user:' + sequence, at, kind: 'human', text: clipText(text) });
  };
  const response = (value: unknown, at: number, id: string) => {
    const text = textOf(value);
    if (!text.trim()) return;
    session.finalText = clipText(text);
    session.finalChars = text.length;
    const last = session.turns.at(-1);
    if (last?.kind === 'agent' && last.text === session.finalText && Math.abs(last.at - at) < 2000) return;
    session.turns.push({ id, at, kind: 'agent', text: session.finalText });
  };
  const agent = (id: string, event: Obj, at: number, kind: string, evidence: string) => {
    const prior = agents.get(id);
    const spawn: AgentSpawn = prior ?? { id, agentId: id, at, turnId };
    agents.set(id, spawn);
    spawn.model = str(event.model) ?? spawn.model;
    spawn.role = str(event.agent_role ?? event.role ?? event.agent_path ?? event.agentPath) ?? spawn.role;
    spawn.depth = num(event.depth) ?? spawn.depth;
    spawn.groupTag = str(event.groupTag ?? event.group_tag) ?? spawn.groupTag;
    if (['started', 'spawn', 'spawnagent'].includes(kind)) {
      spawn.at = Math.min(at, spawn.at);
      spawn.description = str(event.description ?? event.prompt) ?? spawn.description;
      spawn.status ??= 'running';
    } else if (['completed', 'finished', 'returned'].includes(kind)) {
      spawn.finishAt = time(event.finished_at ?? event.finishedAt) ?? at;
      spawn.status = statusOf(event.status) ?? 'ok';
      spawn.tokens = num(event.total_tokens ?? event.tokens) ?? spawn.tokens;
      const text = textOf(event.result ?? event.message ?? event.content ?? event.output);
      if (text) {
        spawn.result = clipText(text);
        spawn.returnChars = text.length;
      }
    } else if (['wait', 'waitagent'].includes(kind)) {
      spawn.absorbAt = at;
    } else if (['interacted', 'sendinput', 'sendmessage', 'agentmessage'].includes(kind)) {
      const from = str(event.sender_thread_id ?? event.sender ?? event.from) ?? session.id;
      const to = str(event.recipient_thread_id ?? event.recipient ?? event.to) ?? id;
      session.messages.push({ from, to, at, turnId, evidence, text: clipText(textOf(event.prompt ?? event.message ?? event.content)) });
    }
  };
  const itemEvent = (item: Obj, at: number, phase: string) => {
    const type = itemType(item.type);
    if (type === 'usermessage' && phase === 'itemcompleted') user(item, at, 'item');
    if (type === 'agentmessage' || type === 'assistantmessage') {
      if (phase === 'itemcompleted') response(item.text ?? item.content ?? item.message, at, str(item.id) ?? 'assistant:' + sequence);
    }
    if (type === 'filechange' && phase === 'itemcompleted') {
      const id = str(item.call_id ?? item.callId ?? item.id);
      if (id) editsByTool.add(id);
      if (item.status != null && statusOf(item.status) !== 'ok') return;
      const changes = Array.isArray(item.changes)
        ? records(item.changes).map(change => [str(change.path) ?? '', change] as const) : Object.entries(obj(item.changes));
      for (const [filePath, value] of changes) {
        const change = obj(value);
        if (!filePath) continue;
        const counts = diffLines(str(change.unified_diff ?? change.unifiedDiff ?? change.diff) ?? '');
        drafts.push({ path: filePath, at, turnId, callId: id, ...counts, kind: 'code_file' });
      }
    }
    if (type === 'subagentactivity') {
      const id = threadId(item);
      if (id && !(itemType(item.kind) === 'interacted' && phase === 'itemstarted')) agent(id, item, at, itemType(item.kind), 'Codex SubAgentActivity');
    } else if (type === 'collabagenttoolcall') {
      const kind = itemType(item.tool ?? item.name ?? item.kind);
      const states = obj(item.agents_states ?? item.agent_states ?? item.agentsStates);
      const ids = [...new Set([...targetIds(item.receiver_thread_ids ?? item.receiverThreadIds ?? item.thread_ids ?? item.targets),
        ...Object.keys(states), ...(threadId({ ...item, id: undefined }) ? [threadId({ ...item, id: undefined })!] : [])])];
      for (const id of ids) {
        const state = obj(states[id]);
        if (/^spawn/.test(kind)) agent(id, item, at, kind, 'Codex CollabAgentToolCall');
        if (phase !== 'itemcompleted') continue;
        if (['ok', 'failed', 'abandoned'].includes(statusOf(state.status ?? states[id]) ?? '')) agent(id, { ...item, ...state, status: state.status ?? states[id] }, at, 'completed', 'Codex CollabAgentToolCall agents_states');
        if (kind === 'wait' || kind === 'waitagent' || /send(input|message)/.test(kind)) {
          agent(id, item, at, kind, 'Codex CollabAgentToolCall');
        }
      }
    } else if (type === 'mcptoolcall' && phase === 'itemcompleted' && item.server === 'chorus') {
      session.anchors.push(anchor(str(item.tool ?? item.name) ?? 'mcp', obj(json(item.arguments)), at, turnId));
    }
  };

  return parseLog(file, cache, row => {
    sequence++;
    const payload = obj(row.payload);
    const at = time(row.timestamp ?? payload.timestamp) ?? session.lastAt;
    touch(session, at);
    if (row.type === 'session_meta') {
      const git = obj(payload.git);
      const source = obj(payload.source);
      const spawn = obj(obj(source.subagent).thread_spawn);
      session.id = str(payload.id ?? payload.session_id) ?? session.id;
      session.cwd = str(payload.cwd);
      session.workspacePaths = pathsOf(payload.runtime_workspace_roots);
      session.branch = str(git.branch);
      session.commitSha = str(git.commit_hash);
      session.parentId = str(spawn.parent_thread_id ?? payload.parent_thread_id);
      session.forkedFromId = str(payload.forked_from_id);
      session.threadSource = str(payload.thread_source ?? payload.source) ?? (Object.keys(source).length ? JSON.stringify(source) : undefined);
      session.depth = num(spawn.depth);
      session.role = str(spawn.agent_role);
      session.agentPath = str(spawn.agent_path);
      session.model = str(payload.model);
    } else if (row.type === 'turn_context') {
      session.cwd ??= str(payload.cwd);
      session.model = str(payload.model) ?? session.model;
      session.effort = str(payload.effort ?? payload.reasoning_effort) ?? session.effort;
      turnId = str(payload.turn_id) ?? turnId;
    } else if (row.type === 'event_msg' || row.type === 'item.completed' || row.type === 'item.started') {
      const event = row.type === 'event_msg' ? payload : row;
      const type = itemType(String(event.type).replace('.', ''));
      if (type === 'itemcompleted' || type === 'itemstarted') itemEvent(obj(event.item ?? obj(event.payload).item), at, type);
      else if (type === 'usermessage') user(event, at, 'legacy');
      else if (type === 'agentmessage' && event.phase !== 'commentary') response(event.message, at, 'assistant:' + sequence);
      else if (type === 'taskstarted' || type === 'turnstarted') {
        turnId = str(event.turn_id) ?? 'turn:' + sequence;
        pending = true;
      } else if (type === 'taskcomplete' || type === 'turncompleted' || type === 'turnaborted') {
        session.finishedAt = at;
        session.status = type === 'turnaborted' ? 'abandoned' : statusOf(event.status) ?? 'ok';
        pending = false;
        response(event.last_agent_message, at, 'assistant:' + sequence);
      } else if (type === 'tokencount') {
        const info = obj(event.info);
        const total = codexTurnUsage({ usage: info.total_token_usage ?? event.total_token_usage });
        const usage = codexTurnUsage({ usage: info.last_token_usage ?? event.usage });
        if (total) {
          session.usage = total;
          totalUsage = true;
        } else if (!totalUsage) session.usage = addUsage(session.usage, usage);
      }
    } else if (row.type === 'response_item') {
      const type = itemType(payload.type);
      const id = str(payload.call_id ?? payload.id) ?? 'call:' + sequence;
      if (type === 'functioncall' || type === 'customtoolcall') {
        const name = str(payload.name) ?? '';
        const raw = str(payload.input ?? payload.arguments) ?? '';
        if (/^(?:apply_patch|spawn_agent|send_message|send_input|wait_agent|agent_message|mcp__chorus__.*)$/.test(name)) {
          calls.set(id, { name, at, args: obj(json(payload.arguments ?? payload.input)), raw, turnId });
        }
      } else if (type === 'functioncalloutput' || type === 'customtoolcalloutput') {
        const call = calls.get(id);
        if (call) {
          call.output = toolOutput(payload.output);
          if (call.name === 'apply_patch' && !Object.keys(call.output).length) call.output.output = textOf(payload.output);
          call.outputAt = at;
          const exitCode = num(call.output.exit_code ?? obj(call.output.metadata).exit_code);
          call.failed = payload.is_error === true || call.output.is_error === true || call.output.success === false ||
            (exitCode !== undefined && exitCode !== 0) ||
            /(?:^|\n)(?:Process exited with code [1-9]|apply_patch verification failed|Failed to (?:write|find|read|delete) )/i.test(textOf(payload.output));
        }
      } else if (type === 'message' && payload.role === 'assistant' && payload.phase !== 'commentary') {
        response(payload.content, at, id);
      } else if (type === 'agentmessage') {
        const id = str(payload.to ?? payload.recipient ?? payload.agent_thread_id);
        if (id) agent(id, payload, at, type, 'Codex response_item agent_message');
      }
    }
  }, () => {
    for (const [id, call] of calls) {
      if (call.failed) continue;
      if (call.name === 'apply_patch' && !editsByTool.has(id) && call.outputAt !== undefined) {
        const result = call.output ?? {};
        const confirmed = result.success === true || num(result.exit_code ?? obj(result.metadata).exit_code) === 0 ||
          statusOf(result.status) === 'ok' || /^Success\b/i.test(textOf(result.output));
        for (const edit of patchEntries(str(call.args.patch ?? call.args.input) ?? call.raw)) {
          if (!drafts.some(item => item.path === edit.path && item.turnId === call.turnId && item.insertions === edit.insertions && item.deletions === edit.deletions)) {
            session.edits.push({ ...edit, at: call.outputAt, callId: id, unconfirmed:!confirmed, turnId: call.turnId, kind: 'code_file' });
          }
        }
      } else if (call.name === 'spawn_agent') {
        const childId = str(call.args.agent_thread_id ?? call.output?.agent_thread_id ?? call.output?.agent_id ?? call.output?.id);
        if (!childId || !agents.has(childId)) {
          const spawn: AgentSpawn = { id, agentId: childId, at: call.at, turnId: call.turnId, role: str(call.args.agent_type),
            description: str(call.args.message ?? call.args.prompt), model: str(call.args.model) };
          agents.set(childId ?? id, spawn);
        }
      } else if (call.name === 'wait_agent') {
        for (const [id, state] of Object.entries(obj(call.output?.status ?? call.output?.agents_states))) {
          if (!agents.has(id)) continue;
          const result = obj(state);
          const kind = Object.keys(result).find(key => /completed|errored|failed|shutdown/i.test(key));
          if (kind) agent(id, { status: kind, result: result[kind] }, call.outputAt ?? call.at, 'completed', 'Codex wait_agent result');
          agent(id, {}, call.outputAt ?? call.at, 'waitagent', 'Codex wait_agent');
        }
      } else if (['send_input', 'send_message', 'agent_message'].includes(call.name)) {
        for (const target of targetIds(call.args.id ?? call.args.target ?? call.args.agent_id ?? call.args.recipient ?? strs(call.args.targets))) {
          const from = str(call.args.from ?? call.args.sender) ?? session.id;
          const text = textOf(call.args.message ?? call.args.content);
          if (!session.messages.some(item => item.to === target && item.from === from && Math.abs(item.at - call.at) < 2000)) {
            session.messages.push({ from, to: target, at: call.at, turnId: call.turnId, text: clipText(text), evidence: 'Codex response_item ' + call.name });
          }
        }
      } else if (call.name.startsWith('mcp__chorus__')) {
        const event = anchor(call.name.slice('mcp__chorus__'.length), { ...call.args, ...call.output }, call.at, call.turnId);
        if (!session.anchors.some(item => item.tool === event.tool && item.dispatchId === event.dispatchId && Math.abs(item.at - event.at) < 2000)) session.anchors.push(event);
      }
    }
    session.edits.push(...drafts);
    session.spawns.push(...agents.values());
    if (pending) {
      session.finishedAt = undefined;
      session.status = 'running';
    }
    return session;
  });
}

export class CodexExtractor {
  constructor(private readonly sources: readonly string[] = ['sessions', 'archived_sessions'].map(name => path.join(homedir(), '.codex', name)),
    private readonly cache?: FlowCacheDb) {}

  async extract(since?: number): Promise<NativeSession[]> {
    const sessions = new Map<string, NativeSession>();
    const cutoff = since !== undefined && since > 0 ? since - 2 * 86_400_000 : 0;
    const fsPromises = cutoff > 0 ? await import('node:fs/promises') : null;
    for (const source of this.sources) {
      for (const file of await recursiveFiles(source, item => /\.jsonl(?:\.zst)?$/.test(item))) {
        if (fsPromises) {
          const info = await fsPromises.stat(file).catch(() => null);
          if (info && info.mtimeMs < cutoff) continue;
        }
        const session = await readCodex(file, this.cache);
        if (!session.startedAt && !session.cwd && !session.parentId) continue;
        const prior = sessions.get(session.id);
        if (!prior || prior.lastAt < session.lastAt) sessions.set(session.id, session);
      }
    }
    return [...sessions.values()];
  }
}
