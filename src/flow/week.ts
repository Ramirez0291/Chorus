import type { NativeSession } from './extractors/types.js';
import type { ChorusData } from './extractors/chorus.js';
import type { ResolvedProject } from './project-resolver.js';
import { scanSecrets } from '../memory/secret-guard.js';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';

export interface WeekProject { project: ResolvedProject; sessions: NativeSession[]; chorus: ChorusData }
type Event = { at: number; actor: string; kind: string; text: string; dispatchId?: number; taskId?: string; session?: string; turn?: number };

// Use local calendar boundaries. A daylight-saving change can make one day 23 or 25 hours.
export function weekBounds(now: number, offset: number) {
  const today = new Date(now);
  return Array.from({ length: 8 }, (_, i) =>
    new Date(today.getFullYear(), today.getMonth(), today.getDate() - 6 - offset * 7 + i).getTime());
}

function excerpt(text: string) {
  if (scanSecrets(text).length) return '内容可能包含密钥，已隐藏';
  return text.replace(/\s+/g, ' ').trim().slice(0, 260);
}

export function weeklyActivity(projects: WeekProject[], bounds: number[], now: number, sources = new Map<string,string>()) {
  const data = projects.filter(({project,chorus}) => project.isGitRepo || chorus.tasks.length ||
    !/^tmp[-_a-z0-9]{6,}$/i.test(project.name) || existsSync(project.projectId)).map(({ project, sessions, chorus }) => {
    const buckets = bounds.slice(0,7).map(at => ({
      at, counts: new Map<string,number>(), events: [] as Event[], files: new Set<string>(),
    }));
    const day = (time: number) => time > now || time >= bounds[7]! ? undefined : buckets[bounds.findLastIndex(t => t <= time)];
    function add(event: Event) {
      const entry = day(event.at);
      if (!entry) return;
      entry.counts.set(event.actor,(entry.counts.get(event.actor) ?? 0) + 1);
      entry.events.push(event);
    }
    const linked = new Set(chorus.dispatches.map(d => d.vendor + ':' + d.nativeSessionId));
    for (const s of sessions) {
      for (const edit of s.edits) {
        const bucket = day(edit.at);
        if (bucket && !bucket.files.has(edit.path)) {
          bucket.files.add(edit.path);
          add({ at: edit.at, actor: s.client ?? s.vendor, kind: 'edit', text: edit.path });
        }
      }
      if (linked.has(s.vendor + ':' + s.id)) continue;
      for (const [turn,t] of s.turns.entries()) {
        const text = t.text.trim();
        if (s.client) {
          add({ at: t.at, actor: s.client, kind: 'activity', text });
          continue;
        }
        if (!text || /^(?:<[^>]+>|# AGENTS\.md|# Chorus 交接包|\[Request interrupted|\[SUGGESTION MODE)/i.test(text)) continue;
        add({ at: t.at, actor: s.vendor, kind: t.kind === 'human' ? 'request' : 'answer', text, session:s.id, turn });
      }
    }
    const titles = new Map(chorus.tasks.map(t => [t.id,t.title]));
    for (const task of chorus.tasks)
      add({ at:task.at, kind:'plan', actor:task.coordinator ?? 'chorus', text:task.title, taskId:task.id });
    for (const d of chorus.dispatches) {
      const ref = { actor:d.vendor, dispatchId:d.id, taskId:d.taskId };
      add({ ...ref, at:d.startedAt ?? d.at, kind:'start', text:titles.get(d.taskId) ?? '任务' });
      if (d.finishedAt) add({ ...ref, at:d.finishedAt, kind:d.status, text:d.summary || titles.get(d.taskId) || '任务' });
    }
    for (const b of chorus.board)
      add({ at:b.at, actor:b.author?.split('#')[0] || 'chorus', kind:b.kind, text:b.body, dispatchId:b.dispatchId, taskId:b.taskId });
    for (const a of chorus.approvals) {
      add({ at:a.at, kind:'approval', actor:'chorus', text:a.action, taskId:a.taskId, dispatchId:a.dispatchId });
      if (a.decidedAt) add({ at:a.decidedAt, kind:a.status, actor:a.decidedVia === 'mcp' ? 'chorus' : 'human', text:a.action, taskId:a.taskId, dispatchId:a.dispatchId });
    }
    const days = buckets.map(b => {
      b.events.sort((a,b) => b.at-a.at);
      // Surface the question as well as the outcome, even on very busy days.
      const featured = ['request','contract','question','approved','denied','failed','succeeded','artifact_ref','milestone','answer','activity','edit']
        .map(k => b.events.find(e => e.kind === k)).filter((e): e is Event => !!e);
      const events = [...new Set([...featured,...b.events.slice(0,12)])].slice(0,12)
        .sort((a,b) => b.at-a.at).map(({session,turn,text,...e}) => {
          const short = excerpt(text);
          if (!session || turn === undefined || scanSecrets(text).length) return { ...e, text:short };
          const ref = createHash('sha256').update(JSON.stringify([e.actor,session,turn,e.at,text])).digest('hex');
          const turns = sessions.find(s => s.vendor === e.actor && s.id === session)!.turns;
          // Never pair turns across sessions. Keep the source text available only in the bridge process.
          const prior = e.kind === 'answer' ? turns.slice(0,turn).reverse().find(t => t.kind === 'human') : undefined;
          const context = prior && !scanSecrets(prior.text).length && !/^(?:<|# AGENTS|# Chorus)/.test(prior.text.trim())
            ? '此前的请求\n' + prior.text + '\n\n回复\n' : '';
          sources.set(ref,context + text);
          return { ...e, text:short, ref };
        });
      return { at:b.at, count:b.events.length, files:b.files.size, actors:Object.fromEntries(b.counts), events };
    });
    return { id:project.projectId, name:project.name, path:project.repoRoot ?? project.projectId, days,
      last: Math.max(...days.map(d => d.events[0]?.at ?? 0)) };
  }).filter(p => p.last).sort((a,b) => b.last-a.last);
  return { dates:bounds.slice(0,7), projects:data };
}
