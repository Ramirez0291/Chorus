import { existsSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

export type Row = Record<string, unknown>;

// 面板只用只读连接：物理上写不了库，不会误触发过期标记、更不会取走主 Agent 的通知。
// 库文件还不存在（从没建过任务）时什么都不建，查询一律返回空。
export class ReadOnlyDb {
  private db: DatabaseSync | null = null;

  constructor(readonly dbPath: string) {}

  /** 库还不存在时是 null */
  open(): DatabaseSync | null {
    if (this.db) return this.db;
    if (!existsSync(this.dbPath)) return null;
    const db = new DatabaseSync(this.dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 5000;');
    this.db = db;
    return db;
  }

  all(sql: string, ...params: SQLInputValue[]): Row[] {
    const db = this.open();
    return db ? (db.prepare(sql).all(...params) as Row[]) : [];
  }

  get(sql: string, ...params: SQLInputValue[]): Row | undefined {
    const db = this.open();
    return db ? (db.prepare(sql).get(...params) as Row | undefined) : undefined;
  }

  // 别的连接提交过改动，这个数就会变；面板靠它判断要不要重新拉数据
  dataVersion(): number {
    const r = this.get('PRAGMA data_version');
    return r ? Number(r.data_version) : 0;
  }

  close(): void {
    this.db?.close();
    this.db = null;
  }
}
