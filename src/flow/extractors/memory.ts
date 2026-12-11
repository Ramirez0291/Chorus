import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { getMemoryPaths } from '../../memory/paths.js';
import { parseMemoryFile } from '../../memory/parser.js';
import { computeTrustScore } from '../../memory/schema.js';
import type { MemoryRecord } from '../../memory/schema.js';
import { recursiveFiles, time } from './log-utils.js';

export interface FlowMemory extends MemoryRecord {
  at: number;
  trustScore: number;
}

export class MemoryExtractor {
  constructor(private readonly home: string) {}

  async extract(opts: { includePrivate?: boolean; now?: number } = {}): Promise<FlowMemory[]> {
    const paths = getMemoryPaths(path.join(this.home, 'memory'));
    const now = opts.now ?? Date.now();
    const records = new Map<string, FlowMemory>();
    for (const root of opts.includePrivate ? [paths.workDir, paths.privateDir] : [paths.workDir]) {
      for (const file of await recursiveFiles(root, file => file.endsWith('.md'))) {
        try {
          const zone = root === paths.privateDir ? 'private' : 'work';
          const record = parseMemoryFile(await readFile(file, 'utf8'), { id: path.basename(file, '.md'), zone });
          if (record.zone !== zone || record.status !== 'active' || (time(record.effective_from) ?? 0) > now) continue;
          records.set(record.id, { ...record, at: time(record.created_at) ?? 0, trustScore: computeTrustScore(record, new Date(now)) });
        } catch { /* Invalid or concurrently replaced records do not enter the graph. */ }
      }
    }
    return [...records.values()];
  }
}
