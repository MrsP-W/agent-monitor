import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // 给需要启动子进程的用例留出调度空间，保留渲染等用例的实际耗时上限。
    maxWorkers: 3,
    testTimeout: 30_000,
    hookTimeout: 30_000,
    execArgv: process.allowedNodeEnvironmentFlags.has('--webstorage') ? ['--no-webstorage'] : [],
    include: ['tests/**/*.spec.{ts,tsx}'],
    globalSetup: ['./scripts/build-codex-session-tree.mjs'],
    setupFiles: ['./tests/dom-environment.ts'],
  },
})
