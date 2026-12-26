// 第一次用 Chorus、库还没建好时，几个窗口同一瞬间打开：谁都不该报错，建出来的是同一份完整的库
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { openDatabase, SCHEMA_VERSION } from '../../src/core/db.js';

const DB_MODULE = new URL('../../src/core/db.ts', import.meta.url).href;

// 起好以后先报到，收到发令时间再动手：几个进程启动有快有慢，打开的那一刻要对齐
const OPENER = `
const { openDatabase } = await import(${JSON.stringify(DB_MODULE)});
const { join } = await import('node:path');
process.stdin.once('data', (at) => {
  const errors = [];
  for (let i = 0; i < Number(process.env.OPEN_ROUNDS); i++) {
    const start = Number(at) + i * 80;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, start - Date.now() - 15));
    while (Date.now() < start);
    try {
      openDatabase(join(process.env.OPEN_IN, i + '.db')).close();
    } catch (err) {
      errors.push(err.message);
    }
  }
  process.stdout.write(JSON.stringify(errors));
  process.stdin.destroy();
});
process.stdout.write('ready');
`;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'chorus-first-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));

function opener(rounds: number) {
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', OPENER], {
    env: { ...process.env, OPEN_IN: dir, OPEN_ROUNDS: String(rounds) },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  let out = '';
  const ready = new Promise<void>((resolve, reject) => {
    child.stdout.on('data', (chunk) => {
      out += chunk;
      if (out.startsWith('ready')) resolve();
    });
    child.once('error', reject);
    child.once('exit', () => reject(new Error('还没报到就退出了')));
  });
  const errors = new Promise<string[]>((resolve) => child.once('close', () => resolve(JSON.parse(out.slice('ready'.length) || '["没有结果"]'))));
  return { ready, errors, go: (at: number) => child.stdin.write(String(at)) };
}

it('几个进程同时第一次打开', async () => {
  const rounds = 20;
  const openers = [opener(rounds), opener(rounds), opener(rounds)];
  await Promise.all(openers.map((o) => o.ready));
  const at = Date.now() + 100;
  for (const o of openers) o.go(at);
  expect((await Promise.all(openers.map((o) => o.errors))).flat()).toEqual([]);

  for (let i = 0; i < rounds; i++) {
    const db = openDatabase(path.join(dir, `${i}.db`));
    expect(db.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
    expect(db.prepare('SELECT key, value FROM meta').all()).toEqual([{ key: 'schema_version', value: String(SCHEMA_VERSION) }]);
    db.close();
  }
});

it('查版本号时还没有，要写的时候别人已经写好了', async () => {
  const late = opener(1);
  await late.ready;
  const db = openDatabase(path.join(dir, '0.db'));
  db.exec(`DELETE FROM meta; BEGIN IMMEDIATE; INSERT INTO meta (key, value) VALUES ('schema_version', '${SCHEMA_VERSION}');`);
  late.go(Date.now());
  // 没提交的这一行它看不见，于是也要写，正排着队等写锁
  await new Promise((resolve) => setTimeout(resolve, 400));
  db.exec('COMMIT;');
  db.close();
  expect(await late.errors).toEqual([]);
});
