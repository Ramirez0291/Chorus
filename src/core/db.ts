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
  updated_at TEXT NOT NULL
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
  created_at TEXT NOT NULL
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

export function openDatabase(dbPath: string): DatabaseSync {
  if (dbPath !== ':memory:') mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  if (dbPath !== ':memory:') {
    // WAL：CLI、MCP 服务、后台 runner 可能同时开同一个库
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA busy_timeout = 5000;');
  }
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(DDL);
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get('schema_version') as { value: string } | undefined;
  if (!row) {
    db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('schema_version', String(SCHEMA_VERSION));
  } else if (Number(row.value) !== SCHEMA_VERSION) {
    db.close();
    throw new Error(`chorus.db schema_version=${row.value}，当前代码需要 ${SCHEMA_VERSION}。原型阶段不做迁移，请备份后删除 ${dbPath}。`);
  }
  return db;
}
