# Security policy / 安全问题

Please do not report security problems in public issues.

Report them privately through GitHub: open the [Security tab](https://github.com/MrsP-W/agent-monitor/security) of this repository and click **Report a vulnerability**. Include the app version (under 设置 → 关于, Settings → About), your macOS version, the steps to reproduce, and what an attacker could do. We aim to acknowledge reports within 7 days. After a fix is released, we publish a security advisory with sensitive details removed, and credit you unless you prefer to stay anonymous.

Only the latest release is supported. Problems in Codex, Claude Code, Antigravity or CodexBar themselves should go to those projects.

Agent Monitor itself makes only these two kinds of network requests:

- agent-autoloop on your own Mac, if you configured it.
- OpenAI, when you enable "帮我解读" and click its button.

Assistants, command-line tools and the local Gemini helper (Gemini 提问助手) make their own requests and are not covered by this list. The helper is sent only the research question you confirm for a proposal.

---

请不要在公开的 Issue 里报告安全问题。

请通过 GitHub 私下报告：打开本仓库的 [Security 页面](https://github.com/MrsP-W/agent-monitor/security)，点 **Report a vulnerability**。写明应用版本（在「设置 → 关于」里）、macOS 版本、复现步骤，以及攻击者能借此做什么。我们争取在 7 天内确认收到。修复发布后，会公开去掉敏感信息的安全公告，并注明报告者，除非你希望匿名。

只维护最新版本。Codex、Claude Code、Antigravity 或 CodexBar 本身的问题，请报给对应的项目。

监控台自己只会访问这两处：

- 本机上的 agent-autoloop，配置过才有。
- OpenAI，只有开启「帮我解读」并点了按钮才有。

助手、命令行工具和本机的「Gemini 提问助手」会自己联网，不在这份清单里。立项时，只会把你确认过的调研问题交给「Gemini 提问助手」。
