import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// 表结构变化时加一。v0 原型阶段不做迁移：版本不符直接报错，让人手动处理。
export const SCHEMA_VERSION = 1;

export function defaultHome(): string {
  return process.env.CHORUS_HOME && process.env.CHORUS_HOME.trim() !== ''
    ? path.resolve(process.env.CHORUS_HOME)
    : path.join(homedir(), '.chorus');
}

export function resolveDbPath(opts?: { home?: string; dbPath?: string }): string {
  if (opts?.dbPath) return opts.dbPath === ':memory:' ? ':memory:' : path.resolve(opts.dbPath);
  return path.join(opts?.home ? path.resolve(opts.home) : defaultHome(), 'chorus.db');
}

const DDL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  task_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  goal TEXT NOT NULL,
  repo_path TEXT,
  base_ref TEXT,
  gates_json TEXT NOT NULL DEFAULT '[]',
  coordinator TEXT NOT NULL DEFAULT 'unknown',
  status TEXT NOT NULL CHECK (status IN ('open','done','cancelled')),
  active_dispatch_id INTEGER,
  circuit_reset_after INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  window_id TEXT
);

CREATE TABLE IF NOT EXISTS dispatches (
  dispatch_id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL REFERENCES tasks(task_id),
  vendor TEXT NOT NULL,
  profile TEXT NOT NULL DEFAULT 'default',
  mode TEXT NOT NULL CHECK (mode IN ('read','write')),
  idem_key TEXT UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('pending','running','unknown','succeeded','failed','abandoned')),
  pid INTEGER,
  worktree_path TEXT,
  native_session_id TEXT,
  summary TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  ended_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_dispatches_task ON dispatches(task_id, dispatch_id);

CREATE TABLE IF NOT EXISTS board_entries (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  entry_id TEXT UNIQUE,
  task_id TEXT NOT NULL REFERENCES tasks(task_id),
  dispatch_id INTEGER,
  kind TEXT NOT NULL CHECK (kind IN ('contract','milestone','question','artifact_ref')),
  body TEXT NOT NULL,
  refs_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved','superseded')),
  author TEXT NOT NULL,
  created_at TEXT NOT NULL,
  recipient TEXT
);
CREATE INDEX IF NOT EXISTS idx_board_task ON board_entries(task_id, seq);

CREATE TABLE IF NOT EXISTS provider_sessions (
  task_id TEXT NOT NULL,
  vendor TEXT NOT NULL,
  profile TEXT NOT NULL DEFAULT 'default',
  workdir TEXT NOT NULL,
  native_session_id TEXT NOT NULL,
  last_synced_board_seq INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (task_id, vendor, profile)
);

CREATE TABLE IF NOT EXISTS approvals (
  approval_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(task_id),
  dispatch_id INTEGER,
  kind TEXT NOT NULL CHECK (kind IN ('human_permission','ambiguity')),
  action TEXT NOT NULL,
  scope TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','approved','denied','expired')),
  decided_by TEXT,
  decided_via TEXT,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  decided_at TEXT
);

CREATE TABLE IF NOT EXISTS notifications (
  notif_id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL,
  dispatch_id INTEGER,
  kind TEXT NOT NULL CHECK (kind IN ('completed','question','approval','failed')),
  message TEXT NOT NULL,
  created_at TEXT NOT NULL,
  delivered_at TEXT
);

-- 主窗口：一个 MCP 进程算一个窗口。通知归协调它的那个窗口，门铃也按窗口敲
CREATE TABLE IF NOT EXISTS windows (
  window_id TEXT PRIMARY KEY,
  agent TEXT NOT NULL,
  session_id TEXT,
  pid INTEGER NOT NULL,
  host_pid INTEGER,
  project TEXT,
  opened_at TEXT NOT NULL,
  closed_at TEXT,
  waiter TEXT
);

-- 门铃记录：同一件事对同一个窗口只敲一次
CREATE TABLE IF NOT EXISTS rings (
  window_id TEXT NOT NULL,
  key TEXT NOT NULL,
  ts TEXT NOT NULL,
  PRIMARY KEY (window_id, key)
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  task_id TEXT,
  dispatch_id INTEGER,
  event TEXT NOT NULL,
  detail_json TEXT NOT NULL DEFAULT 'null'
);
-- 面板按派遣、按事件查审计（运行记录、围栏拒绝），按状态找派遣；只加索引，不改表结构
CREATE INDEX IF NOT EXISTS idx_audit_dispatch ON audit_log(dispatch_id, event);
CREATE INDEX IF NOT EXISTS idx_audit_event ON audit_log(event, id);
CREATE INDEX IF NOT EXISTS idx_dispatches_status ON dispatches(status, task_id);
`;

// 同一版本里后补的可空列。旧进程的 SQL 都写明了列名，读写不受影响，所以不升 SCHEMA_VERSION，老库也不用删。
const ADDED_COLUMNS: ReadonlyArray<readonly [table: string, column: string]> = [
  ['tasks', 'window_id'],
  ['board_entries', 'recipient'],
];

export function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  return db.prepare('SELECT 1 FROM pragma_table_info(?) WHERE name = ?').get(table, column) !== undefined;
}

function addMissingColumns(db: DatabaseSync): void {
  for (const [table, column] of ADDED_COLUMNS) {
    if (hasColumn(db, table, column)) continue;
    try {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
    } catch (err) {
      // 两个进程同时升级老库：另一个刚加上
      if (!hasColumn(db, table, column)) throw err;
    }
  }
}

// 库被别的进程占着时最多等多久
const BUSY_MS = 5000;
const SQLITE_BUSY = 5;

/** WAL：CLI、MCP 服务、后台 runner 可能同时开同一个库 */
function shareAcrossProcesses(db: DatabaseSync): void {
  db.exec(`PRAGMA busy_timeout = ${BUSY_MS};`);
  // 新库头一次切到 WAL 要独占整个文件。几个进程撞上时 SQLite 不会等，立刻报 database is locked，所以这一步自己重试
  const deadline = Date.now() + BUSY_MS;
  for (;;) {
    try {
      db.exec('PRAGMA journal_mode = WAL;');
      return;
    } catch (err) {
      const busy = (((err as { errcode?: number }).errcode ?? 0) & 0xff) === SQLITE_BUSY;
      if (!busy || Date.now() >= deadline) throw err;
      // 错开一点，免得几个进程又一起撞上
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5 + Math.random() * 20);
    }
  }
}

export function openDatabase(dbPath: string): DatabaseSync {
  if (dbPath !== ':memory:') mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  if (dbPath !== ':memory:') shareAcrossProcesses(db);
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(DDL);
  const version = () => (db.prepare('SELECT value FROM meta WHERE key = ?').get('schema_version') as { value: string } | undefined)?.value;
  // OR IGNORE：两个进程同时建库，另一个可能刚写进去
  if (version() === undefined) db.prepare('INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)').run('schema_version', String(SCHEMA_VERSION));
  const found = version();
  if (Number(found) !== SCHEMA_VERSION) {
    db.close();
    throw new Error(`chorus.db schema_version=${found}，当前代码需要 ${SCHEMA_VERSION}。原型阶段不做迁移，请备份后删除 ${dbPath}。`);
  }
  addMissingColumns(db);
  return db;
}
