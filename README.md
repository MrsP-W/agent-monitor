# Agent Monitor

[中文说明](README.zh-CN.md)

Agent Monitor (Chinese name: Agent 监控台) is a macOS menu bar app that brings Codex, Claude Code and Antigravity into one view. See what each assistant is working on, how much quota remains and which sessions need your attention. You can also assess a new project idea here and then hand it to Claude.

The interface is currently available in Simplified Chinese only.

![Overview: quotas on the left, conversations in the middle, activity on the right](docs/images/overview.png)

## What it does

- Shows everything all sessions said in the last 30 minutes as one timeline, newest first, with collapsible tool activity. Click the session count at the top to open any other session.
- Shows remaining 5-hour and weekly quotas when available, and alerts you when less than 10% remains or usage is projected to run out before the reset.
- Collects what needs you. Multiple-choice questions, plan confirmations, end-of-turn questions, interrupted turns, proposals that need your input and a daily plan waiting for approval are counted together in the menu bar under "等你处理" (Waiting for you; the number moves to the desktop float when that is available), oldest first. Clicking a native card tries to return to its session: in Terminal it switches to the tab; for other terminal apps and Antigravity it only brings the app to the front. Failed sessions are counted separately under "关注" and open in Agent Monitor.
- A notification when a task stops mid-turn, on by default. Optional notification when a task finishes, and optional launch at login without opening the main window; both are off by default.
- When you come back after a while, lists the sessions that started waiting for you, failed or finished while you were away. Click one to open it.
- "进度" (Progress) on the overview shows which step each conversation is on, which ones need your decision and what got finished today.
- "Usage by project" charts daily token usage for the last 7 days and breaks down today's and the last 7 days' usage by project and session.
- Project proposals under Dispatch (调度): describe an idea and answer up to three questions. The assistants assess it separately, and you get one proposal covering whether to build it, how long it takes, monthly cost and stages. Where they disagree, the recommended option is already selected and you can change it. You can also ask for changes.
- Before the assessment, Gemini can look things up online. You confirm the question first, or skip this step. It requires the separate local Gemini helper (Gemini 提问助手).
- After you approve a proposal, Agent Monitor creates the project folder and writes the project documents. "交给 Claude" (Hand to Claude) opens a new Claude session with the opening message filled in. Work starts only after you send it.
- Once work starts, the proposal page shows which stage the project is on, what is waiting for you and what is still unfinished. When you have finished one of the things waiting for you, click "办好了": the reply is copied and the project's Claude session opens, and you paste and send it. A project that is waiting for you stays under "等你处理" until it moves on, without notifications.
- Today's plan (今日分工) under Dispatch: see how much of each assistant's quota you can use today, who takes which kind of work and who takes over when a quota runs out. The plan takes effect after you agree, and you can adjust the limits. You can also set one assistant as the lead for the day, use one less or pause it until a time you choose or until the quota reset time shown when you choose; work already running is not affected. It requires a separate local script, `~/bin/agent-quota`; without it, the tab does not appear.
- Desktop float (桌面浮标): a small glass strip with the three assistants' icons. A letter flies out when Claude Code hands off a task and flies back when the reply arrives. The icons of busy assistants breathe, and the number of items waiting for you sits on the Claude icon. Click an icon to open that assistant's app, click the red badge to see what is waiting, or click a green badge to see that assistant's current tasks. You can drag or hide it. It appears only if you have the local dispatch scripts (the `~/agent-tools/runs` folder).
- Proposal records are backed up daily, and you can go back to any of the last 14 days.
- Change default model and thinking-effort assignments under Settings (设置 → 默认分工). They apply when you delegate work directly in Claude and to roles in new projects that follow the defaults.
- Quick replies: on a question at the end of a Codex or Claude Code reply, clicking "继续" (Continue) or an option sends it after 5 seconds, and you can undo it before then. This uses that assistant's quota and lets it edit files in the project.
- Optional "帮我解读" (Explain): when you click it, asks OpenAI to explain a pending question or recent activity. Off by default.

![Session list in the dark theme](docs/images/sessions.png)

Click the session count to open any session. Sample data shown.

To see sessions, start a conversation in at least one of [Codex](https://github.com/openai/codex), [Claude Code](https://claude.com/claude-code) or [Antigravity](https://antigravity.google). Claude Code quotas come from [CodexBar](https://github.com/steipete/CodexBar). Codex quotas can also come from local logs, and Antigravity quotas are checked with its own `agy` command first. Without CodexBar the app still works and tells you what is missing.

## Requirements

- A Mac with Apple silicon (M1 or later). Intel Macs are not supported.
- macOS 13 Ventura or later. Tested on macOS 26; earlier versions have not been tested yet.

## Install

1. Download the `arm64` zip from the [Releases](https://github.com/MrsP-W/agent-monitor/releases) page and unzip it.
2. Drag `Agent 监控台.app` into your Applications folder and open it.
3. The app is not signed with an Apple developer certificate, so macOS blocks it the first time. Only continue if you trust the download:
   1. In the warning dialog, click **Done**.
   2. Go to **System Settings → Privacy & Security** and scroll down to **Security**.
   3. Find the message about Agent 监控台 and click **Open Anyway**.
   4. Confirm that you want to open the app, and enter your password or use Touch ID if asked.
4. macOS may ask to send notifications, to access CodexBar's quota data, and to control Terminal when you jump back to a session's tab. You can decline permissions for features you don't use. Notifications may show project names and question text.

## Privacy

Session logs are read on your Mac and are not uploaded by Agent Monitor.

- Voice input is transcribed on your Mac. Recordings are not uploaded.
- Ideas and attachments you submit for a proposal are given to the assistants taking part in the assessment: Claude Code, Codex and Antigravity. A copy is kept in Agent Monitor's settings folder and deleted if you cancel the proposal or delete a shelved one. Approved proposal records are kept until you reopen, shelve and delete them; the project folder is left untouched.
- Project rooms (group chat) have been discontinued. Earlier chat records and attachments stay in Agent Monitor's settings folder and are still backed up daily, but the app no longer shows them.
- If the local Gemini helper (Gemini 提问助手) is installed, you can look things up online before the assessment. Only the one question you confirm is sent to Gemini. Your idea, attachments, and answers are not sent, and you can skip this step. Without the helper, the step does not appear.
- Agent Monitor checks Antigravity quotas with `agy`, runs assistant commands to check sign-in and session status, and may restart CodexBar when quota data is stale. While the window is visible, it also runs CodexBar's bundled `cost` command, normally at most every 5 minutes, to total the last 30 days of Codex usage and cost in `~/agent-tools/codex-home` and `~/.codex`, and compares session file names in both so a session copied between them isn't counted twice. It does this only if the first folder is on the list in Settings; it may have been added automatically the first time the app started. If `~/bin/agent-quota` is installed, it is run every minute while the app is running, and when the window becomes visible, to check whether today's plan needs you, again to read quotas and the plan when you open 今日分工 and every 5 minutes while it stays open and visible, and to save the plan when you confirm it or change who leads. These tools may make their own network requests. Quick replies run through Codex or Claude Code. If you configure agent-autoloop, it is polled on your Mac only.
- "帮我解读" sends data to OpenAI only after you enable it, allow the project and click the button. For a question, it sends the question and option text after filtering; commands or file paths written in that text may still be sent after redaction. For recent activity, it sends action types, counts and order, idle minutes, and failure and retry flags, without files, commands, paths or session titles. Nothing is sent when the app detects keys, personal data, internal addresses or words you have marked as sensitive.
- You can use your own OpenAI API key or the one configured in Harness. A key you enter is stored unencrypted at `~/Library/Application Support/Agent 监控台 v5/openai-key`, readable only by your user account (`0600`).

## Build from source

Prerequisites:

- Xcode Command Line Tools: `xcode-select --install`
- Node.js 24 or later
- pnpm 11.28.5: run `corepack enable` if Corepack is installed, otherwise `npm install --global pnpm@11.28.5`

Then, from the project root:

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm exec install-electron
pnpm check
pnpm build
pnpm install-app
```

`pnpm build` writes the app to `out/<version>/Agent 监控台.app`. `pnpm install-app` installs and opens it, keeping up to three previous versions in `/Applications/.agent-monitor-backups/`. If it cannot confirm that the new version started, it restores the previous one. `pnpm install-app --rollback` reinstalls the most recent backup. Behind a proxy, run `ELECTRON_GET_USE_PROXY=1 pnpm exec install-electron`.

## Add another assistant

Want to support another coding assistant? See [Adding an agent](docs/adding-an-agent.md) for every place that needs to change and the tests to add. Pull requests are welcome.

## Feedback and security

- Bugs and feature requests: open an [issue](https://github.com/MrsP-W/agent-monitor/issues/new/choose).
- Security vulnerabilities: do not open a public issue. See [SECURITY.md](SECURITY.md).

## License

MIT. See [LICENSE](LICENSE) and, for bundled third-party packages, [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES). Parts of the code come from [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness) (MIT).
