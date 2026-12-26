import os from 'node:os';
import path from 'node:path';
import { defaultHome } from '../core/db.js';
import type { MemoryZone } from './schema.js';

export class RealUserDirAccessError extends Error {
  readonly targetPath: string;

  constructor(message: string, targetPath: string) {
    super(message);
    this.name = 'RealUserDirAccessError';
    this.targetPath = targetPath;
  }
}

export interface MemoryPaths {
  homeDir: string;
  configPath: string;
  shallowPath: string;
  tidyPath: string;
  memoriesDir: string;
  privateDir: string;
  workDir: string;
  personasDir: string;
  rulesDir: string;
  backupsDir: string;
  logsDir: string;
  missedLogPath: string;
  readsLogPath: string;
  corruptLogPath: string;
  reportsDailyDir: string;
  reportsMonthlyDir: string;
  indexDir: string;
  indexDbPath: string;
  lockPath: string;
  syncLockPath: string;
}

export function isTestRuntime(): boolean {
  return Boolean(process.env.VITEST || process.env.NODE_ENV === 'test');
}

function normalizeForCompare(inputPath: string): string {
  const resolved = path.resolve(inputPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function isSameOrInside(candidatePath: string, protectedRoot: string): boolean {
  const candidate = normalizeForCompare(candidatePath);
  const root = normalizeForCompare(protectedRoot);
  if (candidate === root) {
    return true;
  }
  const withSep = root.endsWith(path.sep) ? root : root + path.sep;
  return candidate.startsWith(withSep);
}

function getProtectedRealUserDirs(): string[] {
  const home = os.homedir();
  return [
    path.join(home, '.chorus'),
    path.join(home, '.mem0sys'),
    path.join(home, '.claude'),
    path.join(home, '.codex'),
    path.join(home, '.gemini'),
  ];
}

/**
 * 判断指定 memoryDir 是否为默认 ~/.chorus/memory 之外的自定义目录。
 * 非默认数据目录（如演示数据、开发脚本）默认跳过真实全局指令文件，防止误写。
 */
export function isCustomNonDefaultMemoryHome(memoryDir: string): boolean {
  const defaultMem = path.join(os.homedir(), '.chorus', 'memory');
  return normalizeForCompare(memoryDir) !== normalizeForCompare(defaultMem);
}

/**
 * 写入路径守卫：测试环境下严禁向真实用户目录写入。
 */
export function assertSafeWritePath(targetPath: string): void {
  if (isTestRuntime()) {
    for (const protectedDir of getProtectedRealUserDirs()) {
      if (isSameOrInside(targetPath, protectedDir)) {
        throw new RealUserDirAccessError(
          `测试环境禁止写入真实用户目录: ${targetPath}`,
          targetPath,
        );
      }
    }
  }
}

/**
 * 读取路径守卫：测试环境下严禁读取真实用户目录。
 */
export function assertSafeReadPathInTest(targetPath: string): void {
  if (!isTestRuntime()) {
    return;
  }
  for (const protectedDir of getProtectedRealUserDirs()) {
    if (isSameOrInside(targetPath, protectedDir)) {
      throw new RealUserDirAccessError(
        `测试环境禁止读取真实用户目录: ${targetPath}`,
        targetPath,
      );
    }
  }
}

/**
 * 解析 Chorus 本地记忆目录：
 * 1. 显式 memoryDir 优先；
 * 2. CHORUS_MEMORY_HOME 单独覆盖记忆目录；
 * 3. 否则使用 <chorusHome>/memory；
 * 4. 否则看 CHORUS_HOME/memory 或默认 ~/.chorus/memory。
 * 测试环境下绝不允许落到真实 ~/.chorus 或 ~/.mem0sys。
 */
export function resolveMemoryHome(opts?: { memoryDir?: string; chorusHome?: string }): string {
  const explicitMem = opts?.memoryDir?.trim();
  if (explicitMem) {
    const resolved = path.resolve(explicitMem);
    assertSafeReadPathInTest(resolved);
    return resolved;
  }

  const envMem = process.env.CHORUS_MEMORY_HOME?.trim();
  if (envMem) {
    const resolved = path.resolve(envMem);
    assertSafeReadPathInTest(resolved);
    return resolved;
  }

  const chorusHome = opts?.chorusHome?.trim() || process.env.CHORUS_HOME?.trim();
  if (chorusHome) {
    const resolved = path.join(path.resolve(chorusHome), 'memory');
    assertSafeReadPathInTest(resolved);
    return resolved;
  }

  const fallback = path.join(defaultHome(), 'memory');
  if (isTestRuntime()) {
    throw new RealUserDirAccessError(
      '测试环境必须显式传入 memoryDir / chorusHome 或 CHORUS_HOME 临时目录，禁止回退到真实 ~/.chorus/memory',
      fallback,
    );
  }
  return fallback;
}

export function getMemoryPaths(memoryDir: string): MemoryPaths {
  const root = path.resolve(memoryDir);
  const memoriesDir = path.join(root, 'memories');
  const logsDir = path.join(root, 'logs');
  const reportsDir = path.join(root, 'reports');
  const indexDir = path.join(root, '.index');

  return {
    homeDir: root,
    configPath: path.join(root, 'memory-config.json'),
    shallowPath: path.join(root, 'shallow.md'),
    tidyPath: path.join(root, 'tidy.json'),
    memoriesDir,
    privateDir: path.join(memoriesDir, 'private'),
    workDir: path.join(memoriesDir, 'work'),
    personasDir: path.join(root, 'personas'),
    rulesDir: path.join(root, 'rules'),
    backupsDir: path.join(root, 'backups'),
    logsDir,
    missedLogPath: path.join(logsDir, 'missed.jsonl'),
    readsLogPath: path.join(logsDir, 'reads.jsonl'),
    corruptLogPath: path.join(logsDir, 'corrupt-files.jsonl'),
    reportsDailyDir: path.join(reportsDir, 'daily'),
    reportsMonthlyDir: path.join(reportsDir, 'monthly'),
    indexDir,
    indexDbPath: path.join(indexDir, 'search.db'),
    lockPath: path.join(root, '.memory.lock'),
    syncLockPath: path.join(root, '.sync.lock'),
  };
}

export function getMemoryFilePath(
  memoryDir: string,
  zone: MemoryZone,
  yearMonth: string,
  id: string,
): string {
  return path.join(memoryDir, 'memories', zone, yearMonth, `${id}.md`);
}
