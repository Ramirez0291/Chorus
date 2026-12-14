import { mkdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const CACHE_VERSION = 5;
const CREATE_CACHE = `
  CREATE TABLE IF NOT EXISTS native_sessions (
    file_path TEXT PRIMARY KEY,
    mtime_ms REAL NOT NULL,
    size INTEGER NOT NULL,
    ino TEXT NOT NULL,
    summary TEXT NOT NULL
  )
`;

function fingerprint(file: string) {
  try {
    const stat = statSync(file, { bigint: true });
    return [Number(stat.mtimeNs) / 1e6, Number(stat.size), String(stat.ino)] as const;
  } catch {
    return null;
  }
}

function isCorrupt(error: unknown): boolean {
  const code = (error as { errcode?: number } | null)?.errcode;
  return typeof code === 'number' && [11, 26].includes(code & 255);
}

export class FlowCacheDb {
  readonly dbPath: string;
  private db: DatabaseSync | null = null;
  private closed = false;

  constructor(home: string) {
    this.dbPath = home === ':memory:' ? home : path.join(home, 'cache', 'flow-index.db');
  }

  private open(): DatabaseSync | null {
    if (this.closed) return null;
    if (this.db) return this.db;
    const db = new DatabaseSync(this.dbPath);
    try {
      db.exec('PRAGMA busy_timeout = 1000');
      if (this.dbPath !== ':memory:') db.exec('PRAGMA journal_mode = WAL');
      const version = db.prepare('PRAGMA user_version').get()?.user_version;
      const columns = db.prepare('PRAGMA table_info(native_sessions)').all().map(row => row.name);
      if (version !== CACHE_VERSION || columns.join(',') !== 'file_path,mtime_ms,size,ino,summary') {
        db.exec(`BEGIN IMMEDIATE;
          DROP TABLE IF EXISTS native_sessions;
          ${CREATE_CACHE};
          PRAGMA user_version = ${CACHE_VERSION};
          COMMIT;
        `);
      }
      this.db = db;
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  private use<T>(operation: (db: DatabaseSync) => T): T | undefined {
    try {
      if (this.dbPath !== ':memory:' && !this.db && !this.closed) mkdirSync(path.dirname(this.dbPath), { recursive: true });
      const db = this.open();
      return db ? operation(db) : undefined;
    } catch (error) {
      if (isCorrupt(error) && this.dbPath !== ':memory:') {
        try {
          this.db?.close();
          this.db = null;
          for (const suffix of ['', '-wal', '-shm']) rmSync(this.dbPath + suffix, { force: true });
          const db = this.open();
          return db ? operation(db) : undefined;
        } catch {
          // Extraction still works if the derived cache is unavailable.
        }
      }
      return undefined;
    }
  }

  // Keep looking for new Git work when the last native session leaves the window.
  recentRepos(roots: string[], now: number): string[] {
    return this.use(db => {
      db.exec('CREATE TABLE IF NOT EXISTS recent_repos (root TEXT PRIMARY KEY, seen INTEGER NOT NULL)');
      db.prepare('DELETE FROM recent_repos WHERE seen < ?').run(now - 30 * 86_400_000);
      const remember = db.prepare('INSERT OR REPLACE INTO recent_repos VALUES (?, ?)');
      for (const root of roots) remember.run(root, now);
      return db.prepare('SELECT root FROM recent_repos ORDER BY seen DESC, root LIMIT 32').all().map(row => String(row.root));
    }) ?? [];
  }

  async load<T>(file: string, extract: () => Promise<T>): Promise<T> {
    const filePath = path.resolve(file);
    const before = fingerprint(filePath);
    if (!before) return extract();
    const row = this.use(db => db.prepare(
      'SELECT summary FROM native_sessions WHERE file_path = ? AND mtime_ms = ? AND size = ? AND ino = ?',
    ).get(filePath, ...before));
    if (typeof row?.summary === 'string') {
      try { return JSON.parse(row.summary) as T; } catch { /* Reparse the source. */ }
    }
    const summary = await extract();
    const after = fingerprint(filePath);
    if (after && before.every((value, index) => value === after[index])) {
      this.use(db => db.prepare('INSERT OR REPLACE INTO native_sessions VALUES (?, ?, ?, ?, ?)').run(filePath, ...after, JSON.stringify(summary)));
    }
    return summary;
  }

  close(): void {
    this.closed = true;
    this.db?.close();
    this.db = null;
  }
}
