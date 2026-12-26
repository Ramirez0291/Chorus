import type { NativeSession } from './extractors/types.js';
import { uniqueEdits } from './extractors/log-utils.js';
import type { ChorusData } from './extractors/chorus.js';
import type { GitCommit } from './extractors/git.js';
import type { FlowMemory } from './extractors/memory.js';
import { pathKey, relativeTo, type ResolvedProject } from './project-resolver.js';
import { scanSecrets } from '../memory/secret-guard.js';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';

export interface WeekProject {
  project: ResolvedProject;
  sessions: NativeSession[];
  chorus: ChorusData;
  commits?: GitCommit[];
  decisions?: FlowMemory[];
  gitNotice?: string;
}

interface Event {
  at: number;
  actor: string;
  kind: string;
  text: string;
  dispatchId?: number;
  taskId?: string;
  via?: string;
  role?: string;
  file?: string;
  original?: () => string;
  identity?: string;
}

// Local calendar boundaries also cover 23- and 25-hour days.
export function weekBounds(now: number, offset: number) {
  const today = new Date(now);
  return Array.from({ length: 8 }, (_, i) =>
    new Date(today.getFullYear(), today.getMonth(), today.getDate() - 6 - offset * 7 + i).getTime());
}

const hidden = '内容可能包含密钥，已隐藏';
/** 工具塞进对话的内容，不是人说的话 */
export const meta = /^(?:<[^>]+>|# AGENTS\.md|# Chorus 交接包|\[Request interrupted|\[SUGGESTION MODE)/i;
const rationale = /因为|为了|原因是|考虑到|之所以|因此|决定采用|改用|选择了|\b(?:because|due to|decided to|so that|in order to)\b/i;

function rationaleExcerpt(text: string) {
  const sentence = text.split(/(?<=[。！？!?])|\.\s+|\n/).find(s => rationale.test(s))?.trim();
  if (!sentence) return text;
  const start = Math.max(0, sentence.search(rationale) - 45);
  return (start ? '…' : '') + sentence.slice(start, start + 220);
}

function excerpt(text: string) {
  if (scanSecrets(text).length) return hidden;
  return text.replace(/\s+/g, ' ').trim().slice(0, 260);
}

function projectEvents({ project, sessions, chorus, commits, decisions }: WeekProject) {
  const events: Event[] = [];
  const linked = new Set(chorus.dispatches.filter(d => d.nativeSessionId).map(d => d.vendor + ':' + d.nativeSessionId));
  const nativeEdits = new Map<string,number[]>();
  const root = project.repoRoot ?? project.projectId;
  for (const s of sessions) {
    const key = s.vendor + ':' + s.id;
    const actor = s.client ?? s.vendor;
    const role = s.parentId ? (s.role && !scanSecrets(s.role).length ? s.role.slice(0,32) : '子代理') : undefined;
    const cwd = s.cwd ?? s.workspacePaths[0] ?? root;
    for (const edit of uniqueEdits(s.edits, cwd)) {
      const abs = path.resolve(cwd, edit.path);
      const file = pathKey(abs);
      if (!edit.unconfirmed && linked.has(key)) {
        const bucket = JSON.stringify([key,file]);
        const times = nativeEdits.get(bucket) ?? [];
        times.push(edit.at);
        nativeEdits.set(bucket,times);
      }
      events.push({ at: edit.at, actor, role, kind: edit.unconfirmed ? 'attempt' : s.client ? 'reported' : 'edit',
        file: edit.unconfirmed ? undefined : file, text: relativeTo(root, abs) || edit.path });
    }
    let previous: string | undefined;
    for (const t of s.turns) {
      const text = t.text.trim();
      const human = t.kind === 'human';
      const prior = previous;
      if (human) previous = undefined;
      if (!text || (!s.client && meta.test(text))) continue;
      // A child agent's prompt is not evidence that the user sent it.
      if (human && s.parentId) continue;
      if (human && !linked.has(key)) previous = text;
      const kind = s.client ? 'activity' : human ? 'request' : 'answer';
      // Dispatch summaries already cover the worker's output. Do not lose explanations.
      if (linked.has(key) && (human || !rationale.test(text))) continue;
      events.push({ at: t.at, actor: human ? 'human' : actor, via: human ? actor : undefined, role,
        kind, text, identity: JSON.stringify([key,t.id]),
        original: () => kind === 'answer' && prior && !scanSecrets(prior).length
          ? '此前的请求\n' + prior + '\n\n回复\n' + text : text });
    }
  }
  const titles = new Map(chorus.tasks.map(t => [t.id,t.title]));
  for (const task of chorus.tasks)
    events.push({ at:task.at, kind:'plan', actor:task.coordinator ?? 'chorus', text:task.title, taskId:task.id });
  for (const d of chorus.dispatches) {
    const ref = { actor:d.vendor, dispatchId:d.id, taskId:d.taskId };
    for (const edit of d.edits) {
      const abs = path.resolve(d.worktreePath ?? d.cwd ?? root,edit.path);
      const file = pathKey(abs);
      const times = nativeEdits.get(JSON.stringify([d.vendor + ':' + d.nativeSessionId,file]));
      if (times?.some(at => at >= (d.startedAt ?? d.at) && at <= Math.max(edit.at,d.finishedAt ?? 0))) continue;
      events.push({ ...ref, at:edit.at, kind:'edit', file, text:relativeTo(root,abs) || edit.path });
    }
    events.push({ ...ref, at:d.startedAt ?? d.at, kind:d.instruction ? 'instruction' : 'start',
      text:d.instruction ?? titles.get(d.taskId) ?? '任务' });
    if (d.finishedAt) events.push({ ...ref, at:d.finishedAt, kind:d.status, text:d.summary || titles.get(d.taskId) || '任务' });
  }
  for (const b of chorus.board)
    events.push({ at:b.at, actor:b.author?.split('#')[0] || 'chorus', kind:b.kind, text:b.body, dispatchId:b.dispatchId, taskId:b.taskId });
  for (const a of chorus.approvals) {
    events.push({ at:a.at, actor:'chorus', kind:'approval', text:a.action, taskId:a.taskId, dispatchId:a.dispatchId });
    if (a.decidedAt) events.push({ at:a.decidedAt, kind:a.status, actor:a.decidedVia === 'mcp' ? 'chorus' : 'human', text:a.action, taskId:a.taskId, dispatchId:a.dispatchId });
  }
  for (const c of commits ?? []) events.push({ at:c.at, actor:'Git', kind:'commit',
    text:c.sha.slice(0,8) + '  ' + c.subject, identity:c.sha, original:() => c.sha + '\n\n' + c.subject });
  for (const m of decisions ?? []) events.push({ at:m.at, actor:'chorus', kind:'decision',
    text:m.summary, identity:m.id, original:() => [m.summary,m.content,m.evidence_excerpt].filter(Boolean).join('\n\n') });
  return events;
}

function firstOfEach(events: Event[], kinds: string[]) {
  return kinds.flatMap(kind => events.find(e => e.kind === kind) ?? []);
}

export function weeklyActivity(projects: WeekProject[], bounds: number[], now: number, sources = new Map<string,string>()) {
  const dates = bounds.slice(0,-1);
  const data = projects.filter(({project,chorus}) => project.isGitRepo || chorus.tasks.length ||
    !/^tmp[-_a-z0-9]{6,}$/i.test(project.name) || existsSync(project.projectId)).map(input => {
    const { project } = input;
    const all = projectEvents(input).filter(e => e.at >= bounds[0]! && e.at < bounds.at(-1)! && e.at <= now)
      .sort((a,b) => b.at-a.at || a.actor.localeCompare(b.actor) || a.kind.localeCompare(b.kind));
    const show = ({ file, original, identity, text, ...e }: Event) => {
      const short = excerpt(text);
      if (!original || short === hidden) return { ...e, text: short };
      const full = original();
      if (scanSecrets(full).length) return { ...e, text: short };
      const ref = createHash('sha256').update(JSON.stringify([project.projectId,identity,e.at,full])).digest('hex');
      sources.set(ref, full);
      return { ...e, text:short, ref };
    };
    const fileCount = (events: Event[]) => new Set(events.flatMap(e => e.file ?? [])).size;
    const days = dates.map((at,i) => {
      const events = all.filter(e => e.at >= at && e.at < bounds[i+1]!);
      const counts = new Map<string,number>();
      for (const e of events) counts.set(e.actor,(counts.get(e.actor) ?? 0)+1);
      const featured = firstOfEach(events,['request','decision','commit','contract','question','approved','denied','failed','succeeded','artifact_ref','milestone','answer','activity','edit']);
      return { at, count:events.length, files:fileCount(events), actors:Object.fromEntries(counts),
        events:[...new Set([...featured,...events.slice(0,12)])].slice(0,12).sort((a,b) => b.at-a.at).map(show) };
    });
    // Use every event in the interval, including evidence omitted from the daily samples.
    const groups = new Map<string,Event[]>();
    for (const e of all) {
      if (['decision','commit','attempt','approval','start','instruction'].includes(e.kind)) continue;
      const key = JSON.stringify([e.actor,e.role]);
      const group = groups.get(key) ?? [];
      group.push(e);
      groups.set(key,group);
    }
    const contributors = [...groups.values()].map(events => {
      const sample = events.find(e => !e.file && !scanSecrets(e.text).length) ?? events[0]!;
      const files = [...new Map(events.filter(e => e.file).map(e => [e.file,excerpt(e.text)])).values()];
      return { actor:sample.actor, files: files.length, paths: files.slice(0,3), reported:events.some(e => e.kind === 'reported'),
        sample:show(sample) };
    });
    // A burst of commits today should not crowd the previous days out of the recap.
    const progress = all.filter(e => ['commit','milestone','succeeded','artifact_ref','activity','failed'].includes(e.kind));
    const highlights = dates.flatMap((at,i) => {
      const during = (e:Event) => e.at >= at && e.at < bounds[i+1]!;
      return progress.find(during) ?? all.find(e => during(e) && ['answer','plan','edit','request','attempt'].includes(e.kind)) ?? [];
    }).reverse();
    const outcomes = [...new Set([...highlights,...progress])].slice(0,3).sort((a,b) => a.at-b.at).map(show);
    const reasons = firstOfEach(all,['decision','approved','denied']);
    const discussion = all.filter(e => ['request','answer','milestone','activity','commit','instruction'].includes(e.kind) &&
      rationale.test(e.text) && !scanSecrets(e.text).length);
    const evidence = [...new Set([...reasons,...discussion])].slice(0,3).sort((a,b) => a.at-b.at).map(e =>
      discussion.includes(e) ? { ...show(e), text:excerpt(rationaleExcerpt(e.text)) } : show(e));
    const digest = { contributors, outcomes, evidence, files:fileCount(all),
      commits:all.filter(e => e.kind === 'commit').length, gitNotice:input.gitNotice };
    return { id:project.projectId, name:project.name, path:project.repoRoot ?? project.projectId, days, digest,
      last:all[0]?.at ?? 0 };
  }).filter(p => p.last).sort((a,b) => b.last-a.last || a.id.localeCompare(b.id));
  return { dates, projects:data };
}
