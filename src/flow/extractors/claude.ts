import path from 'node:path';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { addUsage, claudeUsage } from '../../adapters/usage.js';
import type { FlowCacheDb } from '../cache-db.js';
import { diffLines } from './patch.js';
import { anchor, clipText, directories, emptySession, entries, num, obj, parseLog, readJson, records, statusOf, str, textOf, time, touch } from './log-utils.js';
import type { Obj } from './log-utils.js';
import type { AgentSpawn, FileEdit, NativeSession } from './types.js';

interface ReturnEvent {
  at: number;
  toolUseId?: string;
  agentId?: string;
  result: Obj;
  text: string;
  chars: number;
  error: boolean;
}

interface ClaudeLog {
  session: NativeSession;
  returns: ReturnEvent[];
}

function generatedUser(row: Obj, text: string): boolean {
  return row.isMeta === true || row.isCompactSummary === true || row.isSidechain === true
    || ['task-notification', 'peer'].includes(str(obj(row.origin).kind) ?? '')
    || ['task_notification', 'peer', 'auto_continuation', 'host_synthetic'].includes(str(row.turnOrigin) ?? '')
    || /^\s*<(?:task-notification|local-command-[\w-]+|command-[\w-]+|system-reminder)(?:\s|>)/.test(text);
}

function readClaude(file: string, id: string, cache?: FlowCacheDb): Promise<ClaudeLog> {
  const session = emptySession('claude', id, file);
  const returns: ReturnEvent[] = [];
  const edits = new Map<string, FileEdit>();
  const history = new Map<string, FileEdit>();
  const seenMessages = new Set<string>();
  let turnId: string | undefined;
  let sequence = 0;
  return parseLog(file, cache, row => {
    const at = time(row.timestamp ?? row.createdAt ?? obj(row.snapshot).timestamp) ?? session.lastAt;
    touch(session, at);
    session.cwd ??= str(row.cwd);
    session.branch ??= str(row.gitBranch);
    const message = obj(row.message);
    const blocks = records(message.content);
    const id = str(row.uuid) ?? String(++sequence);

    if (row.type === 'file-history-snapshot' || row.type === 'file-history-delta') {
      for (const container of [row, obj(row.snapshot), obj(row.delta)]) {
        for (const [key, value] of Object.entries(obj(container.trackedFileBackups ?? container.fileBackups ?? container.backups ?? container.changes))) {
          const backup = obj(obj(value).backup ?? value);
          const parent = str(backup.realParentDir);
          if (!parent) continue;
          const filePath = path.join(parent, path.basename(key.replace(/\\/g, '/')));
          const prior = history.get(filePath);
          if (!prior || at > prior.at) history.set(filePath, { path: filePath, at, unconfirmed: true, insertions: 0, deletions: 0, kind: 'code_file' });
        }
      }
    }
    if (row.type === 'assistant') {
      const messageId = str(message.id) ?? id;
      const text = blocks.filter(block => block.type === 'text').map(textOf).join('\n') || (typeof message.content === 'string' ? message.content : '');
      // Consecutive tool blocks can share an API message ID and usage record.
      if (!seenMessages.has(messageId)) {
        seenMessages.add(messageId);
        session.usage = addUsage(session.usage, claudeUsage(message));
      }
      session.model = str(message.model) ?? session.model;
      if (text.trim()) {
        session.turns.push({ id, at, kind: 'agent', text: clipText(text) });
        session.finalText = clipText(text);
        session.finalChars = text.length;
      }
      for (const block of blocks) {
        if (block.type !== 'tool_use') continue;
        const name = str(block.name) ?? '';
        const toolId = str(block.id) ?? id;
        const input = obj(block.input);
        if (name === 'Agent' || name === 'Task') {
          session.spawns.push({ id: toolId, at, turnId: turnId ?? messageId, description: str(input.description),
            agentType: str(input.subagent_type), role: str(input.subagent_type), model: str(input.model),
            requestShape: input.run_in_background === true ? 'background' : 'foreground',
            groupTag: str(input.groupTag ?? input.group_tag) ?? (input.team_name ? 'swarm:' + input.team_name : undefined) });
        } else if (['Edit', 'Write', 'NotebookEdit'].includes(name)) {
          const filePath = str(input.file_path ?? input.notebook_path);
          if (filePath) {
            const edit: FileEdit = { path: filePath, at, turnId, branch:str(row.gitBranch) ?? session.branch,
              callId: toolId, kind: 'code_file', insertions: 0, deletions: 0 };
            edits.set(toolId, edit);
          }
        } else if (name === 'SendMessage') {
          const to = str(input.to ?? input.recipient) ?? str(obj(input.to ?? input.recipient).id);
          if (to) session.messages.push({ from: session.id, to, at, turnId, text: clipText(textOf(input.message ?? input.content)), evidence: 'Claude SendMessage recipient' });
        } else if (name.startsWith('mcp__chorus__')) {
          session.anchors.push(anchor(name.slice('mcp__chorus__'.length), input, at, turnId));
        }
      }
    }
    if (row.type !== 'user') return;
    const text = textOf(message.content ?? row.content);
    const result = obj(row.toolUseResult);
    const resultBlocks = blocks.filter(block => block.type === 'tool_result');
    for (const block of resultBlocks) {
      const toolUseId = str(block.tool_use_id);
      const edit = toolUseId ? edits.get(toolUseId) : undefined;
      if (edit) {
        edits.delete(toolUseId!);
        if (block.is_error === true || result.isError === true ||
            /^(failed|error|cancelled|canceled|denied)$/i.test(str(result.status) ?? '')) continue;
        edit.at = at;
        session.edits.push(edit);
        const patch = result.structuredPatch ?? obj(block.toolUseResult).structuredPatch;
        if (Array.isArray(patch)) {
          const lines = records(patch).flatMap(hunk => Array.isArray(hunk.lines) ? hunk.lines : []);
          edit.insertions = lines.filter(line => typeof line === 'string' && line.startsWith('+')).length;
          edit.deletions = lines.filter(line => typeof line === 'string' && line.startsWith('-')).length;
        } else if (typeof patch === 'string') Object.assign(edit, diffLines(patch));
        continue;
      }
      if (!session.spawns.some(spawn => spawn.id === toolUseId) && !result.agentId) continue;
      const resultText = textOf(result.handbackReport) || textOf(block.content);
      returns.push({ at, toolUseId, agentId: str(result.agentId), result: { ...result, handbackReport: undefined },
        text: clipText(resultText), chars: resultText.length, error: block.is_error === true });
    }
    if (str(obj(row.origin).kind) === 'task-notification' || row.turnOrigin === 'task_notification' || text.includes('<task-notification>')) {
      const notification = obj(row.taskNotification ?? row.notification);
      const agentId = str(result.agentId ?? notification.agentId ?? obj(row.origin).agentId ?? row.agentId)
        ?? /<(?:agent-id|task-id)>\s*([^<]+)\s*<\//.exec(text)?.[1].trim();
      const toolUseId = str(notification.toolUseId) ?? /<tool-use-id>\s*([^<]+)\s*<\//.exec(text)?.[1].trim();
      const response = /<result>([\s\S]*?)<\/result>/.exec(text)?.[1]?.trim() || text;
      returns.push({ at, agentId, toolUseId, result, text: clipText(response), chars: response.length,
        error: /<status>failed<\/status>/.test(text) });
    } else if (!resultBlocks.length && text.trim() && !generatedUser(row, text)) {
      turnId = id;
      session.turns.push({ id, at, kind: 'human', text: clipText(text) });
    }
  }, () => {
    const paths = new Set(session.edits.map(edit => path.normalize(path.resolve(session.cwd ?? '.', edit.path))));
    for (const [filePath, edit] of history) if (!paths.has(path.normalize(filePath))) session.edits.push(edit);
    return { session, returns };
  });
}

function applyReturn(spawn: AgentSpawn, entry: ReturnEvent): void {
  const state = str(entry.result.status);
  spawn.agentId ??= entry.agentId;
  if (state && /async_launched|running|pending/i.test(state) && !entry.error) return;
  spawn.absorbAt = Math.max(spawn.absorbAt ?? 0, entry.at);
  spawn.durationMs = num(entry.result.totalDurationMs) ?? spawn.durationMs;
  spawn.finishAt ??= spawn.durationMs === undefined ? entry.at : Math.min(entry.at, spawn.at + spawn.durationMs);
  spawn.tokens = num(entry.result.totalTokens) ?? spawn.tokens;
  if (entry.result.toolStats) spawn.toolStats = obj(entry.result.toolStats);
  spawn.result = entry.text || spawn.result;
  spawn.returnChars = entry.chars || spawn.returnChars;
  spawn.status = entry.error ? 'failed' : statusOf(state) ?? 'ok';
}

export class ClaudeExtractor {
  constructor(private readonly sources: readonly string[] = [path.join(homedir(), '.claude', 'projects')], private readonly cache?: FlowCacheDb) {}

  async extract(since?: number): Promise<NativeSession[]> {
    const bundles: NativeSession[][] = [];
    const cutoff = since !== undefined && since > 0 ? since - 2 * 86_400_000 : 0;
    const fsPromises = cutoff > 0 ? await import('node:fs/promises') : null;
    for (const source of this.sources) {
      for (const dir of [source, ...await directories(source)]) {
        for (const file of await entries(dir)) {
          if (!file.endsWith('.jsonl')) continue;
          if (fsPromises) {
            const info = await fsPromises.stat(file).catch(() => null);
            if (info && info.mtimeMs < cutoff) continue;
          }
          const id = path.basename(file, '.jsonl');
          const parent = await readClaude(file, id, this.cache);
          const agentDir = path.join(dir, id, 'subagents');
          const files = await entries(agentDir);
          const agentIds = [...new Set(files.flatMap(item => /^agent-(.+)\.(?:meta\.json|jsonl)$/.exec(path.basename(item))?.[1] ?? []))];
          const children = [];
          for (const childId of agentIds) {
            const prefix = path.join(agentDir, 'agent-' + childId);
            const [log, meta] = await Promise.all([readClaude(prefix + '.jsonl', childId, this.cache), readJson(prefix + '.meta.json')]);
            children.push({ ...log, meta });
          }
          const logs = [parent, ...children];
          const ownerByTool = new Map(logs.flatMap(log => log.session.spawns.map(spawn => [spawn.id, { log, spawn }] as const)));
          // Launch acknowledgments often carry the only agentId when a sidecar is missing.
          for (const log of logs) for (const entry of log.returns) {
            const spawn = entry.toolUseId ? ownerByTool.get(entry.toolUseId)?.spawn : undefined;
            if (spawn) spawn.agentId ??= entry.agentId;
          }
          for (const { session, meta } of children) {
            const toolUseId = str(meta.toolUseId);
            const owner = (toolUseId ? ownerByTool.get(toolUseId) : undefined)
              ?? [...ownerByTool.values()].find(item => item.spawn.agentId === session.id);
            const container = owner?.log.session ?? parent.session;
            const spawn = owner?.spawn ?? { id: toolUseId ?? session.id, at: session.startedAt, agentId: session.id };
            if (!owner) container.spawns.push(spawn);
            session.parentId = container.id;
            session.depth = num(meta.spawnDepth);
            session.role = str(meta.agentType);
            session.model = str(meta.model) ?? session.model;
            session.cwd ??= container.cwd;
            session.branch ??= container.branch;
            spawn.agentId = session.id;
            spawn.depth = session.depth;
            spawn.agentType = session.role ?? spawn.agentType;
            spawn.description = str(meta.description) ?? spawn.description;
            spawn.model = session.model ?? spawn.model;
            const shape = str(meta.requestShape);
            if (shape === 'foreground' || shape === 'background') spawn.requestShape = shape;
            if (meta.finished) {
              session.finishedAt = time(meta.finishedAt ?? obj(meta.finished).timestamp ?? meta.finished) ?? (session.lastAt || undefined);
              session.status = statusOf(obj(meta.finished).status ?? meta.status) ?? 'ok';
              spawn.finishAt = session.finishedAt;
              spawn.status = session.status;
            }
            spawn.returnChars = session.finalChars;
            spawn.result = session.finalText;
          }
          for (const log of logs) for (const entry of log.returns) {
            const spawn = log.session.spawns.find(item => item.id === entry.toolUseId || (entry.agentId && item.agentId === entry.agentId))
              ?? (entry.agentId ? logs.flatMap(other => other.session.spawns).find(item => item.agentId === entry.agentId) : undefined);
            if (spawn) applyReturn(spawn, entry);
          }
          bundles.push(logs.map(log => log.session));
        }
      }
    }
    // Imported projects can reuse a log basename. An ambiguous bare ID must
    // neither overwrite another project nor be bound to a dispatch by guess.
    const locations = new Map<string,Set<string>>();
    for (const bundle of bundles) {
      const root = bundle[0]!;
      const dirs = locations.get(root.id) ?? new Set<string>();
      dirs.add(root.cwd ?? path.dirname(root.sourcePath));
      locations.set(root.id,dirs);
    }
    const result = new Map<string,NativeSession>();
    for (const bundle of bundles) {
      const root = bundle[0]!;
      if (locations.get(root.id)!.size > 1) {
        const hash = createHash('sha256').update(root.cwd ?? path.dirname(root.sourcePath)).digest('hex').slice(0,12);
        const ids = new Map(bundle.map(s => [s.id,s.id + '-' + hash]));
        for (const s of bundle) {
          s.id = ids.get(s.id)!;
          if (s.parentId) s.parentId = ids.get(s.parentId) ?? s.parentId;
          for (const spawn of s.spawns) if (spawn.agentId) spawn.agentId = ids.get(spawn.agentId) ?? spawn.agentId;
          for (const m of s.messages) {
            m.from = ids.get(m.from) ?? m.from;
            m.to = ids.get(m.to) ?? m.to;
          }
        }
      }
      for (const s of bundle) {
        const prior = result.get(s.id);
        if (!prior || prior.lastAt < s.lastAt) result.set(s.id,s);
      }
    }
    return [...result.values()];
  }
}
