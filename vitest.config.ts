import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    // 测试使用自己的临时记忆目录，不继承启动终端配置的真实记忆库。
    // CHORUS_WORKER 同理：由 Chorus 派出去的 worker 来跑这套测试时，不能被当成 worker 里的 MCP。
    env: { CHORUS_MEMORY_HOME: '', CHORUS_WORKER: '' },
    // Windows 上 git worktree 和子进程在并行跑时很慢，默认 5 秒不够
    testTimeout: 30_000,
  },
});
