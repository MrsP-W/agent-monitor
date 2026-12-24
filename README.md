# Agent Monitor

[中文说明](README.zh-CN.md)

Agent Monitor (Chinese name: Agent 监控台) is a macOS menu bar app that brings Codex, Claude Code and Antigravity into one view. See what each assistant is working on, how much quota remains and which sessions need your attention.

The interface is currently available in Simplified Chinese only.

![Overview: quotas on the left, conversations in the middle, activity on the right](docs/images/overview.png)

## What it does

- Shows everything all sessions said in the last 30 minutes as one timeline, newest first, with collapsible tool activity. Click the session count at the top to open any other session.
- Shows remaining 5-hour and weekly quotas when available, and alerts you when less than 10% remains or usage is projected to run out before the reset.
- Collects what needs you. Multiple-choice questions and plan confirmations are counted in the menu bar under "等你决定" (Waiting for your decision). Click one and Agent Monitor tries to return to its session. In Terminal it switches to the tab; for other terminal apps and Antigravity it only brings the app to the front. Questions at the end of a reply and failures are counted separately and open in Agent Monitor.
- Optional notification when a task finishes, and optional launch at login straight to the menu bar. Both are off by default.
- When you come back after a while, lists the sessions that started waiting for you, failed or finished while you were away. Click one to open it.
- "项目用量" (Usage by project) shows today's and the last 7 days' token usage by project and session.
- Project Committee (项目成立委员会): describe an idea and all three assistants assess it separately. You get one proposal covering whether to build it, how long it takes, monthly cost and stages. Work starts only after you approve it.
- Each task in a project has its own card showing progress, decisions waiting for you and results. Several tasks can run at once, each in its own copy of the project.
- Review every changed line, or run the project and leave comments directly on the page. Changes reach your folder only when you click "合回项目" (Merge back). If the project has an automated check, the merged result must pass it first.
- Assistants list what counts as done before they start, and another assistant that did not do the work checks each item. In committee projects, each stage waits for your approval before the next one starts.
- Releases and rollbacks show you a checklist first and run only after you agree. Agent Monitor then confirms which version is live, and can check every 10 minutes that the site still opens.
- Scheduled tasks (自动开工) do a job every day, or run a check and fix it when it fails. They only change a copy, and you decide what to merge.
- Set daily and per-task usage limits; when one is reached, Agent Monitor stops and asks you. Project records are backed up daily, and you can go back to any of the last 14 days.
- Decision log, daily recap and results pages show what was decided and how much each assistant got done.
- Dispatch (调度) shows projects approved by the Project Committee and tasks opened from them. Older projects stay in Claude. Their files and chats are preserved, and scheduled work stays on hold.
- Change assignments in a project's 岗位分工 panel. The next job uses the new models. For work you assign directly in Claude, use 默认分工 under Settings (设置).
- Quick replies: on a question at the end of a Codex or Claude Code reply, clicking "继续" (Continue) or an option sends it immediately. This uses that assistant's quota and lets it edit files in the project.
- Optional "帮我解读" (Explain): when you click it, asks OpenAI to explain a pending question or recent activity. Off by default.

![A project group: the current stage on top, one block per task below](docs/images/group.png)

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

- Voice input in project groups is transcribed on your Mac. Recordings are not uploaded.
- Starting an extra task in a project group creates a copy of the project under `~/.agent-monitor/copies/`. It is deleted once you merge the task back or discard it.
- Scheduled tasks do not exist until you add one. A scheduled check runs inside the project copy with no network access and cannot write outside it. A scheduled task only changes its copy: it never merges back or publishes on its own, and it stops and waits whenever it needs your approval.
- Files and images you attach in a project group are copied into Agent Monitor's settings folder and kept there. Images are sent to Claude Code with your message; other files are passed as local paths.
- To check a project group’s acceptance criteria, Agent Monitor shares the criteria and relevant changes with another assistant that did not make the changes. Disabled assistants receive none of this material.
- Ideas and attachments you submit to the project committee are given to Claude Code, Codex, and Antigravity for separate assessments. A copy is kept in Agent Monitor's settings folder and deleted if you cancel the proposal. Approved proposal records are retained indefinitely.
- Preview runs a project only after you click to start it, using the project's own start command, just as if you ran it in Terminal. The project's pages may make their own network requests. Screenshots attached to your comments are stored with the group's other attachments.
- Agent Monitor checks Antigravity quotas with `agy`, runs assistant commands to check sign-in and session status, and may restart CodexBar when quota data is stale. These tools may make their own network requests. Quick replies run through Codex or Claude Code. If you configure agent-autoloop, it is polled on your Mac only.
- Site checks are off until you turn them on for a project. Agent Monitor then requests the one address you entered every 10 minutes, only to see whether it opens. While checks are on, it also looks right away when the app opens, when your Mac wakes, and when you change the address or turn checks on, and looks again one minute after a failure. It also requests that address when you ask it to look again or when it confirms a release. It does not follow redirects, load anything else on the page, or send cookies or sign-in details, and it disconnects once the response headers arrive. Nothing is checked while your Mac is asleep or the app is closed.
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
