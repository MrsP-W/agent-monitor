# Security policy / 安全问题

Please do not report security problems in public issues.

Report them privately through GitHub: open the [Security tab](https://github.com/MrsP-W/agent-monitor/security) of this repository and click **Report a vulnerability**. Include the app version (under 设置 → 关于, Settings → About), your macOS version, the steps to reproduce, and what an attacker could do. We aim to acknowledge reports within 7 days. After a fix is released, we publish a security advisory with sensitive details removed, and credit you unless you prefer to stay anonymous.

Only the latest release is supported. Problems in Codex, Claude Code, Antigravity or CodexBar themselves should go to those projects.

Agent Monitor itself makes only these network requests:

- agent-autoloop on your own Mac, if you configured it.
- OpenAI, when you enable "帮我解读" and click its button.
- The site address you entered for a project: while site checks are on, every 10 minutes, right away when the app opens, when your Mac wakes, and when you change the address or turn checks on, and again one minute after a failure; also when you ask it to look again, and when it confirms a release. The address must be http or https without a user name or password. The request is a GET without cookies or sign-in details. Redirects are not followed, and the connection closes once the response headers arrive.

If a site's security certificate arrives incomplete, the built-in browser engine may fetch the missing part from the address written in that certificate. That request does not include the address you entered.

Assistants, command-line tools and project pages opened by Preview make their own requests and are not covered by this list.

---

请不要在公开的 Issue 里报告安全问题。

请通过 GitHub 私下报告：打开本仓库的 [Security 页面](https://github.com/MrsP-W/agent-monitor/security)，点 **Report a vulnerability**。写明应用版本（在「设置 → 关于」里）、macOS 版本、复现步骤，以及攻击者能借此做什么。我们争取在 7 天内确认收到。修复发布后，会公开去掉敏感信息的安全公告，并注明报告者，除非你希望匿名。

只维护最新版本。Codex、Claude Code、Antigravity 或 CodexBar 本身的问题，请报给对应的项目。

监控台自己只会访问这几处：

- 本机上的 agent-autoloop，配置过才有。
- OpenAI，只有开启「帮我解读」并点了按钮才有。
- 你给项目填的那个网址：开着巡检时每 10 分钟一次，打开监控台、电脑醒来、改了网址或刚开巡检时马上一次，打不开时隔 1 分钟再一次；你点「现在看一次」和上线后核实时也会访问。只收 http 或 https 网址，不许带账号密码；只读取，不带 Cookie 和登录信息，不跟着跳转，收到响应头就断开。

网站的安全证书给得不全时，内置的浏览器组件可能会按证书里写的地址去取缺的那一段，这次访问不带你填的网址。

助手、命令行工具和「看效果」打开的项目网页会自己联网，不在这份清单里。
