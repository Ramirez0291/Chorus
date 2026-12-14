import path from 'node:path';
import { homedir } from 'node:os';
import { addUsage, agyUsage } from '../../adapters/usage.js';
import type { FlowCacheDb } from '../cache-db.js';
import { localPath } from '../project-resolver.js';
import { anchor, clipText, directories, emptySession, entries, exists, json, num, obj, parseLog, pathsOf, readJson, records, statusOf, str, textOf, time, touch } from './log-utils.js';
import type { Obj } from './log-utils.js';
import type { AgentMessage, AgentSpawn, NativeSession } from './types.js';

interface Step {
  index: number;
  at: number;
  turnId?: string;
  groupTag?: string;
}

interface Conversation {
  session: NativeSession;
  steps: Step[];
  dir: string;
}

function argumentsOf(call: Obj): Obj {
  return obj(json(call.arguments ?? call.args ?? call.input ?? call.parameters ?? obj(call.function).arguments));
}

function stepType(value: unknown): string {
  return (str(value) ?? '').replace(/^(?:CORTEX_)?STEP_TYPE_/, '');
}

function readTranscript(file: string, session: NativeSession, cache?: FlowCacheDb): Promise<{ session: NativeSession; steps: Step[] }> {
  const steps: Step[] = [];
  let turnId: string | undefined;
  let workflow: string | undefined;
  let ordinal = 0;
  return parseLog(file, cache, raw => {
    const row = { ...raw, ...obj(raw.step) };
    const meta = obj(row.metadata);
    const type = stepType(row.type);
    const at = time(row.timestamp ?? row.createdAt ?? row.created_at ?? meta.timestamp ?? meta.createdAt ?? meta.created_at) ?? session.lastAt;
    touch(session, at);
    const step = num(row.stepIndex ?? row.step_index ?? row.index) ?? ordinal++;
    const workspace = obj(row.workspace);
    session.cwd ??= str(row.cwd ?? workspace.cwd ?? workspace.path ?? row.workspace);
    session.workspacePaths.push(...pathsOf(row.workspaceUris ?? workspace.workspaceUris ?? workspace.uris));
    const user = obj(row.user_input ?? row.userInput);
    const planner = obj(row.planner_response ?? row.plannerResponse);
    const system = obj(row.system_message ?? row.systemMessage);
    if (type === 'USER_INPUT' && ['USER_EXPLICIT', 'USER_INPUT_SOURCE_USER_EXPLICIT'].includes(str(row.source ?? user.source) ?? '')) {
      let text = textOf(user.content ?? user.text ?? user.userResponse ?? user.user_response ?? user.prompt ?? row.content ?? row.text);
      const req = /<USER_REQUEST>\s*([\s\S]*?)(?:<\/USER_REQUEST>|$)/i.exec(text);
      if (req) text = req[1] ?? text;
      text = text.replace(/<\/?USER_REQUEST>/gi, '').trim();
      turnId = 'step:' + step;
      workflow = undefined;
      if (text) session.turns.push({ id: turnId, at, kind: 'human', text: clipText(text) });
    } else if (type === 'SYSTEM_MESSAGE') {
      const text = textOf(system.content ?? system.text ?? row.content ?? row.text);
      const sender = /\[Message\][^\r\n]*\bsender=([\w-]+)/.exec(text)?.[1];
      if (sender) {
        const timestamp = /\[Message\][^\r\n]*\btimestamp=([^\s]+)/.exec(text)?.[1];
        session.messages.push({ from: sender, to: session.id, at: time(timestamp) ?? at,
          text: clipText(text.split(/\r?\n/).slice(1).join('\n') || text), turnId, evidence: 'Antigravity SYSTEM_MESSAGE sender' });
      }
    } else if (type === 'PLANNER_RESPONSE') {
      const text = textOf(planner.text ?? planner.response ?? planner.content ?? row.text ?? row.content);
      if (text.trim()) {
        session.turns.push({ id: 'step:' + step, at, kind: 'agent', text: clipText(text) });
        session.finalText = clipText(text);
        session.finalChars = text.length;
      }
      session.usage = addUsage(session.usage, agyUsage({ usage: planner.usage ?? row.usage ?? row }));
      session.model = str(planner.model ?? row.model) ?? session.model;
      const calls = records(planner.tool_calls ?? planner.toolCalls ?? row.tool_calls ?? row.toolCalls);
      const nameOf = (call: Obj) => str(call.name ?? call.tool_name ?? call.toolName ?? obj(call.function).name);
      if (calls.some(call => nameOf(call) === 'run_workflow')) workflow = 'run_workflow:' + step;
      for (const [index, call] of calls.entries()) {
        const name = nameOf(call);
        const args = argumentsOf(call);
        const id = str(call.id ?? call.toolCallId ?? call.tool_call_id) ?? `step:${step}:tool:${index}`;
        if (name === 'invoke_subagent') {
          const descriptor = obj(args.subagentDescriptor ?? args.SubagentDescriptor);
          const output = obj(json(call.result ?? call.response));
          session.spawns.push({ id, at, turnId, groupTag: str(args.groupTag ?? args.GroupTag) ?? workflow,
            agentId: str(args.ConversationId ?? args.conversationId ?? output.conversationId),
            description: str(args.Description ?? args.description ?? args.Goal ?? args.Prompt), role: str(args.Role ?? args.role ?? descriptor.role),
            agentType: str(args.Type ?? args.TypeName ?? args.SubagentType ?? args.subagentType ?? descriptor.typeName) });
        } else if (name === 'send_message') {
          const to = str(args.Recipient ?? args.recipient ?? args.ConversationId ?? args.conversationId ?? args.Target);
          if (to) session.messages.push({ from: session.id, to, at, turnId, text: clipText(textOf(args.Message ?? args.Content ?? args.message ?? args.content)), evidence: 'Antigravity send_message recipient' });
        } else if (name === 'write_file' || name === 'edit_file' || name === 'read_file') {
          const filePath = localPath(str(args.Path ?? args.path ?? args.FilePath) ?? '');
          if (!filePath) continue;
          const isArtifact = args.ArtifactMetadata != null || args.artifactMetadata != null;
          if (path.isAbsolute(filePath) && !isArtifact && !session.cwd && !session.workspacePaths.length) {
            session.workspacePaths.push(path.dirname(filePath));
          }
          const result = obj(json(call.result ?? call.response));
          const status = str(result.status ?? call.status) ?? '';
          if (name !== 'read_file' && !result.error && result.success !== false && !/failed|error|denied|cancel/i.test(status)) {
            session.edits.push({ path: filePath, at, turnId, callId: id, insertions: 0, deletions: 0,
              unconfirmed: result.success !== true && !/^(success|ok|completed|succeeded)$/i.test(status),
              kind: isArtifact ? 'doc_artifact' : 'code_file' });
          }
        } else if (name === 'call_mcp_tool' && (args.ServerName ?? args.serverName ?? args.server) === 'chorus') {
          const tool = str(args.ToolName ?? args.toolName ?? args.tool) ?? 'call_mcp_tool';
          session.anchors.push(anchor(tool, obj(json(args.Arguments ?? args.ToolArguments ?? args.arguments ?? args.Input)), at, turnId));
        }
      }
    } else if (type === 'GENERIC') {
      const text = textOf(row.content ?? row.text);
      const cid = /"conversationId"\s*:\s*"([0-9a-f-]{36})"/i.exec(text)?.[1];
      if (cid) {
        const unlinked = session.spawns.find(item => !item.agentId && Math.abs(at - item.at) <= 120_000);
        if (unlinked) unlinked.agentId = cid;
      }
      const parsed = json(text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        session.workspacePaths.push(...pathsOf((parsed as Obj).workspaceUris));
      }
    }
    steps.push({ index: step, at, turnId, groupTag: workflow });
  }, () => ({ session, steps }));
}

function idOf(value: unknown): string | undefined {
  return str(value) ?? str(obj(value).conversationId ?? obj(value).id);
}

function addMessage(session: NativeSession, message: AgentMessage): void {
  const index = session.messages.findIndex(existing => existing.from === message.from && existing.to === message.to
    && (existing.at === message.at || (existing.text === message.text && Math.abs(existing.at - message.at) < 1000)));
  if (index >= 0) session.messages[index] = message;
  else session.messages.push(message);
}

export class AgyExtractor {
  constructor(private readonly sources: readonly string[] = ['antigravity', 'antigravity-cli'].map(name => path.join(homedir(), '.gemini', name, 'brain')),
    private readonly cache?: FlowCacheDb) {}

  async extract(since?: number): Promise<NativeSession[]> {
    const byId = new Map<string, Conversation>();
    const pendingLinks: { parent: Conversation; id: string; meta: Obj }[] = [];
    const cutoff = since !== undefined && since > 0 ? since - 2 * 86_400_000 : 0;
    for (const root of this.sources) {
      for (const dir of await directories(root)) {
        const id = path.basename(dir);
        const system = path.join(dir, '.system_generated');
        const full = path.join(system, 'logs', 'transcript_full.jsonl');
        const short = path.join(system, 'logs', 'transcript.jsonl');
        const file = await exists(full) ? full : short;
        const transcript = await exists(file) ? file : path.join(dir, 'transcript.jsonl');
        const hasTranscript = await exists(transcript);
        if (cutoff > 0 && hasTranscript) {
          const info = await import('node:fs/promises').then(fs => fs.stat(transcript).catch(() => null));
          if (info && info.mtimeMs < cutoff) continue;
        }
        const descFiles = await entries(path.join(system, 'subagents'));
        const messageFiles = await entries(path.join(system, 'messages'));
        if (!descFiles.length && !messageFiles.length && !hasTranscript) continue;
        const parsed = await readTranscript(transcript, emptySession('agy', id, transcript), this.cache);
        const conversation = { ...parsed, dir };
        const prior = byId.get(id);
        if (!prior || parsed.session.lastAt > prior.session.lastAt) byId.set(id, conversation);
        for (const file of descFiles.filter(file => file.endsWith('.json'))) {
          const meta = await readJson(file);
          pendingLinks.push({ parent: conversation, id: str(meta.conversationId) ?? path.basename(file, '.json'), meta });
        }
        for (const file of messageFiles.filter(file => file.endsWith('.json'))) {
          const message = await readJson(file);
          const from = idOf(message.sender);
          const to = idOf(message.recipient) ?? id;
          const at = time(message.timestamp);
          if (!from || at === undefined) continue;
          const name = str(obj(obj(obj(message.sourceMetadata).tool).toolCall).name);
          addMessage(conversation.session, { from, to, at, text: clipText(textOf(message.content)), isReturn: /return|finish|complete/i.test(name ?? ''),
            evidence: 'Antigravity messages JSON sender/recipient' });
          touch(conversation.session, at);
        }
      }
    }
    const used = new Set<AgentSpawn>();
    for (const { parent, id, meta } of pendingLinks) {
      if (byId.get(parent.session.id) !== parent || id === parent.session.id) continue;
      const { session, steps } = parent;
      const stepIndex = num(meta.spawnStepIndex);
      const step = steps.find(item => item.index === stepIndex);
      const descriptor = obj(meta.subagentDescriptor);
      const child = byId.get(id)?.session ?? emptySession('agy', id, path.join(parent.dir, '.system_generated', 'subagents', id + '.json'));
      if (child.parentId) continue;
      child.parentId = session.id;
      child.role = str(descriptor.role ?? descriptor.typeName);
      const uris = pathsOf(meta.workspaceUris);
      child.workspacePaths.unshift(...uris);
      if (uris.length && !session.workspacePaths.length) session.workspacePaths.push(...uris);
      child.status = statusOf(obj(meta.state).status ?? obj(meta.state).type ?? meta.state);
      const roleStr = str(descriptor.role);
      const stepAt = step?.at || child.startedAt || session.startedAt;
      const spawn = session.spawns.find(item => item.agentId === id)
        ?? session.spawns.find(item => !item.agentId && !used.has(item) && (item.at === step?.at || item.id.startsWith(`step:${stepIndex}:`)))
        ?? session.spawns
          .filter(item => !item.agentId && !used.has(item) && (!roleStr || !item.role || item.role === roleStr) && Math.abs(stepAt - item.at) <= 180_000)
          .sort((a, b) => Math.abs(stepAt - a.at) - Math.abs(stepAt - b.at))[0]
        ?? { id, at: stepAt, turnId: step?.turnId, groupTag: step?.groupTag };
      if (!session.spawns.includes(spawn)) session.spawns.push(spawn);
      used.add(spawn);
      const delivered = session.messages.filter(message => message.from === id && message.to === session.id)
        .sort((a, b) => b.at - a.at);
      const terminal = ['ok', 'failed', 'abandoned'].includes(child.status ?? '');
      const returned = delivered.find(message => message.isReturn) ?? (terminal || !child.status ? delivered[0] : undefined);
      const ended = time(meta.finishedAt ?? obj(meta.state).finishedAt);
      child.finishedAt = ended ?? (terminal ? child.lastAt || returned?.at : returned?.at);
      child.status ??= returned ? 'ok' : undefined;
      if (returned) returned.isReturn = true;
      Object.assign(spawn, {
        agentId: id, role: str(descriptor.role) ?? spawn.role, agentType: str(descriptor.typeName) ?? spawn.agentType,
        status: child.status, finishAt: child.finishedAt, absorbAt: returned?.at,
        returnChars: returned?.text.length || child.finalChars, result: returned?.text || child.finalText,
      });
      touch(child, spawn.at);
      if (!byId.has(id)) byId.set(id, { session: child, steps: [], dir: '' });
    }
    const sessions = [...byId.values()].map(value => value.session);
    for (const session of sessions) {
      const seen = new Set([session.id]);
      let parent = session.parentId;
      let depth = 0;
      while (parent && !seen.has(parent)) {
        seen.add(parent);
        depth++;
        const owner = byId.get(parent)?.session;
        if (!owner) break;
        if (!session.cwd && !session.workspacePaths.length) {
          session.cwd = owner.cwd;
          session.workspacePaths.push(...owner.workspacePaths);
        }
        parent = owner.parentId;
      }
      session.depth = depth;
    }
    return sessions;
  }
}
