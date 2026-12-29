# Agent 监控台

[English](README.md)

Agent 监控台（英文名 Agent Monitor）是 macOS 菜单栏应用，把 Codex、Claude Code 和 Antigravity 放在一个窗口里：各家在干什么、还剩多少额度、哪些会话在等你，一眼就能看到。有新项目的想法，也可以先在这里评估立项，再交给 Claude 去做。当前版本为 8.3.0。

![总览：左边额度，中间对话，右边动态](docs/images/overview.png)

## 能做什么

- 把所有会话最近半小时说的话按时间倒序排成一条线，工具步骤可展开查看。点顶部的会话数，可以切换到其他任意会话。
- 显示每家 5 小时和本周的剩余额度；剩余低于 10%，或预计在重置前用完时，发系统通知。
- 把等你处理的事集中起来。选择题、计划确认、回合末提问、中途停下的会话和等你动手的立项统一计入菜单栏的「等你处理」，等得最久的排最前；点原生卡会尝试跳回原会话：系统「终端」能切到对应标签页，其他终端软件和 Antigravity 只能把应用带到最前面。出错的会话单列到菜单栏的「关注」，点了在监控台里查看。
- 任务中途停下时通知你，默认开着；做完时也可以通知，还可以开机自动打开，只待在菜单栏，这两项默认关着，在设置里打开。
- 离开一阵再回来，先列出这段时间里哪些会话在等你、出错了、做完了，点一条就看那个会话。
- 总览里的「进度」列出每个对话做到第几步、哪些等你定、今天做完了什么，不用逐个打开去问。
- 「项目用量」画出近 7 天每天用了多少，并按项目和会话列出今天和近 7 天的用量，看得出花在哪里。
- 立项：在「调度」里写下想法，回答最多三个问题，三家助手分别评估，合成一份立项书，写清要不要做、多久做完、每月花多少、分几个阶段。意见不同的地方由你选，也可以提出修改。
- 评估前可以请 Gemini 上网查资料，要查的问题先给你确认，也可以不查。这一步要另装「Gemini 提问助手」。
- 你批准后，监控台建好项目文件夹，写好产品说明、员工配置和项目进度等文档。点「交给 Claude」会打开填好开场白的新会话，由你点发送后开始。
- 今日分工：在「调度」里看三家今天还能用多少、哪类活交给谁、用完后换谁；点「同意」生效，用量可以调。需要本机装有分工脚本 `~/bin/agent-quota`，没装时不显示。
- 立项记录每天备份一份，能恢复到最近 14 天里的某一天。
- 在 Claude 里直接派活，和新立项目里跟随默认的岗位，用哪个模型都在「设置」的「默认分工」里调整。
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

- 说话输入只在本机转成文字，录音不会上传。
- 立项时提交的想法和附件，会交给参加评估的 Claude Code、Codex 和 Antigravity，也会在监控台的设置目录里保存；取消立项，或删除已搁置的立项时一起删掉。已批准的立项记录会一直保留，退回并搁置后也可以删除，项目文件夹不动。
- 群聊已经停用。以前的聊天记录和附件仍留在监控台的设置目录里，每天照常备份，现在的界面里看不到。
- 本机装了「Gemini 提问助手」时，评估前可以先上网查一次资料。只会把你确认过的那段问题发给 Gemini，想法、附件和回答都不会发出去；也可以跳过不查。没装时不会出现这一步。
- 监控台会通过 `agy` 查询 Antigravity 额度，调用助手命令检查登录和会话状态，额度长期没更新时还可能重新打开 CodexBar。这些工具可能自行联网。快捷回复通过 Codex 或 Claude Code 执行。配置过 agent-autoloop 时，只轮询本机上的服务。
- 「帮我解读」只有在你开启、允许这个项目并点按钮后才发给 OpenAI。解读问题时，发送过滤后的题干、选项名称和说明以及多选标记，其中本身写着的命令、路径在隐藏敏感信息后仍可能一起发出。解读「在干什么」时，按最后一步所在的已核实文件夹筛选最近 12 步，发送各类操作次数与失败次数、操作顺序、距最后一次动静多少分钟、最后一步是否失败、是否连续失败、有没有同类重试，不附带文件内容、命令、路径或会话标题。检测到密钥、个人资料、内网地址或你设置的敏感词时不发送。
- 可以用自己的 OpenAI 密钥，也可以沿用 DeepSeek Harness 桌面应用已存的密钥。自己填的密钥不加密，保存在 `~/Library/Application Support/Agent 监控台 v5/openai-key`，只有你的电脑账户能读（权限 `0600`）。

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

成品在 `out/8.3.0/Agent 监控台.app`。`pnpm install-app` 安装并打开应用，在 `/Applications/.agent-monitor-backups/` 保留最近 3 份旧版；无法确认新版启动成功时，会恢复安装前的状态。`pnpm install-app --rollback` 装回最近一份旧版。走代理时运行 `ELECTRON_GET_USE_PROXY=1 pnpm exec install-electron`，否则可能一直挂着。

比对同一版本的两个成品可运行 `pnpm check "out/8.3.0/Agent 监控台.app" "<另一个 8.3.0 成品>"`。第一个路径为待检包，第二个为参考包，两者版本必须相同。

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
