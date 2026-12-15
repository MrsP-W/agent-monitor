This is the English version of [接入新助手.md](接入新助手.md). If the two differ, the Chinese version is authoritative.

# Adding an agent

Agent Monitor has built-in support for Codex, Claude Code, and Antigravity. To add another coding agent, such as Gemini CLI, GitHub Copilot CLI, OpenCode, or Cursor, follow this guide and open a pull request.

There’s no plugin directory yet. Agent names are hardcoded throughout the app, so update each place listed below. **The easiest branches to miss are the ones that treat anything other than Codex or Claude as Antigravity.** They pass type checking, so the new agent silently falls through to the Antigravity code. A separate checklist below covers these cases.

## Three things to check first

1. **Where does the agent store session logs locally, and in what format?** The reader currently requires append-only JSON Lines (`.jsonl`) files under the user’s home directory. For Codex, it also reads directories the user adds in Settings. The session directory scanner also looks only for `.jsonl` files. To read JSON files rewritten in full, SQLite databases, or logs under `~/Library/Application Support`, you’ll need a dedicated read-only implementation and a separate review (see “Security boundaries”).
2. **How can you identify the agent’s processes?** The first sampling pass sees only the executable path (`ps -o comm=`), so command-line arguments are unavailable. You can identify native executables such as `codex` and `claude` by filename. Scripts launched with `node` or `python` show up only as `node` or `python`. In `generation-processes.ts`, first extend `collectProcesses` to identify these scripts by matching the entry script path precisely. Don’t pass every `node` process to the batched `ps` calls that fetch process details. That would exceed the 8-second sampling deadline and clear the running status of all three existing agents too.
3. **Which version of the agent uses this log format?** Specify the version you tested and include a sanitized sample log.

## Required changes to show sessions

| Task | Where to make changes |
| --- | --- |
| Register the agent | In `src/main/generation-monitor.ts`, extend `ListedLog['product']`. Update the product type in `src/main/listing-delta.ts`. In `src/main/ipc.ts`, add the source key to `MonitorSwitch`, `LocalUsageSnapshot`, and `reportAttention`. Update `src/shared/generation-process.ts`. In `src/shared/native-decision.ts`, add the agent to `attentionSources`. The types `AttentionSource`, `FailedSessions`, and `DiscoveryHealth` all derive from it. Update `sessionSource` to recognize the session ID prefix, or the menu bar will drop all alerts for the new agent. In `src/renderer/workbench/monitor/model.ts`, extend `MonitorAgent` and the product type. |
| Locate session logs | In `generation-monitor.ts`, add the session root to the `paths` object. Add a branch to `LogDirectory.scan` that locates session files under that root. Otherwise, the scanner will assume Antigravity’s directory layout and find nothing. Update every place that tracks per-source health (`ok` / `missing` / `error`) during scans. |
| Parse logs into sessions | In `src/renderer/workbench/monitor/parse.ts`, update `createDraft` to set `agent` and `surface`. Extract the session ID here too if it comes from the filename. Where the parser dispatches on `draft.agent`, add an `applyXxx` handler to map log entries to prompts, replies, tool steps, and start and end events. Update `recordAssistantReply`, `workRecord` (which detects activity), and `activeStatus` (which determines session status). Add the agent’s tool names to `toolAction` and `argPath`. The parser drops tools it doesn’t recognize. See `applyClaude` for how to extract the title and project directory. The main process also uses this file, so keep all functions pure and independent of Node and browser APIs. |
| Skip the middle of large logs | In `monitor/poll.ts`, update `ingestHeadMetadata` and the per-source health checks. When the reader loads only the head and tail of a large file, this function determines which fields to extract from the head. |
| Assemble the conversation | In `monitor/conversation.ts`, update `feed`. It defaults to Antigravity’s format, so skipping this step will cause an error when you open a conversation. Update the agent-specific branches in `monitor/fold.ts`. In `WorkbenchShell.tsx`, update `messageNote`, which strips system-injected content from replies using Antigravity’s rules by default. |
| Identify processes | In `src/main/generation-processes.ts`, add detection rules to `classifyGenerationProcesses`. Define how `executingWorker` detects active work and how `commandSession` extracts the session ID from the command line. Both default to Claude’s rules. When extracting session IDs from log paths, `logIndex` checks only the filename by default. Update it if the ID is in a directory name. Update the object that groups processes and the rules for excluding desktop apps. If the agent has a desktop app, verify its bundle ID as `verifiedGui` does. The UI gets its running counts from `monitor/running.ts`. |
| Detect installation | In `src/main/chat-cli.ts`, add the agent’s command or app bundle to `hasAssistantExecutable`. Otherwise, users who have installed only the new agent and have no sessions yet will see the getting-started instructions as if they had no agents installed. |
| Configure toggles, display order, and names | In `src/renderer/workbench/MonitorSettings.tsx`, update `monitorAgents` for the status bar and 来源 (Sources) settings, `dispatchSources` for 调度中心 (Dispatch Center), and `agentKey`. In `src/main/monitor-tray.ts`, update `switches`, `names`, `validateFailedSessionIds`, and `validateTrayIssues`. Otherwise, the menu bar will drop all alerts for the new agent. |
| Update the UI | In `WorkbenchShell.tsx`, update `displayName`, the agent list on the 来源 (Sources) page, the installation link in the empty state (`InstallLink`), the filters, and the process summary. In `start-monitor.ts`, update every initialization and error fallback that assumes three agents. Missing an error fallback will leave the window blank if polling fails. |
| Add colors and text | In `WorkbenchShell.module.css`, update all `[data-agent='…']` selectors and `--agent-*` variables. In `src/renderer/theme/workbench-hud.css`, update `--dsh-mon-source-*`. In `locales/workbench.ts`, update agent names, source descriptions, installation button labels, and the getting-started instructions in `monitor.onboardingBody`. |
| Make room for a fourth agent | In `src/renderer/workbench/dispatch/DispatchWave.module.css`, `.cells > div` has a fixed height of 72px, enough for only three rows. In `src/main/monitor-preload.ts`, `streamIds` tracks at most 4 sessions (one per agent plus the session currently in view). Increase the limit as the number of agents grows. In the same file, update `reportAttention` to include the new agent in both `groups` and the `signature` used for deduplication. |

### Where the code defaults to Antigravity or Claude

You won’t get an error if you miss these cases, so check each one.

- In `parse.ts`, check how `createDraft` sets `agent` and `surface`. Also check `workRecord` and the final `else applyAntigravity`.
- In `generation-monitor.ts`, check the `LogDirectory.scan` method’s `else` branch, the mapping from `antigravity-cli` to `antigravity`, and every check that uses `startsWith('antigravity')`.
- Both `MonitorSettings.tsx` (`agentKey`) and `WorkbenchShell.tsx` (`displayName`) fall back to Antigravity.
- In `generation-processes.ts`, `executingWorker` and `commandSession` default to Claude’s command-line rules. The fallback in `logIndex` extracts the session ID only from the filename.
- In `src/main/main.ts`, the `monitor:attention` handler keeps only session IDs that start with `codex:` or `claude:` in `pendingQuestions`. If the new agent also reports sessions that are still being verified, add its prefix. Otherwise, old questions may trigger a second alert once verification finishes. Add a test showing that the same question triggers only one alert before and after verification.
- In `native-decision.ts`, `sessionSource` returns no value for an unknown source, so its alerts get dropped.
- Both `conversation.ts` (`feed`) and `WorkbenchShell.tsx` (`messageNote`) default to Antigravity’s rules.
- In `monitor/autoloop-messages.ts`, `waitingQuestion` detects questions at the end of a turn. It has special cases for Antigravity and Claude. Check whether the general rules it uses for other agents work for yours.
- In `open-session.ts`, the final branch tries to reopen sessions from any agent other than Antigravity or Codex in the Claude desktop app. If the new agent has no desktop app, return `missing-window` for it in that branch. Don’t return at the top of the function. Command-line agents can still use the earlier logic that identifies the terminal process and switches back to the corresponding tab.
- In `chat-sessions.ts` and `StuckDeck.tsx`, only `antigravity` is treated as read-only. If you skip quick replies for the new agent, mark it as read-only in both files. Otherwise, cards awaiting user input will check the session status every 5 seconds and briefly show “暂时无法核对会话状态” (Unable to verify session status right now).

To catch every case, run `pnpm typecheck` and fix all errors. Then run `grep -rnE "antigravity|'monitor\.ag'|Antigravity" src`. Add the new agent wherever all three agents appear or an `else` branch handles the fallback.

## Optional features

- **Quotas.** For Antigravity, Agent Monitor queries the CLI (`agy`) first and falls back to a CodexBar snapshot if the CLI is missing or the query fails. In `src/main/monitor-usage.ts`, `parseWidgetSnapshot` accepts only the three built-in agents. Add the new agent only if CodexBar supports it. Without any extra code, the quota card shows “未提供” (Not provided) or `—` when collapsed in a narrow window. The alert logic is in `src/main/usage-alerts.ts`. When adding quota support, raise the limit in `validUsageAlerts` and allow agents other than Antigravity to pass group validation. The current limit of 20 alerts assumes three agents. If a batch exceeds it, the entire batch is dropped.
- **Requests for user input.** If the agent logs that it’s waiting for approval or an answer, record a pending request in `parse.ts`. Follow the Codex and Claude examples that use `pendingApprovals` and `asyncQuestions`. In `model.ts`, `currentSessionIssues` collects these requests. For questions at the end of a turn, first update `parse.ts` to set `draft.decision`. In `monitor/autoloop-messages.ts`, `waitingQuestion` checks whether the message is a question. When multiple sessions share a project, `monitor/stuck.ts` chooses which session to show. `StuckDeck.tsx` only renders the cards.
- **Switching back to the original app.** Implement this in `src/main/open-session.ts`. Even if you skip it, add the early return described in the previous section.
- **Quick replies.** Only Codex and Claude support quick replies today. See `src/shared/chat.ts` (`ChatAgent`), `src/main/chat-cli.ts`, and `src/main/chat-sessions.ts`. The main process allows only these two agents. Quick replies send messages on the user’s behalf and may incur charges. Leave them out for the new agent unless you can verify both the session’s identity and the delivery outcome.

## Security boundaries

- Keep access read-only. Never modify the agent’s files or run its commands. Commands such as `gh copilot` can prompt users to download and install missing software. To detect installation, check only whether files and app bundles exist.
- Make no network requests. The test in `tests/network-boundary.test.cjs` enforces this boundary.
- In `generation-monitor.ts`, `DENIED` blocks reads of `auth.json`, cookies, files under `Application Support`, and `.sqlite` files. Don’t relax these rules for the new agent. If the agent stores credentials alongside session logs, exclude credential files such as `credentials.json` and `secrets.json` from file matching.
- For agents that aren’t installed, don’t read or watch their directories.
- If you know a process is doing work but can’t identify its session, mark it as running and leave the session unset. The UI shows “运行中 · 未关联会话” (Running · No linked session). Don’t guess which session to link it to. If you can’t tell whether the process is doing work, don’t mark it as running.

## Settings file compatibility

`monitor-settings.json` stores the array of disabled toggles directly. The main process returns it to the UI in the `disabled` field. Older versions treat the entire file as corrupt if they encounter an unknown toggle. In `monitor-tray.ts`, `isSwitch` performs this check. Users who upgrade and then downgrade will lose their existing settings. Either store the new agent’s toggle in a separate file or release a version that accepts unknown toggles before adding the agent. Apply your chosen approach to the “Configure toggles, display order, and names” row above.

## Testing and submitting a pull request

- Add sample logs to `tests/fixtures/` covering a single prompt and reply, multiple consecutive turns, tool calls, an interrupted turn, and two sessions in the same project. Sanitize the samples yourself first. The checks in `tests/release-test.cjs` only catch a few fixed patterns, such as home directory paths. They won’t catch your username, project names, or secrets.
- Add tests for parsing and process detection. Add two more tests to verify that the app hides the agent without errors when it isn’t installed and skips the getting-started instructions when it’s the only agent installed.
- Run `pnpm check` locally. After packaging, run `pnpm check "out/$(cat version)/Agent 监控台.app"` on the built app. Include the agent version you tested in your pull request.
