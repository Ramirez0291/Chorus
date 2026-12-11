import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    // 测试使用自己的临时记忆目录，不继承启动终端配置的真实记忆库。
    env: { CHORUS_MEMORY_HOME: '' },
    // Windows 上 git worktree 和子进程在并行跑时很慢，默认 5 秒不够
    testTimeout: 30_000,
  },
});
