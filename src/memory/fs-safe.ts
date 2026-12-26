import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { assertSafeWritePath } from './paths.js';

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  Atomics.wait(SLEEP_ARRAY, 0, 0, ms);
}

function errorCode(err: unknown): string {
  return err && typeof err === 'object' && 'code' in err ? String(err.code) : '';
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return errorCode(err) === 'EPERM';
  }
}

function readLockToken(lockPath: string): string | null {
  try {
    return fs.readFileSync(lockPath, 'utf8');
  } catch {
    return null;
  }
}

/**
 * 原子写文件：同目录独占创建随机临时文件再 rename 替换，避免半截文件与符号链接覆盖。
 * Windows 上杀毒软件或索引服务短暂占用时重试。
 * mode 用来保住原文件的权限：换上去的是新文件，不写就是系统默认权限。
 */
export function writeFileAtomic(filePath: string, content: string, mode?: number): void {
  const resolved = path.resolve(filePath);
  assertSafeWritePath(resolved);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });

  const tmpPath = `${resolved}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', flag: 'wx', mode });
    for (let attempt = 1; ; attempt++) {
      try {
        fs.renameSync(tmpPath, resolved);
        return;
      } catch (err) {
        const retryable = ['EPERM', 'EBUSY', 'EACCES'].includes(errorCode(err));
        if (!retryable || attempt >= 8) {
          throw err;
        }
        sleepSync(Math.min(attempt * 15, 100));
      }
    }
  } catch (err) {
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
}

export interface FileLockOptions {
  /** 等待锁的最长时间 */
  timeoutMs?: number;
  /** 锁文件内容残缺时，超过这个时间判残留并清理 */
  staleMs?: number;
}

/**
 * 基于 O_EXCL（'wx'）+ PID 存活检测的跨进程排他文件锁。
 * 只有持有者进程确实已退出，或锁内容残缺超时，才接管残留锁。
 */
export function withFileLock<T>(lockPath: string, fn: () => T, options?: FileLockOptions): T {
  const resolved = path.resolve(lockPath);
  assertSafeWritePath(resolved);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });

  const timeoutMs = options?.timeoutMs ?? 15_000;
  const staleMs = options?.staleMs ?? 10_000;
  const deadline = Date.now() + timeoutMs;
  const token = `${process.pid}:${randomBytes(6).toString('hex')}`;

  for (;;) {
    try {
      const fd = fs.openSync(resolved, 'wx');
      try {
        fs.writeFileSync(fd, token, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      break;
    } catch (err) {
      if (errorCode(err) !== 'EEXIST') {
        throw err;
      }
    }

    const owner = readLockToken(resolved);
    if (owner === null) {
      continue;
    }

    const pid = Number(owner.split(':')[0]);
    let stale = false;
    if (Number.isInteger(pid) && pid > 0) {
      stale = !isProcessAlive(pid);
    } else {
      try {
        stale = Date.now() - fs.statSync(resolved).mtimeMs > staleMs;
      } catch {
        continue;
      }
    }

    if (stale && readLockToken(resolved) === owner) {
      fs.rmSync(resolved, { force: true });
      continue;
    }

    if (Date.now() >= deadline) {
      throw new Error(`等待记忆库文件锁超时 (${timeoutMs}ms): ${resolved}`);
    }
    sleepSync(20);
  }

  try {
    return fn();
  } finally {
    if (readLockToken(resolved) === token) {
      fs.rmSync(resolved, { force: true });
    }
  }
}
