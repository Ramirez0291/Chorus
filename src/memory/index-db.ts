import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { buildFtsMatchQueries, tokenizeForIndex } from './cjk-tokenizer.js';
import { assertSafeWritePath } from './paths.js';
import {
  computeTrustScore,
  type EvidenceLevel,
  type MemoryRecord,
  type MemoryStatus,
  type MemoryType,
  type MemoryZone,
  type SearchMemoriesInput,
  type SearchMemoryHit,
} from './schema.js';
import type { ShallowItem } from './shallow.js';

const SCHEMA_VERSION = 2;

export interface IndexedFile {
  id: string;
  mtimeMs: number;
}

interface MetaRow {
  id: string;
  summary: string;
  content: string;
  type: MemoryType;
  zone: MemoryZone;
  status: MemoryStatus;
  project: string;
  tags_json: string;
  evidence_level: EvidenceLevel;
  confirmations: number;
  effective_from: string;
  created_at: string;
  trust: number;
  score: number;
}

function toSearchMemoryHit(row: MetaRow): SearchMemoryHit {
  return {
    id: row.id,
    summary: row.summary,
    content: row.content,
    type: row.type,
    zone: row.zone,
    status: row.status,
    project: row.project,
    tags: JSON.parse(row.tags_json) as string[],
    evidence_level: row.evidence_level,
    confirmations: row.confirmations,
    trust_score: row.trust,
    effective_from: row.effective_from,
    created_at: row.created_at,
    score: row.score,
  };
}

export class IndexDb {
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(dbPath: string) {
    assertSafeWritePath(dbPath);
    mkdirSync(dirname(dbPath), { recursive: true });

    this.db = new DatabaseSync(dbPath);
    try {
      this.db.exec('PRAGMA journal_mode = WAL;');
      this.db.exec('PRAGMA busy_timeout = 5000;');
      this.db.function(
        'trust_score',
        { deterministic: true },
        (evidenceLevel, confirmations, effectiveFrom, status, nowMs) =>
          computeTrustScore(
            {
              evidence_level: evidenceLevel as EvidenceLevel,
              confirmations: Number(confirmations),
              effective_from: String(effectiveFrom),
              status: status as MemoryStatus,
            },
            new Date(Number(nowMs)),
          ),
      );
      this.ensureSchema();
      this.db.prepare('SELECT COUNT(*) FROM memories_meta').get();
      this.db.prepare('SELECT rowid FROM memories_fts LIMIT 1').get();
    } catch (err) {
      this.db.close();
      throw err;
    }
  }

  private ensureSchema(): void {
    const { user_version } = this.db.prepare('PRAGMA user_version').get() as {
      user_version: number;
    };
    if (user_version === SCHEMA_VERSION) {
      return;
    }
    this.db.exec(`
      DROP TABLE IF EXISTS memories_fts;
      DROP TABLE IF EXISTS memories_meta;

      -- 记忆元数据缓存表（Markdown 文件是唯一权威来源）
      CREATE TABLE memories_meta (
        id TEXT PRIMARY KEY,
        file_path TEXT NOT NULL,
        mtime_ms REAL NOT NULL,
        summary TEXT NOT NULL,
        content TEXT NOT NULL,
        type TEXT NOT NULL,
        zone TEXT NOT NULL,
        status TEXT NOT NULL,
        project TEXT NOT NULL,
        tags_json TEXT NOT NULL,
        evidence_level TEXT NOT NULL,
        confirmations INTEGER NOT NULL,
        effective_from TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX idx_memories_meta_filter ON memories_meta (status, project, zone, type);

      -- FTS5 预分词检索虚拟表（unicode61 + 预切分 CJK token）
      CREATE VIRTUAL TABLE memories_fts USING fts5(
        id UNINDEXED,
        summary_tokens,
        body_tokens,
        tags_tokens,
        tokenize='unicode61'
      );

      PRAGMA user_version = ${SCHEMA_VERSION};
    `);
  }

  private runInTransaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const result = fn();
      this.db.exec('COMMIT;');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK;');
      throw error;
    }
  }

  upsertMemory(record: MemoryRecord, filePath: string, mtimeMs: number): void {
    this.runInTransaction(() => {
      this.db
        .prepare(`
          INSERT INTO memories_meta (
            id, file_path, mtime_ms, summary, content, type, zone, status, project,
            tags_json, evidence_level, confirmations, effective_from, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            file_path = excluded.file_path,
            mtime_ms = excluded.mtime_ms,
            summary = excluded.summary,
            content = excluded.content,
            type = excluded.type,
            zone = excluded.zone,
            status = excluded.status,
            project = excluded.project,
            tags_json = excluded.tags_json,
            evidence_level = excluded.evidence_level,
            confirmations = excluded.confirmations,
            effective_from = excluded.effective_from,
            created_at = excluded.created_at
        `)
        .run(
          record.id,
          filePath,
          mtimeMs,
          record.summary,
          record.content,
          record.type,
          record.zone,
          record.status,
          record.project,
          JSON.stringify(record.tags),
          record.evidence_level,
          record.confirmations,
          record.effective_from,
          record.created_at,
        );

      this.db.prepare('DELETE FROM memories_fts WHERE id = ?').run(record.id);
      this.db
        .prepare(
          'INSERT INTO memories_fts (id, summary_tokens, body_tokens, tags_tokens) VALUES (?, ?, ?, ?)',
        )
        .run(
          record.id,
          tokenizeForIndex(record.summary),
          tokenizeForIndex(record.content),
          tokenizeForIndex(record.tags.join(' ')),
        );
    });
  }

  removeMemory(id: string): void {
    this.runInTransaction(() => {
      this.db.prepare('DELETE FROM memories_fts WHERE id = ?').run(id);
      this.db.prepare('DELETE FROM memories_meta WHERE id = ?').run(id);
    });
  }

  clear(): void {
    this.runInTransaction(() => {
      this.db.exec('DELETE FROM memories_fts;');
      this.db.exec('DELETE FROM memories_meta;');
    });
  }

  getIndexedFiles(): Map<string, IndexedFile> {
    const rows = this.db.prepare('SELECT id, file_path, mtime_ms FROM memories_meta').all() as Array<{
      id: string;
      file_path: string;
      mtime_ms: number;
    }>;
    return new Map(rows.map((row) => [row.file_path, { id: row.id, mtimeMs: row.mtime_ms }]));
  }

  getFilePath(id: string): string | null {
    const row = this.db.prepare('SELECT file_path FROM memories_meta WHERE id = ?').get(id) as
      | { file_path: string }
      | undefined;
    return row ? row.file_path : null;
  }

  listShallowItems(): ShallowItem[] {
    return this.db
      .prepare(`
        SELECT id, summary, type, project, status, evidence_level, confirmations, effective_from, created_at
        FROM memories_meta
        WHERE status = 'active' AND zone = 'work'
      `)
      .all() as unknown as ShallowItem[];
  }

  /** 全部条目，可信的在前，同样可信的早写的在前 */
  listAll(now: Date): SearchMemoryHit[] {
    const rows = this.db
      .prepare(`
        SELECT *, trust AS score FROM (
          SELECT m.*, trust_score(m.evidence_level, m.confirmations, m.effective_from, m.status, ?) AS trust
          FROM memories_meta AS m
        )
        ORDER BY trust DESC, created_at ASC, id ASC
      `)
      .all(now.getTime()) as unknown as MetaRow[];
    return rows.map(toSearchMemoryHit);
  }

  count(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS total FROM memories_meta').get() as {
      total: number;
    };
    return row.total;
  }

  search(input: SearchMemoriesInput, now: Date = new Date()): SearchMemoryHit[] {
    const limit = Math.min(Math.max(1, Math.floor(input.limit ?? 10)), 25);

    const filterClauses: string[] = [];
    const filterParams: SQLInputValue[] = [];
    if (!input.include_superseded) {
      filterClauses.push("m.status IN ('active', 'disputed')");
    }
    if (input.project) {
      filterClauses.push('m.project = ?');
      filterParams.push(input.project);
    }
    if (input.zone) {
      filterClauses.push('m.zone = ?');
      filterParams.push(input.zone);
    }
    if (input.type) {
      filterClauses.push('m.type = ?');
      filterParams.push(input.type);
    }

    const trustSql = 'trust_score(m.evidence_level, m.confirmations, m.effective_from, m.status, ?)';
    const { strictAnd, relaxedOr } = buildFtsMatchQueries(input.query);

    if (strictAnd === null) {
      const whereSql = filterClauses.length > 0 ? `WHERE ${filterClauses.join(' AND ')}` : '';
      const rows = this.db
        .prepare(`
          SELECT *, trust AS score
          FROM (SELECT m.*, ${trustSql} AS trust FROM memories_meta AS m ${whereSql})
          ORDER BY trust DESC, created_at DESC
          LIMIT ?
        `)
        .all(now.getTime(), ...filterParams, limit) as unknown as MetaRow[];
      return rows.map(toSearchMemoryHit);
    }

    const ftsStmt = this.db.prepare(`
      SELECT *, trust + relevance * 15.0 AS score
      FROM (
        SELECT m.*, ${trustSql} AS trust, -bm25(memories_fts, 0.0, 5.0, 1.5, 3.0) AS relevance
        FROM memories_fts AS f
        INNER JOIN memories_meta AS m ON m.id = f.id
        WHERE ${['memories_fts MATCH ?', ...filterClauses].join(' AND ')}
      )
      ORDER BY score DESC, created_at DESC
      LIMIT ?
    `);

    const match = (expr: string) =>
      (ftsStmt.all(now.getTime(), expr, ...filterParams, limit) as unknown as MetaRow[]).map(toSearchMemoryHit);
    const hits = match(strictAnd);
    if (hits.length > 0 || relaxedOr === null) return hits;
    return match(relaxedOr).map((hit) => ({ ...hit, partial: true }));
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.db.close();
  }
}
