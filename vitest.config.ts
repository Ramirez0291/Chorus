import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    // Windows 上 git worktree 和子进程在并行跑时很慢，默认 5 秒不够
    testTimeout: 30_000,
  },
});
