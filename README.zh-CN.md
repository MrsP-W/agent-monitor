# Agent 监控台

[English](README.md)

Agent 监控台（英文名 Agent Monitor）是 macOS 菜单栏应用，把 Codex、Claude Code 和 Antigravity 放在一个窗口里：各家在干什么、还剩多少额度、哪些会话在等你，一眼就能看到。当前版本为 5.45.0。

![总览：左边额度，中间对话，右边动态](docs/images/overview.png)

## 能做什么

- 把所有会话最近半小时说的话按时间倒序排成一条线，工具步骤可展开查看。点顶部的会话数，可以切换到其他任意会话。
- 显示每家 5 小时和本周的剩余额度；剩余低于 10%，或预计在重置前用完时，发系统通知。
- 把等你处理的事集中起来。选择题和计划确认计入菜单栏的「等你决定」，点一下会尝试跳回原会话：系统「终端」能切到对应标签页，其他终端软件和 Antigravity 只能把应用带到最前面。回复末尾的提问和失败记录另外计数，点了在监控台里查看。
- 任务做完时可以通知你；也可以开机自动打开，只待在菜单栏。两项默认都关着，在设置里打开。
- 离开一阵再回来，先列出这段时间里哪些会话在等你、出错了、做完了，点一条就看那个会话。
- 「项目用量」按项目和会话列出今天和近 7 天用了多少，看得出用量花在哪里。
- 「调度」只显示「项目成立委员会」立的项目和从中另开的事。老项目可以继续在 Claude 里做，文件和聊天记录都保留，监控台不再替它自动开工。
- 在群里点「岗位分工」换助手和模型，下一件活起生效。平时在 Claude 里直接派活，用「设置」里的「默认分工」。
- 快捷回复：Codex 或 Claude Code 在回复末尾提问时，点「继续」或选项会立即发出，消耗对应助手的额度，助手可以修改这个项目里的文件。
- 可选的「帮我解读」：你点按钮时，请 OpenAI 解释待决定的问题或最近的工作节奏。默认关闭。

![夜间主题下的会话清单](docs/images/sessions.png)

点会话数可以打开任意会话。截图里都是虚构数据。

用 [Codex](https://github.com/openai/codex)、[Claude Code](https://claude.com/claude-code) 或 [Antigravity](https://antigravity.google) 中任一家开始一次会话后，就能在这里看到记录。Claude Code 的额度来自 [CodexBar](https://github.com/steipete/CodexBar)，Codex 还可以读取本地日志里的额度，Antigravity 优先通过它自带的 `agy` 命令查询。没装 CodexBar 时照样能用，额度栏会说明缺什么。

## 支持范围

- Apple 芯片（M1 及更新）的 Mac，不支持 Intel Mac。
- macOS 13 Ventura 或更新版本。已在 macOS 26 上实测，更早的系统还没有实测过。

## 安装

1. 在 [Releases](https://github.com/MrsP-W/agent-monitor/releases) 页面下载文件名带 `arm64` 的压缩包并解压。
2. 把 `Agent 监控台.app` 拖进「应用程序」文件夹，然后打开它。
3. 应用没有用苹果开发者证书签名，第一次打开会被系统拦下。请先确认下载来源可信，再按下面的步骤放行：
   1. 在提示框里点「完成」。
   2. 打开「系统设置 → 隐私与安全性」，往下翻到「安全性」。
   3. 找到关于「Agent 监控台」的提示，点「仍要打开」。
   4. 按提示确认打开，需要时输入密码或使用触控 ID。
4. 系统可能会询问是否允许发送通知、读取 CodexBar 的额度数据，以及在跳回会话时控制「终端」切换标签页。不用的功能可以拒绝。通知里可能显示项目名和问题正文。

## 隐私

会话记录在本机读取，监控台不会上传。

- 群聊语音只在本机转成文字，录音不会上传。
- 在群里「另开一件事」时，项目会在 `~/.agent-monitor/copies/` 里多一份副本，合回项目或点「不要了」以后删掉。
- 「自动开工」默认没有，自己加了才会按点跑。检查命令在项目副本里运行，不能联网，也写不到副本外面；自动开的事只改副本，不会自己合回项目或发布，要授权时停下等你。
- 群里发的图片和文件会拷一份存在监控台的设置目录里长期保留。图片随这句话交给 Claude Code 看，其他文件只告诉它本机路径。
- 项目群逐条核对时，会把标准和相关改动交给另一家没动过手的助手。设置里关掉的助手不会收到这些资料。
- 在「项目成立委员会」提交的想法和附件，会交给 Claude Code、Codex 和 Antigravity 分别评估，也会在监控台的设置目录里保存；取消立项时删除。已批准的立项记录会一直保留。
- 「看效果」只在你点「跑起来」后，才用项目自己的启动命令在这台电脑上运行它，和你在终端里运行一样；项目的网页自己可能联网。写意见时的截图和群附件一起保存。
- 监控台会通过 `agy` 查询 Antigravity 额度，调用助手命令检查登录和会话状态，额度长期没更新时还可能重新打开 CodexBar。这些工具可能自行联网。快捷回复通过 Codex 或 Claude Code 执行。配置过 agent-autoloop 时，只轮询本机上的服务。
- 「帮我解读」只有在你开启、允许这个项目并点按钮后才发给 OpenAI。解读问题时，发送过滤后的题干和选项文字，其中本身写着的命令、路径可能随去敏后的文字一起发出。解读「在干什么」时，发送最近动作的类型、次数、顺序、静默分钟数、失败和重试标记，不附带文件、命令、路径或会话标题。检测到密钥、个人资料、内网地址或你设置的敏感词时不发送。
- 可以用自己的 OpenAI 密钥，也可以用 Harness 里的密钥。自己填的密钥不加密，保存在 `~/Library/Application Support/Agent 监控台 v5/openai-key`，只有你的电脑账户能读（权限 `0600`）。

## 从源码构建

先装好：

- Xcode 命令行工具：`xcode-select --install`
- Node.js 24 或更新版本
- pnpm 11.28.5：已有 Corepack 时运行 `corepack enable`，否则运行 `npm install --global pnpm@11.28.5`

然后在项目根目录运行：

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm exec install-electron
pnpm check
pnpm build
pnpm install-app
```

成品在 `out/5.45.0/Agent 监控台.app`。`pnpm install-app` 安装并打开应用，在 `/Applications/.agent-monitor-backups/` 保留最近 3 份旧版；无法确认新版启动成功时，会恢复安装前的状态。走代理时运行 `ELECTRON_GET_USE_PROXY=1 pnpm exec install-electron`，否则可能一直挂着。

比对同一版本的两个成品可运行 `pnpm check "out/5.45.0/Agent 监控台.app" "<另一个 5.45.0 成品>"`。第一个路径为待检包，第二个为参考包，两者版本必须相同。

## 接入别的助手

想让监控台也能看别的编程助手？要改哪些地方、补哪些测试，见[接入新助手](docs/接入新助手.md)，欢迎提合并请求。

## 更多文档

- [使用说明](使用说明.md)：每个功能的详细行为、权限和恢复旧版的方法。
- [项目说明](docs/项目说明.md)：项目来历、内部接口和发布步骤。

## 反馈与安全问题

- 缺陷和功能建议：提一个 [Issue](https://github.com/MrsP-W/agent-monitor/issues/new/choose)。
- 安全漏洞：不要公开提 Issue，按 [SECURITY.md](SECURITY.md) 私下报告。

## 许可

MIT，见 [LICENSE](LICENSE)；打包进应用的第三方组件见 [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES)。部分代码来自 [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness)（MIT）。
