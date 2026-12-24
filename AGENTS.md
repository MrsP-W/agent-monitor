# Agent 监控台

- 在 macOS 项目根目录使用 pnpm。首次准备环境运行 `pnpm install --frozen-lockfile --ignore-scripts` 和 `pnpm exec install-electron`。需要走代理时，Electron 下载器默认不读代理变量，要加 `ELECTRON_GET_USE_PROXY=1`，否则会一直挂着；也可以直接把 `electron-v<版本>-darwin-arm64.zip` 下到 `~/Library/Caches/electron/`，构建时会校验并使用它。
- 发布前先改根目录的 `version`，同步 `package.json` 的版本。构建、安装和冒烟检查从 `version` 读取版本。
- `pnpm typecheck` 检查 TypeScript 和随应用分发的 JavaScript。`pnpm test` 运行测试。`pnpm check` 在 macOS 还检查发布与恢复流程，传入一个 .app 路径时做静态冒烟检查，传入待检包和参考包两个路径时还会运行 `scripts/compare-products.mjs`。
- `pnpm build` 在暂存目录打包、检查 IPC 和模型设置、签名并验证成品，成功后移入 `out/<版本>/`。同名成品已存在时，先将它移到别处。
- `pnpm install-app` 安装并打开成品，旧应用保存在 `/Applications/.agent-monitor-backups/<安装时间>/`，安装成功后只保留最近 3 份。安装中断后再次执行可恢复。`pnpm install-app --rollback` 装回最近一份备份。
