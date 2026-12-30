import { sessionDecisionLifetime } from '../../shared/chat-decision.ts'
import { equalFields } from './monitor/equal.ts'
import { MinuteText, useMinuteValue } from './monitor/minute.ts'
import { foregroundSnapshot, subscribeVisible, useForeground, useVisible, visibleSnapshot } from './foreground.ts'
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { ComponentType, CSSProperties, KeyboardEvent, PointerEvent, ReactNode } from 'react'
import {
  IconBranchOutlineMedium,
  IconChecklistOutlineMedium,
  IconChevronRightOutlineMedium,
  IconCodeOutlineMedium,
  IconEditOutlineMedium,
  IconEyeOutlineMedium,
  IconFilesDiffOutlineMedium,
  IconGaugeOutlineMedium, IconFolderCloseMedium,
  IconLayersOutlineMedium,
  IconNewChatOutlineMedium,
  IconSettingsOutlineMedium,
  IconCheckCircleFillMedium,
  IconSearchOutlineMedium,
} from '../primitives/icons/index.tsx'
import { CodeBlock } from '../primitives/markdown/CodeBlock.tsx'
import { followStep, REVEAL_EDGE_PX, revealDuration, revealHeights } from './monitor/reveal.ts'
import { MarkdownText, type MarkdownLabels } from '../primitives/markdown/MarkdownText.tsx'
import type { SnapshotSelectorHook } from '../../shared/store/contract.ts'
import type { ActivityFile, ActivityStep, ActivityTrace, WorkbenchView } from './activity.ts'
import { type MonitorMessage, type MonitorSession, type MonitorSnapshot, type MonitorStep } from './monitor/model.ts'
import { abbreviateConversation, isOnlyPath } from './monitor/parse.ts'
import { searchMonitor, searchSnippet, shownHits } from './monitor/search.ts'
import { createEventList, createEventActivity } from './monitor/event-view.ts'
import { commandDescription, stepCommand, type RecordedEvent } from './monitor/events.ts'
import { runningActivity, type RunningItem } from './monitor/running.ts'
import { runningToolStep, streamArrival, streamId, streamIdentities, toolsAt, toolSummary, type ToolActivity } from './monitor/stream.ts'
import {
  MonitorSettings,
  ThemeSwitch,
  useMonitorSettings,
  dispatchSources,
  agentKey,
  type MonitorSettingsBridge,
} from './MonitorSettings.tsx'
import { InstallLink } from './InstallLink.tsx'
import { UsageRail } from './UsageRail.tsx'
import { PaneSplit } from './PaneSplit.tsx'
import { DEFAULT_LAYOUT, fitLayout, readLayout, resizePane, writeLayout, type PaneKey, type PaneLayout } from './monitor/layout.ts'
import type { ChatBridge } from '../../shared/chat.ts'
import { isWaiting, OriginalText, StuckDeck, useResume } from './StuckDeck.tsx'
import { ExplainProvider, useExplain, useHasExplain, type ExplainBridge } from './Explain.tsx'
import { activityExplainSnapshot } from './monitor/explain-text.ts'
import { currentSessionIssues, isMainSession, mainSessionCounts } from './monitor/model.ts'
import { dismiss, dismissedSnapshot, failurePoint, subscribeDismissed } from './monitor/dismissed.ts'
import { childWork, finishedCompletion, unfinishedSessions } from './monitor/finished.ts'
import { awayItems, useAwayPeriod } from './monitor/away.ts'
import { ProgressList } from './ProgressList.tsx'
import { progressRows } from './monitor/progress.ts'
import { projectPath } from './monitor/project-usage.ts'
import { AwaySummary } from './AwaySummary.tsx'
import { ProjectUsagePage } from './ProjectUsagePage.tsx'
import { MonitorBackups } from './MonitorBackups.tsx'
import { committeeFocus } from '../../shared/committee.ts'
import { dailyStore, useDaily } from './daily-store.ts'
import { DispatchPage } from './DispatchPage.tsx'
import { openCase, useCommittee } from './DispatchCommittee.tsx'
import { DefaultRoles } from './DispatchRoles.tsx'
import { chatSessions, MAX_SHOWN, mergedOutput, pointSortKey, streamRowId, sessionIssues, unlistedSessions, nextChatExpiry, RECENT_CHAT_MS, recentOutput, recentSessions, sessionRequests, shownSessions, stuckPoints, type StuckPoint } from './monitor/stuck.ts'
import { compareLatestOrder, compareWaitingOrder } from '../../shared/waiting-order.ts'
import { whenText } from './monitor/dispatch-view.ts'
import {
  AutoloopConfirm, AutoloopCount, DecisionMark, useAutoloop,
  type AutoloopBridge, type AutoloopState,
} from './Autoloop.tsx'
import { outputBody } from './monitor/autoloop-messages.ts'
import { foldAt, splitCodexReply, splitInjected, type FoldedNote, type Injected } from './monitor/fold.ts'
import type { WorkbenchKey } from './locales/workbench.ts'
import { DispatchWave } from './dispatch/DispatchWave.tsx'
import { dispatchModel, erroredSessions, type DispatchEvent } from './dispatch/model.ts'
import { nativeLabels } from '../../shared/native-decision.ts'
import { stoppedReasonText } from '../../shared/failure-text.ts'
import { safeToolText } from './monitor/tool-text.ts'
import { isEscape } from './monitor/keys.ts'
import { setSources } from './monitor/sources.ts'
import css from './WorkbenchShell.module.css'

/** Translate a workbench dictionary key, with `{name}` substitution. */
export type WorkbenchText = (key: WorkbenchKey, params?: Record<string, unknown>) => string

/** 顶栏写当前是哪一页。 */
const PAGE_TITLE = { overview: 'monitor.overview', dispatch: 'dispatch.title', usage: 'usage.title', settings: 'rail.settings' } as const
type MonitorPage = keyof typeof PAGE_TITLE

/** Props for the workbench shell. */
export type WorkbenchShellProps = {
  /** Active-locale workbench copy. */
  t: WorkbenchText
  /** Current Session projection and send state. */
  useActivity: SnapshotSelectorHook<WorkbenchView>
  /**
   * The Session the official composer should bind, when one is open.
   * @returns the followed Session reference, or absence.
   */
  sessionOf: () => object | undefined
  /**
   * Start an official new Session in the current or recent Workspace.
   */
  startSession?: () => void
  /**
   * Show or hide the official session list (the official sidebar).
   * @param open - whether the official sidebar should be visible.
   */
  openSessions?: (open: boolean) => void
  /**
   * Show or hide official workspace files in the right column.
   * @param open - whether the official files UI should be visible.
   */
  openFiles?: (open: boolean) => void
  /** Open the official Settings dialog, the same path as Cmd+,. */
  openSettings?: () => void
  installations?: import('../../main/ipc.ts').LocalInstallations | null
  onEnterSettings?: () => void
  /** Open the installed Harness when the host supplies a launcher. */
  openHarness?: (() => Promise<boolean>) | undefined
  /** Host-supplied editor for the local settings page. */
  renderModelSettings?: (() => ReactNode) | undefined
  /** Standalone monitor preferences and application version. */
  settingsBridge?: MonitorSettingsBridge | undefined
  reportUsageAlerts?: import('../../shared/usage-alerts.ts').ReportUsageAlerts
  /** 按会话统计今天和近 7 天的用量；缺省时不出现「项目用量」。 */
  projectUsage?: (() => Promise<import('../../shared/project-usage.ts').ProjectUsage | null>) | undefined
  /** 立项、今日分工、默认分工和记录备份；立项和今日分工都不可用时不出现「调度」。 */
  dispatch?: import('../../shared/dispatch.ts').DispatchBridge | undefined
  /** Unanswered agent-autoloop cards and the owner's answers, kept by the host process. */
  autoloopBridge?: AutoloopBridge | undefined
  /** 点「帮我解读」「在干什么」时由主进程调用 OpenAI；缺省时不出现这两个按钮。 */
  explain?: ExplainBridge | undefined
  /** 跳回会话所在的终端或桌面应用；缺省时不出现跳回按钮。 */
  openSession?: import('../../shared/native-decision.ts').OpenSession | undefined
  /** Sends text to a Codex or Claude Code session. Absent where the host cannot: the conversation is then read-only. */
  chatBridge?: ChatBridge | undefined
  /** 读取 Codex、Antigravity 和 Claude Code 的本地日志。仅展示活动时不提供此接口。 */
  useMonitor?: SnapshotSelectorHook<MonitorSnapshot>
  SessionProvider: ComponentType<{ session: object | undefined; empty: () => ReactNode; children: ReactNode }>
  renderSlot: (name: 'workbench.composer', props: Record<string, never>) => ReactNode
}

const RAIL_WIDTH = 56
const PANE_MIN = 200
const PREFERRED = 440

/**
 * Workflow width that leaves the code column usable inside the measured shell.
 * @param preference - Dragged or default workflow width in px.
 * @param container - Shell width in px. Zero means the shell has not been measured.
 * @returns The width to apply, in px.
 */
function fitWorkflow(preference: number, container: number): number {
  const room = Math.max(0, container - RAIL_WIDTH)
  if (room === 0) return 0
  const editorFloor = Math.min(PANE_MIN, room / 2)
  const floor = Math.min(PANE_MIN, Math.max(0, room - editorFloor))
  const ceiling = Math.max(floor, room - editorFloor)
  return Math.min(ceiling, Math.max(floor, preference))
}

const KEYWORDS = new Set(['export', 'interface', 'type', 'async', 'function', 'const', 'let', 'if', 'for', 'switch', 'case', 'throw', 'new', 'return', 'of', 'break'])

const RAIL = [
  { id: 'workflow', nameKey: 'rail.workflow', Icon: IconLayersOutlineMedium, current: true },
  { id: 'chat', nameKey: 'rail.chat', Icon: IconNewChatOutlineMedium, current: false },
  { id: 'files', nameKey: 'rail.files', Icon: IconFolderCloseMedium, current: false },
] as const

const STATUS_KEY = {
  done: 'status.done',
  active: 'status.active',
  waiting: 'status.waiting',
  error: 'status.error',
} as const

const TRACE_ICON = {
  write: IconEditOutlineMedium,
  edit: IconFilesDiffOutlineMedium,
  todo: IconChecklistOutlineMedium,
  call: IconCodeOutlineMedium,
} as const

type TokenKind = 'comment' | 'string' | 'keyword' | 'number' | 'plain'

function sourceTokens(line: string): string[] {
  const keyword
    = String.raw`\b(?:export|interface|type|async|function|const|let|if|for|switch|case|throw|new|return|of|break)\b`
  const pattern = new RegExp(String.raw`//.*|'(?:[^'\n])*'|` + keyword + String.raw`|\d+|[A-Za-z_]\w*|.`, 'gu')
  return [...line.matchAll(pattern)].map(match => match[0])
}

function tokenKind(token: string): TokenKind {
  if (token.startsWith('//')) return 'comment'
  if (token.startsWith("'")) return 'string'
  if (KEYWORDS.has(token)) return 'keyword'
  const first = token.charAt(0)
  if (first >= '0' && first <= '9') return 'number'
  return 'plain'
}

function stepTitle(step: ActivityStep, t: WorkbenchText): string {
  if (step.title !== '') return step.title
  if (step.turn !== undefined) return t('step.turn', { n: step.turn })
  return t('step.waiting.title')
}

function traceBody(event: ActivityTrace, t: WorkbenchText): string {
  if (event.action === 'write' && event.path !== undefined) return t('trajectory.write', { path: event.path })
  if (event.action === 'edit' && event.path !== undefined) return t('trajectory.edit', { path: event.path, lines: event.lines ?? '' })
  if (event.action === 'todo') return t('trajectory.todo')
  return t('trajectory.call', { name: event.kind })
}

function fileName(file: ActivityFile): string {
  return file.crumbs.at(-1) ?? file.path
}

function ignoreSession(): void {}

function ignoreOpen(open: boolean): void {
  void open
}

function clock(at: number): string {
  const date = new Date(at)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

function eventClock(at: number): string {
  if (!Number.isFinite(at) || at <= 0) return '--:--:--'
  const date = new Date(at)
  return `${clock(at)}:${String(date.getSeconds()).padStart(2, '0')}`
}

/** 对话里会翻到前几天说的话，不是今天的写明哪一天，免得看着像排乱了。 */
function messageClock(at: number, t: WorkbenchText): string {
  const now = Date.now()
  return at <= 0 || new Date(at).toDateString() === new Date(now).toDateString() ? eventClock(at) : whenText(at, now, t)
}

function monitorFile(file: MonitorSession['files'][number]): ActivityFile {
  const lines = file.content.split('\n').slice(0, 800)
  const crumbs = file.path.split(/[/\\]/u).filter(part => part !== '')
  const dot = file.name.lastIndexOf('.')
  const extension = dot > 0 ? file.name.slice(dot + 1) : ''
  const annotated: number[] = []
  return {
    path: file.path,
    crumbs: crumbs.length > 0 ? crumbs : [file.name],
    badge: extension.slice(0, 4).toUpperCase(),
    lines,
    annotated,
    cursorLine: Math.max(lines.length, 1),
    cursorColumn: 1,
  }
}

function visibleFile(activity: WorkbenchView, selectedPath: string | undefined): ActivityFile | null {
  return activity.files.find(file => file.path === selectedPath) ?? activity.file
}

function openablePath(event: ActivityTrace, files: readonly ActivityFile[]): string | undefined {
  return event.path !== undefined && files.some(file => file.path === event.path) ? event.path : undefined
}

/**
 * Render the two-column workbench shell.
 * @param props - Copy, the Session projection, and the official composer seat.
 * @returns The rail, workflow column, editor column, and the column separator.
 */

const MINUTE_MS = 60_000

function pathTail(path: string): string {
  const parts = path.split(/[/\\]/u).filter(part => part !== '')
  return parts.at(-1) ?? ''
}

function isLogName(name: string): boolean {
  return /\.jsonl$/iu.test(name) || /^rollout-/iu.test(name)
}

/** A display title. Paths, log filenames, tags, and the working-directory slug are not titles. */
function acceptedTitle(value: string, folder: string): string {
  if (/^\s*<\/?USER_REQUEST>\s*$/u.test(value)) return ''
  const trimmed = abbreviateConversation(value)
  if (trimmed === '' || isLogName(trimmed) || isOnlyPath(trimmed) || trimmed === folder) return ''
  return trimmed
}

function ownTitle(session: MonitorSession): string {
  const folder = pathTail(session.cwd)
  const titled = acceptedTitle(session.title, folder)
  if (titled !== '') return titled
  for (const raw of session.prompt.split('\n')) {
    const line = acceptedTitle(raw, folder)
    if (line !== '') return line
  }
  return acceptedTitle(session.prompt, folder)
}

/** 会话在界面上的名字。标题常常是用户贴进来的第一句话，可能带着密钥，在这里统一去掉，用的地方不用再管。 */
function displayName(session: MonitorSession, sessions: readonly MonitorSession[] = []): string {
  return safeToolText(sessionName(session, sessions))
}

/** 地方够宽时用的名字：截短过的，从提问里找回那句话写全。太长的仍然收住，免得标题比正文还长。 */
function longName(session: MonitorSession, sessions: readonly MonitorSession[]): string {
  const name = displayName(session, sessions)
  if (!name.endsWith('…')) return name
  const said = [session.title, ...session.prompt.slice(0, 4000).split('\n')].map(line => safeToolText(abbreviateConversation(line, 100)))
  return said.find(line => line.length > name.length && line.startsWith(name.slice(0, -1))) ?? name
}

export type SessionTitle = { title: string; long: string; started?: string }
/** 一起列出的几个会话各叫什么。同一个助手在同一项目里有几个同名的，再写上各自什么时候开始；对话、调度中心和事件列表共用。 */
function sessionTitles(sessions: Iterable<MonitorSession>, catalog: readonly MonitorSession[], t: WorkbenchText): ReadonlyMap<string, SessionTitle> {
  const named = [...new Map([...sessions].map(session => [session.id, session])).values()].map(session => {
    const title = displayName(session, catalog)
    return { session, title, key: JSON.stringify([session.agent, projectPath(session.cwd), title]) }
  })
  const seen = new Map<string, number>()
  for (const { key } of named) seen.set(key, (seen.get(key) ?? 0) + 1)
  return new Map(named.map(({ session, title, key }) => [session.id,
    { title, long: longName(session, catalog), ...(session.startedAt > 0 && seen.get(key)! > 1 && { started: t('monitor.startedAt', { time: messageClock(session.startedAt, t) }) }) }]))
}
/** 写全的名字和开始时间合成一句。 */
const fullTitle = ({ long, started }: SessionTitle, t: WorkbenchText) => started ? t('monitor.titleStarted', { title: long, started }) : long

/**
 * Short conversation name. A subagent with only a directory slug uses its parent's name.
 * The project folder is used only when the log has neither.
 * @param sessions - sibling sessions, used to inherit a parent title.
 */
function sessionName(session: MonitorSession, sessions: readonly MonitorSession[]): string {
  const own = ownTitle(session)
  if (own !== '') return own
  const parent = session.parentId === undefined ? undefined : sessions.find(item => item.id === session.parentId)
  if (parent !== undefined) {
    const inherited = ownTitle(parent)
    if (inherited !== '') return inherited
  }
  const folder = pathTail(session.cwd)
  if (folder !== '' && !isLogName(folder)) return folder
  return session.agent === 'codex' ? 'Codex' : session.agent === 'claude' ? 'Claude Code' : 'Antigravity'
}

/** Final filename when a label is a path. */
function labelName(label: string): string {
  const trimmed = label.trim()
  if (!trimmed.includes('/') && !trimmed.includes('\\')) return trimmed
  return pathTail(trimmed) || trimmed
}

/** Compact event title shared by the overview, session trace and attention menu. 助手写的说明和脚本名都可能带敏感内容，在这里统一去掉。 */
const stepLabels = new WeakMap<MonitorStep, string>()
function stepLabel(step: MonitorStep): string {
  let label = stepLabels.get(step)
  if (label === undefined) stepLabels.set(step, label = safeToolText(describeStep(step)))
  return label
}

function describeStep(step: MonitorStep): string {
  if (step.note) return step.note
  const command = stepCommand(step)
  if (command) return commandDescription(command)
  // 先去掉密钥再只留最后一段，不然网址的开头没了，后面的密码认不出来。
  const name = labelName(safeToolText(step.label))
  if (step.action === 'read') return name && name !== '读取文件' ? '查看 ' + name : '查看文件'
  if (step.action === 'command') return name
  if (name === '写入文件' || name === '编辑文件') return name
  return (step.action === 'edit' ? '编辑 ' : '写入 ') + name
}

/** 文件那一步在哪个文件夹：项目里的写相对位置，最多两级。命令和没记路径的不写。 */
function stepPlace(step: MonitorStep, cwd: string): string {
  if (step.command || step.labelIsPlaceholder || step.action === 'command') return ''
  const label = safeToolText(step.label), folder = label.slice(0, Math.max(0, label.lastIndexOf('/')))
  return (cwd !== '' && folder.startsWith(cwd + '/') ? folder.slice(cwd.length + 1) : folder === cwd ? '' : folder).split('/').slice(-2).join('/')
}

type SessionLane = 'running' | 'error' | 'idle' | 'expired'

function activityAge(session: MonitorSession, now: number): number {
  const step = session.steps.at(-1)
  const recordedStep = step?.atRecorded === false ? undefined : step?.at
  return now - (session.lastRecordedAt ?? recordedStep ?? session.startedAt)
}

function laneOf(session: MonitorSession, now: number, running: ReadonlySet<string>): SessionLane {
  if (running.has(session.id)) return 'running'
  const age = activityAge(session, now)
  if (session.status === 'error') return 'error'
  if (age > 60 * MINUTE_MS) return 'expired'
  return 'idle'
}

function laneKey(lane: SessionLane): WorkbenchKey {
  if (lane === 'running') return 'monitor.lane.running'
  if (lane === 'error') return 'monitor.error'
  if (lane === 'idle') return 'monitor.lane.idle'
  return 'monitor.lane.expired'
}

function originKey(surface: MonitorSession['surface']): WorkbenchKey {
  if (surface === 'exec' || surface === 'cli') return 'monitor.origin.exec'
  if (surface === 'app') return 'monitor.origin.ide'
  if (surface === 'subagent') return 'monitor.origin.subagent'
  return 'monitor.origin.desktop'
}

function latestAt(sessions: readonly MonitorSession[], now: number): number {
  let latest = 0
  for (const session of sessions) {
    const at = session.lastRecordedAt ?? 0
    if (Number.isFinite(at) && at > latest && at <= now) latest = at
  }
  return latest
}

/** 今天的只写几点几分，昨天的写「昨天」，更早的写几月几日，不是今年的带上年份。 */
function activityTime(at: number, now: number, t: WorkbenchText): string {
  const date = new Date(at), today = new Date(now)
  if (date.toDateString() === today.toDateString()) return clock(at)
  const text = whenText(at, now, t)
  return date.getFullYear() === today.getFullYear() || text.startsWith(t('dispatch.yesterday')) ? text : `${date.getFullYear()}/${text}`
}

/** 会话详情里的时间：不是今天的写明哪一天，记录里没写时间的照实说。seconds 是今天的要不要写到秒。 */
function detailTime(at: number, now: number, t: WorkbenchText, { recorded = true, seconds = false } = {}): string {
  if (!recorded || !Number.isFinite(at) || at <= 0) return t('monitor.timeMissing')
  return seconds && new Date(at).toDateString() === new Date(now).toDateString() ? eventClock(at) : activityTime(at, now, t)
}

/** 没人在干活时，调度中心最多列几个最近的会话。实际露出几行由样式按面板高度定。 */
const RESTING_MAX = 8
/** 会话详情里直接列出最近这么多条对话，更早的点「查看相关对话」。 */
const DETAIL_TALK_MAX = 20

/** 会话清单每次多列这么多。 */
const PICKER_STEP = 100

/** 顶部的会话数。点开列出全部会话，选一个就只看它的对话。子代理归在主会话里，不单独列。 */
function SessionPicker({ sessions, catalog, conversations, tasks, running, current, now, t, onExpand, onOpen }: {
  sessions: readonly MonitorSession[]; catalog: readonly MonitorSession[]; running: ReadonlySet<string>
  conversations: MonitorSnapshot['conversations']; tasks: MonitorSnapshot['resumeTasks']
  current: string | undefined; now: number; t: WorkbenchText; onExpand: () => void; onOpen: (session: MonitorSession) => void
}) {
  const [open, setOpen] = useState(false)
  const [limit, setLimit] = useState(PICKER_STEP)
  const root = useRef<HTMLSpanElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const main = useMemo(() => sessions.filter(isMainSession), [sessions])
  const rows = useMemo(() => open ? main.map(session => ({ session, at: session.lastRecordedAt ?? session.startedAt }))
    .sort((a, b) => b.at - a.at).slice(0, limit) : [], [open, main, limit])
  // 和菜单栏提醒用同一份待答和出错清单。
  const issues = useMemo(() => {
    const found = new Map<string, 'waiting' | 'error'>()
    if (!open) return found
    const requests = sessionRequests(catalog, conversations ?? {}, [])
    for (const { session, issue } of sessionIssues(catalog, stuckPoints(catalog, requests.waitingMessages, requests.owners, [], conversations ?? {}, {}, now, undefined, tasks ?? []), tasks ?? [], now)) {
      if (issue.kind === 'approval') found.set(session.id, 'waiting')
      else if (!found.has(session.id)) found.set(session.id, 'error')
    }
    return found
  }, [open, catalog, conversations, tasks, now])
  useEffect(() => {
    if (!open) return
    const escape = (event: globalThis.KeyboardEvent) => { if (isEscape(event)) { setOpen(false); button.current?.focus() } }
    const outside = (event: Event) => { if (event.target instanceof Node && !root.current?.contains(event.target)) setOpen(false) }
    window.addEventListener('keydown', escape)
    window.addEventListener('pointerdown', outside)
    window.addEventListener('focusin', outside)
    return () => { window.removeEventListener('keydown', escape); window.removeEventListener('pointerdown', outside); window.removeEventListener('focusin', outside) }
  }, [open])
  return <span ref={root} data-window-drag-exclude>
    <button ref={button} type="button" className={css.sessionPicker} aria-expanded={open} disabled={main.length === 0} onClick={() => { if (!open) { setLimit(PICKER_STEP); onExpand() } setOpen(!open) }}>
      {t('monitor.sessionCount', { count: main.length })}<IconChevronRightOutlineMedium size={12} />
    </button>
    {open && <div className={css.searchResults} role="region" aria-label={t('monitor.sessionList')}>
      {rows.map(({ session, at }) => {
        const folder = pathTail(session.cwd)
        const state = issues.get(session.id) ?? (running.has(session.id) ? 'running' : undefined)
        return <button type="button" key={session.id} data-agent={session.agent} aria-current={session.id === current} onClick={() => { setOpen(false); onOpen(session) }}>
          <strong>{displayName(session, catalog)}</strong>
          <span>{[t(agentKey(session.agent)), folder].filter(Boolean).join(' · ')}</span>
          <em data-state={state}>{state ? t(`monitor.sessionState.${state}`) : at > 0 && activityTime(at, now, t)}</em>
        </button>
      })}
      {main.length > rows.length && <button type="button" onClick={() => setLimit(limit + PICKER_STEP)}>{t('monitor.sessionListMore', { count: main.length - rows.length })}</button>}
    </div>}
  </span>
}

function PaneToggle({ open, label, onToggle }: { open: boolean; label: string; onToggle: () => void }) {
  return (
    <h3 className={css.sectionTitle}>
      <button type="button" className={css.paneToggle} aria-expanded={open} onClick={onToggle}>
        <span className={css.chevron} aria-hidden="true">
          <IconChevronRightOutlineMedium size={16} />
        </span>
        {label}
      </button>
    </h3>
  )
}

interface TableRow {
  key: string
  at: number
  name: string
  path: string
  content: string
  /** 正在往里写。写完的不标。 */
  working?: boolean
}

function previewText(text: string): string {
  const line = text.replace(/\s+/gu, ' ').trim()
  return line.length > 96 ? `${line.slice(0, 96)}…` : line
}

/** 会话详情里的一张表：它收到的内容，或它改过的文件。 */
function IoTable({
  rows, head, now, empty, t, onOpenFile, selectedPath, openable,
}: {
  rows: readonly TableRow[]
  /** 中间那一栏写的是什么：哪个文件，或者这段内容从哪来。 */
  head: 'monitor.col.file' | 'monitor.col.from'
  now: number
  empty: string
  t: WorkbenchText
  onOpenFile: (path: string | undefined) => void
  selectedPath: string | undefined
  openable: readonly string[]
}) {
  return (
    <div className={css.ioTableWrap}>
      <table className={css.ioTable}>
        <thead>
          <tr>
            <th>{t('monitor.col.time')}</th>
            <th>{t(head)}</th>
            <th>{t('monitor.col.text')}</th>
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 ? (
            <tr>
              <td colSpan={3} className={css.empty}>{empty}</td>
            </tr>
          ) : rows.map(row => (
            <tr key={row.key}>
              <td>{detailTime(row.at, now, t)}</td>
              <td>
                {row.path === '' || !openable.includes(row.path) ? row.name : (
                  <button type="button" className={css.ioFileButton} aria-pressed={selectedPath === row.path} data-workbench-open-file={row.path} onClick={() => onOpenFile(row.path)}>
                    {row.name}
                  </button>
                )}
              </td>
              <td>{row.working && <span className={css.fileState}>{t('monitor.fileWorking')}</span>}{row.content !== '' ? previewText(row.content) : row.working ? '' : t('monitor.elapsed.none')}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

function SourceStatusBar({ runningState, agents, filter, onSelect, t, waiting }: Pick<MonitorBoardProps, 'runningState' | 'agents' | 'filter' | 't'> & {
  onSelect: MonitorBoardProps['onFilter']; waiting: readonly StuckPoint[]
}) {
  return <div className={css.feedFilters} role="group" aria-label={t('monitor.filter')} data-monitor-region="source-status">
    {(['all', ...agents] as const).map(agent => {
      const running = agent === 'all' ? runningState.items.length > 0 : runningState.counts[agent] > 0
      const count = waiting.filter(point => agent === 'all' || point.session?.agent === agent).length
      return <button key={agent} type="button" data-state={running ? 'running' : 'idle'} aria-pressed={filter === agent} onClick={() => onSelect(agent)}>
        {agent !== 'all' && <i className={css.statusDot} aria-hidden="true" />}{agent === 'all' ? t('monitor.all') : t(agentKey(agent))}
        {count > 0 && <> <b aria-label={`${count} 件等你处理`}>{count}</b></>}</button>
    })}
  </div>
}

export function useLocalInstallations(readInstallations: import('../../main/ipc.ts').MonitorProductApi['installations']) {
  const [installations, setInstallations] = useState<import('../../main/ipc.ts').LocalInstallations | null>(null)
  const request = useRef(0)
  const refreshInstallations = useCallback(() => {
    const id = ++request.current
    void readInstallations().catch(() => null).then(result => {
      if (result && id === request.current) setInstallations(result)
    })
  }, [readInstallations])
  useEffect(() => {
    refreshInstallations()
    let visible = visibleSnapshot()
    const unsubscribe = subscribeVisible(() => {
      const next = visibleSnapshot()
      if (next && !visible) refreshInstallations()
      visible = next
    })
    return () => { unsubscribe(); ++request.current }
  }, [refreshInstallations])
  return { installations, refreshInstallations }
}

/** 按调度中心和清单各行的实际测量高度，计算能完整放下的条数以及是否需要收起波形；放不下整行时预留「还有 N 个」按钮高度，很矮时允许为 0（仅显示剩余按钮），保证提醒、按钮与底栏不被裁切。 */
function measureFittedList(wave: HTMLElement, list: HTMLElement, total: number, currentLimit: number): { limit: number; hideCanvas: boolean } | null {
  const waveRect = wave.getBoundingClientRect()
  if (waveRect.height <= 0) return null
  const elementHeight = (el: Element | null): number => {
    if (!el) return 0
    if (typeof window.getComputedStyle === 'function' && window.getComputedStyle(el).display === 'none') return 0
    return Math.max(0, el.getBoundingClientRect().height)
  }
  const urgentH = elementHeight(wave.querySelector('[data-dispatch-urgent]'))
  const activityH = elementHeight(wave.querySelector('[data-dispatch-activity]'))
  const footH = elementHeight(wave.querySelector('[data-dispatch-foot]'))
  const canvasEl = wave.querySelector('canvas')
  const canvasStyle = canvasEl && typeof window.getComputedStyle === 'function' ? window.getComputedStyle(canvasEl) : undefined
  const hiddenByAttr = wave.hasAttribute('data-hide-canvas')
  const cssCanvasHidden = !canvasEl || (!hiddenByAttr && canvasStyle?.display === 'none') || (waveRect.height <= 150 && urgentH > 0)
  const canvasMinCss = !hiddenByAttr ? (canvasStyle?.minHeight ?? '') : ''
  const parsedCanvasMin = /^[\d.]+px$/u.test(canvasMinCss) ? parseFloat(canvasMinCss) : NaN
  const naturalCanvasMinH = cssCanvasHidden ? 0
    : Number.isFinite(parsedCanvasMin) && parsedCanvasMin >= 0 ? parsedCanvasMin
      : waveRect.height <= 220 ? 0 : Math.min(120, Math.floor(waveRect.height * 0.4))
  const listsEl = wave.querySelector('[data-dispatch-lists]')
  const listsStyle = listsEl && typeof window.getComputedStyle === 'function' ? window.getComputedStyle(listsEl) : undefined
  const borderTop = parseFloat(listsStyle?.borderTopWidth ?? '')
  const borderBottom = parseFloat(listsStyle?.borderBottomWidth ?? '')
  const listsBorder = (Number.isFinite(borderTop) ? borderTop : 1) + (Number.isFinite(borderBottom) ? borderBottom : 0)

  const listStyle = typeof window.getComputedStyle === 'function' ? window.getComputedStyle(list) : undefined
  const padTop = parseFloat(listStyle?.paddingTop ?? '')
  const padBottom = parseFloat(listStyle?.paddingBottom ?? '')
  const listPadY = (Number.isFinite(padTop) ? padTop : 4) + (Number.isFinite(padBottom) ? padBottom : 4)
  const heading = list.querySelector(':scope > h4')
  const headingMargin = heading && typeof window.getComputedStyle === 'function' ? parseFloat(window.getComputedStyle(heading).marginBottom) : 0
  const headingH = heading ? elementHeight(heading) + (Number.isFinite(headingMargin) ? headingMargin : 0) : 0
  const chromeH = listPadY + headingH

  const rows = [...list.querySelectorAll<HTMLElement>('[data-list-row]')]
  if (rows.length === 0) return null
  const rects = rows.map(row => row.getBoundingClientRect())
  if (rects.every(rect => rect.height <= 0)) return null

  const lines: { count: number; top: number; bottom: number }[] = []
  for (const rect of rects) {
    const last = lines.at(-1)
    if (last && Math.abs(rect.top - last.top) < 2) {
      last.count += 1
      last.bottom = Math.max(last.bottom, rect.bottom)
    } else {
      lines.push({ count: 1, top: rect.top, bottom: rect.bottom })
    }
  }
  let lastOpenIndex = -1
  for (let i = rows.length - 1; i >= 0; i--) {
    if (rows[i]!.querySelector('[aria-expanded="true"]') !== null) { lastOpenIndex = i; break }
  }
  const hasExpanded = lastOpenIndex >= 0
  const floor = hasExpanded ? lastOpenIndex + 1 : 0
  const allH = lines.at(-1)!.bottom - lines[0]!.top
  const moreEl = list.querySelector<HTMLElement>('[data-list-more]')
  const measuredMore = moreEl ? moreEl.getBoundingClientRect().height : 0
  const moreH = measuredMore > 0 ? measuredMore : 30

  // 提醒、按钮或已展开解读放不下时直接收起波形，避免底栏或按钮被裁掉，也给展开内容留出可滚动高度。
  const minListNeed = hasExpanded
    ? listsBorder + chromeH + Math.min(allH, 120)
    : listsBorder + chromeH + Math.min(allH, moreH)
  const budgetWithCanvas = waveRect.height - urgentH - naturalCanvasMinH - activityH - footH
  const hideCanvas = cssCanvasHidden || budgetWithCanvas + 0.5 < minListNeed

  const rawRemaining = Math.max(0, waveRect.height - urgentH - (hideCanvas ? 0 : naturalCanvasMinH) - activityH - footH)
  const capByShare = hideCanvas ? rawRemaining : Math.floor(waveRect.height * 0.45)
  const available = Math.min(capByShare, rawRemaining) - listsBorder

  if (currentLimit >= total && chromeH + allH <= available + 0.5) return { limit: total, hideCanvas }
  if (currentLimit < total && chromeH + allH + moreH <= available + 0.5) return { limit: Math.max(floor, currentLimit), hideCanvas }

  const prefixCounts: number[] = []
  let acc = 0
  for (const line of lines) { acc += line.count; prefixCounts.push(acc) }
  for (let k = lines.length; k >= 1; k--) {
    const count = prefixCounts[k - 1]!
    if (count >= total) continue
    const usedH = lines[k - 1]!.bottom - lines[0]!.top
    if (chromeH + usedH + moreH <= available + 0.5) return { limit: Math.max(floor, count), hideCanvas }
  }
  return { limit: floor, hideCanvas }
}

function ActivityFlow({ sessions, catalog, agents, ready, now, night, focusedAgent, runningState, waiting, issues, waitingMessages, resumeTasks, failedSessionIds, unlinked, filter, scope, onFocus, onOpenSession, onOpenCard, t }: {
  sessions: readonly MonitorSession[]
  catalog: readonly MonitorSession[]
  agents: readonly MonitorSession['agent'][]
  ready: boolean
  now: number
  night: boolean
  runningState: ReturnType<typeof runningActivity>
  focusedAgent: MonitorSession['agent'] | undefined
  /** 还在等使用者批准或回答的卡点。 */
  waiting: readonly StuckPoint[]
  /** 和「等你处理」菜单同一份清单，出错只认这里面的错误项。 */
  issues: ReturnType<typeof sessionIssues>
  waitingMessages: Parameters<typeof unfinishedSessions>[1]
  resumeTasks?: MonitorSnapshot['resumeTasks']
  failedSessionIds?: MonitorSnapshot['failedSessionIds']
  /** 是否把没关联到会话的中台请求算进「等你处理」：只有「全部」视图算。 */
  unlinked: boolean
  filter: MonitorBoardProps['filter']
  onFocus: MonitorBoardProps['onFocus']
  onOpenSession: MonitorBoardProps['onOpenSession']
  onOpenCard?: ((id: number) => void) | undefined
  /** 筛选和搜索的范围，变了的那一轮不冒尖峰。 */
  scope: string
  t: WorkbenchText
}) {
  const expandButton = useRef<HTMLButtonElement>(null)
  const closeButton = useRef<HTMLButtonElement>(null)
  const frameRef = useRef<HTMLDivElement>(null)
  const runningListRef = useRef<HTMLOListElement>(null)
  const restingListRef = useRef<HTMLElement>(null)
  const wasExpanded = useRef(false)
  const [expanded, setExpanded] = useState(false)
  const [layoutMetrics, setLayoutMetrics] = useState({ width: 0, height: 0, chrome: '0:0:0' })
  const [mutationTick, setMutationTick] = useState(0)
  const [fit, setFit] = useState<{ key: string; limit: number; hideCanvas: boolean } | null>(null)
  const rowHeightsRef = useRef(new WeakMap<Element, number>())
  const visible = useVisible()
  const foreground = useForeground()
  useLayoutEffect(() => {
    if (expanded) { wasExpanded.current = true; closeButton.current?.focus({ preventScroll: true }) }
    else if (wasExpanded.current) { wasExpanded.current = false; expandButton.current?.focus({ preventScroll: true }) }
  }, [expanded])
  useEffect(() => {
    if (!expanded) return
    const escape = (event: globalThis.KeyboardEvent) => { if (isEscape(event)) setExpanded(false) }
    window.addEventListener('keydown', escape)
    return () => window.removeEventListener('keydown', escape)
  }, [expanded])
  const [checkedAt, setCheckedAt] = useState(now)
  const at = Math.max(checkedAt, now)
  const counts = useMemo(() => mainSessionCounts(catalog), [catalog])
  const shownIds = useMemo(() => new Set(sessions.map(session => session.id)), [sessions])
  // 步数图只跟着已启用的助手和筛选变，不跟着搜索变：搜不到东西不等于没人干过活。
  const [eventActivity] = useState(createEventActivity)
  const { recent, count, fresh: arrivals, activity, next: boundaryAt, last } = useMemo(
    () => eventActivity(catalog, shownIds, filter, agents, at), [eventActivity, catalog, shownIds, filter, agents, at])
  useEffect(() => {
    if (!foreground) return
    let next = boundaryAt
    for (const session of sessions) {
      const boundary = 60 * MINUTE_MS + 1 - activityAge(session, at)
      if (boundary > 0) next = Math.min(next, at + boundary)
    }
    if (!Number.isFinite(next)) return
    const timer = setTimeout(() => setCheckedAt(Date.now()), Math.min(next - at, 2_147_483_647))
    return () => clearTimeout(timer)
  }, [foreground, boundaryAt, sessions, at])
  // 正在干活的只留已启用的助手，按启用顺序排，同一家里刚有动静的在前。
  const enabledRunning = runningState.items.filter(item => agents.includes(item.agent))
  const running = enabledRunning.filter(item => item.session ? shownIds.has(item.session.id) : unlinked || item.agent === filter)
    .sort((a, b) => agents.indexOf(a.agent) - agents.indexOf(b.agent) || (b.session?.activityAt ?? 0) - (a.session?.activityAt ?? 0))
  // 没人在干活时，波形下面列最近的会话，点一下就看它的对话；最近的步骤下面的事件栏已经写了。
  const rested = !running.length
  const failedKey = failedSessionIds?.length ? failedSessionIds.join('\u0000') : ''
  const failedSet = useMemo(() => failedKey ? new Set(failedKey.split('\u0000')) : undefined, [failedKey])
  const unfinishedKey = useMemo(() => {
    if (!rested) return ''
    const ids = unfinishedSessions(issues, waitingMessages, resumeTasks)
    return ids.size ? [...ids].sort().join('\u0000') : ''
  }, [rested, issues, waitingMessages, resumeTasks])
  const unfinished = useMemo(() => new Set(unfinishedKey ? unfinishedKey.split('\u0000') : []), [unfinishedKey])
  const children = useMemo(() => rested ? childWork(catalog, now, failedSet) : undefined, [rested, catalog, now, failedSet])
  const resting = useMemo(() => !rested ? [] : sessions.filter(isMainSession)
    .map(session => {
      const completion = finishedCompletion(session, unfinished, now, children!, failedSet)
      const at = completion ? completion.at : session.completion?.at ?? session.lastRecordedAt ?? session.startedAt
      return { session, at, done: !!completion }
    }).sort((a, b) => b.at - a.at).slice(0, RESTING_MAX), [rested, sessions, unfinished, now, children, failedSet])
  const errored = erroredSessions(issues, runningState.ids)
  const toEvent = ({ session, step }: RecordedEvent): DispatchEvent => ({
    key: `${session.id}\u0000${step.id}\u0000${step.status}\u0000${step.at}`, at: step.at, source: agents.indexOf(session.agent),
    // 命令原文不进画面：有说明写说明，没有就写在做哪类事；文件只留文件名，并和别处一样脱敏。
    text: stepLabel(step).slice(0, 36),
    status: step.status === 'error' ? 'error' : step.status === 'running' ? 'running' : 'done',
  })
  const fresh = arrivals.map(item => ({ ...toEvent(item), shown: shownIds.has(item.session.id) }))
  const loose = { codex: 0, antigravity: 0, claude: 0 }
  for (const item of enabledRunning) if (!item.session) loose[item.agent]++
  const titles = sessionTitles([...running.flatMap(item => item.session ?? []), ...resting.map(item => item.session), ...waiting.flatMap(point => point.session && shownIds.has(point.session.id) ? point.session : []),
    ...errored.flatMap(({ session }) => shownIds.has(session.id) ? session : [])], catalog, t)
  const model = dispatchModel({
    order: agents,
    names: { codex: t(agentKey('codex')), antigravity: t(agentKey('antigravity')), claude: t(agentKey('claude')) },
    catalog, counts, sessions, running: runningState.counts, loose, last, active: enabledRunning.length, focused: focusedAgent, scope, unlinked,
    title: session => titles.get(session.id)!.title, started: session => titles.get(session.id)!.started,
    errored,
    // 每条等待用卡片上同样的说法：原生的批准、选择、确认计划各是各的，其余是停下、回答、决定或确认。
    waiting: waiting.map(point => ({
      key: pointSortKey(point), session: point.session, at: point.at,
      label: point.kind === 'native' ? nativeLabels[point.native.kind] : point.kind === 'stopped' ? t('deck.stopped') : t(point.kind === 'request' ? (point.card?.kind === 'notice' ? 'deck.notice' : 'deck.ask') : 'deck.question'),
      ...(!point.session && { title: safeToolText(point.card?.title ?? point.text) }),
    })),
    eventCount: count, events: recent.map(toEvent), fresh,
  })
  const hasWaitNotice = model.sources.some(source => source.waiting) || !!model.unlinked
  const hasErrorNotice = model.sources.some(source => source.error)
  const urgentSig = `${hasWaitNotice ? 1 : 0}:${hasErrorNotice ? 1 : 0}`
  const hasActivity = count > 0
  useLayoutEffect(() => {
    const el = frameRef.current
    if (!el || typeof ResizeObserver !== 'function') return
    const heightOf = (selector: string) => {
      const node = el.querySelector(selector)
      if (!node) return 0
      if (typeof window.getComputedStyle === 'function' && window.getComputedStyle(node).display === 'none') return 0
      return Math.round(Math.max(0, node.getBoundingClientRect().height))
    }
    const measure = () => {
      const { width, height } = el.getBoundingClientRect()
      const chrome = `${heightOf('[data-dispatch-urgent]')}:${heightOf('[data-dispatch-activity]')}:${heightOf('[data-dispatch-foot]')}`
      setLayoutMetrics(current =>
        current.width === width && current.height === height && current.chrome === chrome
          ? current : { width, height, chrome })
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    for (const selector of ['[data-dispatch-urgent]', '[data-dispatch-activity]', '[data-dispatch-foot]']) {
      const node = el.querySelector(selector)
      if (node) observer.observe(node)
    }
    return () => observer.disconnect()
  }, [expanded, urgentSig, hasActivity])
  const listKind = running.length > 0 ? 'running' : resting.length > 0 ? 'resting' : 'none'
  const listTotal = listKind === 'running' ? running.length : listKind === 'resting' ? resting.length : 0
  const itemSig = listKind === 'running'
    ? running.map(item => `${item.session?.id ?? `p:${item.pid}`}:${item.session ? titles.get(item.session.id)?.title ?? '' : item.title ?? ''}`).join('\n')
    : resting.map(item => `${item.session.id}:${titles.get(item.session.id)?.title ?? ''}`).join('\n')
  const measureKey = `${listKind}|${itemSig}|${Math.round(layoutMetrics.width)}x${Math.round(layoutMetrics.height)}|${urgentSig}|${layoutMetrics.chrome}|${hasActivity ? 1 : 0}|${mutationTick}`
  const activeLimit = expanded || listTotal === 0 ? listTotal : (fit && fit.key === measureKey ? fit.limit : listTotal)
  const hideCanvas = !expanded && listTotal > 0 && fit?.key === measureKey && fit.hideCanvas
  useLayoutEffect(() => {
    const el = listKind === 'running' ? runningListRef.current : listKind === 'resting' ? restingListRef.current : null
    if (expanded || !el || typeof ResizeObserver !== 'function') return
    const targets = [...el.querySelectorAll<HTMLElement>('[data-list-row], [data-list-more]')]
    if (targets.length === 0) return
    for (const node of targets) {
      const h = Math.round(node.getBoundingClientRect().height)
      if (h > 0 && !rowHeightsRef.current.has(node)) rowHeightsRef.current.set(node, h)
    }
    const observer = new ResizeObserver(entries => {
      let changed = false
      for (const entry of entries) {
        const h = Math.round(entry.target.getBoundingClientRect().height)
        if (h <= 0) continue
        const prev = rowHeightsRef.current.get(entry.target)
        if (prev !== undefined && prev !== h) changed = true
        rowHeightsRef.current.set(entry.target, h)
      }
      if (changed) setMutationTick(n => n + 1)
    })
    for (const node of targets) observer.observe(node)
    return () => observer.disconnect()
  }, [expanded, listKind, itemSig, activeLimit])
  useEffect(() => {
    const el = listKind === 'running' ? runningListRef.current : listKind === 'resting' ? restingListRef.current : null
    if (expanded || !el || typeof MutationObserver !== 'function') return
    const observer = new MutationObserver(records => {
      const relevant = records.some(record =>
        record.type === 'attributes' || (record.target instanceof Element && record.target.closest('[data-list-row]') !== null))
      if (relevant) setMutationTick(n => n + 1)
    })
    observer.observe(el, { subtree: true, childList: true, attributes: true, attributeFilter: ['aria-expanded'] })
    return () => observer.disconnect()
  }, [expanded, listKind])
  useLayoutEffect(() => {
    if (expanded || listTotal === 0) return
    const wave = frameRef.current?.querySelector<HTMLElement>('[data-dispatch-wave]')
    const list = listKind === 'running' ? runningListRef.current : listKind === 'resting' ? restingListRef.current : null
    if (!wave || !list) return
    const measured = measureFittedList(wave, list, listTotal, activeLimit)
    if (measured === null) return
    setFit(current => current && current.key === measureKey && current.limit === measured.limit && current.hideCanvas === measured.hideCanvas
      ? current : { key: measureKey, ...measured })
  }, [expanded, listKind, listTotal, activeLimit, measureKey])
  const runningLimit = listKind === 'running' ? activeLimit : 0
  const shownRunning = running.slice(0, runningLimit)
  const hiddenRunning = running.length - shownRunning.length
  const restingLimit = listKind === 'resting' ? activeLimit : 0
  const shownResting = resting.slice(0, restingLimit)
  const hiddenResting = resting.length - shownResting.length
  const capped = !expanded && fit?.key === measureKey
  /** 红条指的那一次出错，点开和「不用处理」都按它来。 */
  const issueTime = (issue: (typeof issues)[number]['issue']) => issue.at > 0 && issue.timeRecorded !== false ? issue.at : null
  const findError = (notice: { sessionId?: string; targetKey?: string }) => {
    const errors = issues.filter(({ session, issue }) => issue.kind === 'error' && session.id === notice.sessionId)
    return errors.find(({ issue }) => (issue.id ?? issue.stepId ?? String(issue.at)) === notice.targetKey)
      ?? errors.sort((a, b) => compareLatestOrder({ at: issueTime(a.issue), key: a.issue.id ?? a.issue.stepId ?? '' }, { at: issueTime(b.issue), key: b.issue.id ?? b.issue.stepId ?? '' }))[0]
  }
  const selectNotice = (kind: 'wait' | 'error', notice: { sessionId?: string; targetKey?: string }) => {
    setExpanded(false)
    if (kind === 'wait') {
      const point = (notice.targetKey ? waiting.find(item => pointSortKey(item) === notice.targetKey || item.key === notice.targetKey) : undefined)
        ?? (notice.sessionId
          ? waiting.filter(item => item.session?.id === notice.sessionId).sort((a, b) => compareWaitingOrder({ at: a.at, key: pointSortKey(a) }, { at: b.at, key: pointSortKey(b) }))[0]
          : waiting.filter(item => !item.session && item.card).sort((a, b) => compareWaitingOrder({ at: a.at, key: pointSortKey(a) }, { at: b.at, key: pointSortKey(b) }))[0])
      if (point?.card) { onOpenCard?.(point.card.id); return }
      if (point?.kind === 'native') {
        const issueHit = issues.find(({ session, issue }) => issue.kind === 'approval' && session.id === point.session.id && issue.id === point.decisionId)
        const issue = issueHit?.issue ?? point.approval
        const session = issueHit?.session ?? point.session
        const step = issue ? (session.steps.find(candidate => candidate.id === issue.stepId) ?? issue.step) : undefined
        onFocus(issue ? { ...session, attention: issue } : session, step, undefined, undefined, { decisionId: point.decisionId })
        return
      }
      if (point?.session) {
        const card = point.decisionId ? { decisionId: point.decisionId } : undefined
        if (point.messageId) { onFocus(point.session, undefined, point.messageId, point.at ?? undefined, card); return }
        const issueHit = issues.find(({ session, issue }) => issue.kind === 'approval' && session.id === point.session!.id && (!point.decisionId || issue.id === point.decisionId))
        if (issueHit) {
          const step = issueHit.session.steps.find(candidate => candidate.id === issueHit.issue.stepId) ?? issueHit.issue.step
          const native = issueHit.issue.id ? { decisionId: issueHit.issue.id } : card
          onFocus({ ...issueHit.session, attention: issueHit.issue }, step, undefined, undefined, native)
          return
        }
        onFocus(point.session, undefined, undefined, point.at ?? undefined, card)
        return
      }
      if (!notice.sessionId) return
      const issueHit = issues.filter(({ session, issue }) => issue.kind === 'approval' && session.id === notice.sessionId)
        .sort((a, b) => compareWaitingOrder({ at: issueTime(a.issue), key: a.issue.id ?? '' }, { at: issueTime(b.issue), key: b.issue.id ?? '' }))[0]
      if (issueHit) {
        const step = issueHit.session.steps.find(candidate => candidate.id === issueHit.issue.stepId) ?? issueHit.issue.step
        const native = issueHit.issue.id ? { decisionId: issueHit.issue.id } : undefined
        onFocus({ ...issueHit.session, attention: issueHit.issue }, step, undefined, undefined, native)
        return
      }
      const target = catalog.find(item => item.id === notice.sessionId)
      if (target) onFocus(target)
      return
    }
    const errHit = findError(notice)
    if (errHit) {
      const step = errHit.session.steps.find(candidate => candidate.id === errHit.issue.stepId) ?? errHit.issue.step
      onFocus({ ...errHit.session, attention: errHit.issue }, step, undefined, undefined, undefined, true)
      return
    }
    const target = catalog.find(item => item.id === notice.sessionId)
    if (target) onFocus(target, undefined, undefined, undefined, undefined, true)
  }
  return <article className={`${css.chartCard} ${css.flowCard}`} data-monitor-region="activity" data-recorded-events={count}>
    <div className={css.cardHead}><h3 className={css.cardHeading}>调度中心</h3>
      <button ref={expandButton} type="button" className={css.opsExpand} aria-label="放大查看" title="放大查看" onClick={() => setExpanded(true)}><span aria-hidden="true">↗</span></button>
    </div>
    <div className={css.opsPreview}>
      <div ref={frameRef} className={expanded ? css.opsOverlay : css.opsFrame} data-window-drag-exclude={expanded ? '' : undefined} role={expanded ? 'dialog' : undefined} aria-label={expanded ? '调度中心放大视图' : undefined}>
        {expanded && <button ref={closeButton} type="button" className={css.opsClose} onClick={() => setExpanded(false)}>返回监控</button>}
        <DispatchWave model={model} activity={activity} detailed={expanded} hideCanvas={hideCanvas} night={night} visible={visible} foreground={foreground} ready={ready} onSelectNotice={selectNotice}
          onDismissError={notice => { const hit = findError(notice); if (hit) dismiss(failurePoint(hit.session, hit.issue)) }}>
          {running.length > 0 && <ol ref={runningListRef} className={css.eventLives} data-capped={capped ? '' : undefined} data-only-more={capped && shownRunning.length === 0 && hiddenRunning > 0 ? '' : undefined} aria-label={t('monitor.runningNow')}>{shownRunning.map(item => <RunningRow key={item.session?.id ?? item.pid} item={item}
            name={item.session && titles.get(item.session.id)} now={now} t={t} onFocus={(session, at) => { setExpanded(false); onFocus(session, undefined, undefined, at) }} />)}
            {hiddenRunning > 0 && <li className={css.eventMoreRow} data-list-more=""><button type="button" className={css.listMoreButton} onClick={() => setExpanded(true)}>{t(shownRunning.length === 0 ? 'monitor.viewSessions' : 'monitor.moreItems', { n: hiddenRunning })}</button></li>}
          </ol>}
          {resting.length > 0 && <section ref={restingListRef} className={css.resting} data-capped={capped ? '' : undefined} data-only-more={capped && shownResting.length === 0 && hiddenResting > 0 ? '' : undefined} aria-label={t('monitor.recentSessions')}><h4>{t('monitor.recentSessions')}</h4>
            <ol>{shownResting.map(({ session, at, done }) => <RestingRow key={session.id} session={session} name={titles.get(session.id)!} at={at} now={now} t={t}
              done={done}
              issue={waiting.some(point => point.session?.id === session.id) ? 'waiting' : errored.some(item => item.session.id === session.id) ? 'error' : undefined}
              onOpen={() => { setExpanded(false); onOpenSession(session) }} />)}
              {hiddenResting > 0 && <li className={css.eventMoreRow} data-list-more=""><button type="button" className={css.listMoreButton} onClick={() => setExpanded(true)}>{t(shownResting.length === 0 ? 'monitor.viewSessions' : 'monitor.moreItems', { n: hiddenResting })}</button></li>}
            </ol></section>}
        </DispatchWave>
      </div>
    </div>
  </article>
}

type ReadingAnchor = { id: string; offset: number }
type TrayOrigin = Pick<MonitorBoardProps, 'page' | 'filter'> & { query: string; monitorId: string | undefined; selectedPath: string | undefined }
type NativeCardFocus = { decisionId: string; openFailed?: true }
type ConversationFocus = Partial<NativeCardFocus> & {
  sequence: number
  sessionId: string
  stepId?: string
  messageId?: string
  /** 从「出错停下」或关注清单定位出错项时带上原因；对应步骤不在事件列表里时，事件栏据此给出明确说明。 */
  error?: string
  at: number
  /** 从会话清单或搜索打开整个会话，停在最新一条，不定位到某个时间。 */
  whole?: true
  originId: string | undefined
  originPosition?: ConversationRestore
  trayOrigin?: TrayOrigin
}
type ConversationRestore = { id: string; top: number; following: boolean; anchor?: ReadingAnchor }

function captureStreamAnchor(el: HTMLElement): ReadingAnchor | undefined {
  const top = el.getBoundingClientRect().top
  const item = [...el.querySelectorAll<HTMLElement>(':scope > [data-stream-id]')].find(node => node.getBoundingClientRect().bottom > top)
  return item?.dataset.streamId ? { id: item.dataset.streamId, offset: item.getBoundingClientRect().top - top } : undefined
}

function applyStreamAnchor(el: HTMLElement, saved: ReadingAnchor | undefined): boolean {
  if (!saved) return false
  const item = [...el.querySelectorAll<HTMLElement>(':scope > [data-stream-id]')].find(node => node.dataset.streamId === saved.id)
  if (!item) return false
  el.scrollTop += item.getBoundingClientRect().top - el.getBoundingClientRect().top - saved.offset
  return true
}

/** The scroll offset that shows the newest entry, which is the first one. */
const NEWEST_OFFSET = 0

function atNewest(el: HTMLElement): boolean {
  return el.scrollTop - NEWEST_OFFSET <= 1
}

/** 按消息时间倒序展示，工具组始终跟随日志里所属的那条消息。 */
function newestFirst(rows: ReturnType<typeof mergedOutput>) {
  const messages = new Map(rows.filter(row => row.entry.kind === 'message').map(row => [row.id, [row]]))
  const blocks = []
  for (const row of rows) {
    const owner = row.entry.kind === 'tools' && row.entry.ownerId !== undefined && messages.get(streamRowId(row.sessionId, row.entry.ownerId))
    if (owner) owner.push(row)
    else blocks.push(messages.get(row.id) ?? [row])
  }
  return blocks.reverse().flat()
}

function readingPosition(el: HTMLElement) {
  const following = atNewest(el)
  const anchor = following ? undefined : captureStreamAnchor(el)
  return { top: el.scrollTop, following, ...(anchor ? { anchor } : {}) }
}

function restoreReadingPosition(el: HTMLElement, position: Omit<ConversationRestore, 'id'> | undefined) {
  if (!position || position.following) el.scrollTop = NEWEST_OFFSET
  else if (!applyStreamAnchor(el, position.anchor)) el.scrollTop = position.top
}

function StreamCode({ text }: { text: string }) {
  return <pre className={css.streamCode}><code>{text}</code></pre>
}

const markdownLabels: MarkdownLabels = { code: { copyLabel: '复制', copiedLabel: '已复制' }, footnotes: '脚注' }

/** 对话正文。人写的提问和助手的回复走同一个 Markdown 渲染和同一套字体；human 只多保留手打的换行。 */
function StreamBody({ text, t, code, human, limit = 4000, folded }: { text: string; t: WorkbenchText; code?: boolean; human?: boolean; limit?: number
  /** 这是读者可以展开的收起状态，不是内容过长被截断。 */
  folded?: boolean }) {
  const end = text.length > limit && /[\uD800-\uDBFF]/u.test(text.charAt(limit - 1)) ? limit - 1 : limit
  return <>{code ? <StreamCode text={text.slice(0, end)} />
    : <div className={css.chatMarkdown} data-human={human ? '' : undefined}><MarkdownText text={text} previewLimit={end} labels={markdownLabels} variant="compact" readOnly /></div>}
  {text.length > end && !folded && <small className={css.chatNote}>{t('monitor.chatTruncated')}</small>}</>
}

function toolState(item: ToolActivity, t: WorkbenchText): string {
  const status = item.result?.status ?? item.call?.status
  return t(status === 'error' ? 'status.error' : status === 'done' ? 'status.done' : status === 'running' ? 'status.active' : item.result ? 'monitor.streamReturned' : 'monitor.streamAwaiting')
}

/** A tool label's target. A long path is shown by its file name; the whole path is the hover title. */
function ToolTarget({ call }: { call: ToolActivity['call'] }) {
  const { text, path, full } = toolSummary(call)
  if (!text && !full) return null
  return <> · {path && pathTail(text) !== text ? <span title={text} data-full-path={text}>{pathTail(text)}</span> : <span title={full ?? text}>{text}</span>}</>
}

function ToolItem({ item, t, focusSequence }: { item: ToolActivity; t: WorkbenchText; focusSequence: number | undefined }) {
  const [open, setOpen] = useState(false)
  useLayoutEffect(() => { if (focusSequence !== undefined) setOpen(true) }, [focusSequence])
  return <details className={css.toolItem} open={open} onToggle={event => setOpen(event.currentTarget.open)}
    data-focus-message={focusSequence !== undefined ? 'true' : undefined}>
    <summary onClick={(event) => { event.preventDefault(); setOpen(value => !value) }}>
      <span>{item.call?.toolName || item.result?.toolName || t('monitor.streamTool')}<ToolTarget call={item.call} /></span>
      <em data-error={item.result?.status === 'error' || item.call?.status === 'error' ? '' : undefined}>{toolState(item, t)}</em>
    </summary>
    {open && <div className={css.toolSides}>
      {item.call?.text && <div><p>{t('monitor.streamInput')}</p><StreamBody text={item.call.text} t={t} code /></div>}
      {item.result && <div><p>{t('monitor.streamResult')}</p><StreamBody text={item.result.text || t('monitor.streamNoBody')} t={t} code /></div>}
    </div>}
  </details>
}

/** Show an arriving entry whole again. */
function clearStreamEnter(row: HTMLElement) {
  row.removeAttribute('data-stream-enter')
  row.style.removeProperty('height')
  row.style.removeProperty('--stream-edge')
}

/** Arriving entries being unrolled, oldest first, with the full height each one had on arrival. */
type StreamReveal = { rows: readonly { el: HTMLElement; height: number }[]; duration: number; elapsed: number; startedAt?: number }

function paintStreamReveal(reveal: StreamReveal, progress: number) {
  const shown = revealHeights(reveal.rows.map(row => row.height), progress)
  for (const [index, { el, height }] of reveal.rows.entries()) {
    const px = shown[index]!
    if (px >= height) clearStreamEnter(el)
    else if (px <= 0) el.dataset.streamEnter = 'wait'
    else {
      el.dataset.streamEnter = ''
      el.style.height = px + 'px'
      el.style.setProperty('--stream-edge', Math.min(REVEAL_EDGE_PX, height - px) + 'px')
    }
  }
}

/** 「正在执行」出现在已经打开的对话里时落下来一次，之后只换步数。 */
function RunningMark({ enter, children }: { enter: boolean; children: ReactNode }) {
  const [entered] = useState(enter)
  return <span data-stream-running="" data-enter={entered ? '' : undefined} className={css.streamRunning}>
    <span className={css.streamRunningDot} aria-hidden="true" />{children}
  </span>
}

type RunHeadProps = {
  /** 不传表示只看一个会话，上面已经写了是哪个，这里改写助手名。 */
  title?: string | undefined
  /** 同一项目里有同名的会话时，写明这一个什么时候开始。名字截断时它也要写全。 */
  started?: string | undefined
  /** 正在执行时写到第几步。 */
  running?: string | undefined
  /** 刚开始执行，要落下来一次。只在出现的那一刻读，所以不参与“变没变”的比较。 */
  enter?: boolean | undefined
}
/** 一段对话开头的一行，先后固定：哪件事、哪个项目、哪家助手、在不在执行。名字太长就截断，鼠标停上去看全称。 */
function RunHead({ session, title, started, running, enter = false, t, children }: RunHeadProps & { session: MonitorSession; t: WorkbenchText; children?: ReactNode }) {
  const project = pathTail(projectPath(session.cwd)), agent = t(agentKey(session.agent))
  return <span className={css.runHead} data-agent={session.agent}>
    <i className={css.agentMark} aria-hidden="true" />
    <span className={css.runName}>
      {title !== undefined && <span className={css.runTitle}><strong data-title="" title={title}>{title}</strong>
        {started && <span className={css.startedAt} data-started="">{started}</span>}</span>}
      {project !== '' && project !== title && <span data-project="" title={project}>{project}</span>}
    </span>
    <span className={css.runAgent} data-source="">{agent}</span>
    {running && <RunningMark enter={enter}>{running}</RunningMark>}
    {children}
  </span>
}

/** 最新在上时，同一会话连着的几行算一段：段首留出间隔，段里第一行写标题。几个会话交错时，工具行也可能排在一段的最前面。 */
function streamRuns(ordered: ReturnType<typeof mergedOutput>, sessions: readonly MonitorSession[]) {
  const edges = new Map<string, StreamEdge>()
  /** 每个会话排在最上面的那一行，「正在执行」写在它的标题里。 */
  const heads = new Map<string, string>()
  const latest = new Map<string, string>()
  let top: string | undefined
  let session: string | undefined
  // 一轮里用户那条排在最下面，它下方的下一条消息就是更早的一轮。
  let asked = false
  for (const row of ordered) {
    if (row.sessionId !== session) { session = row.sessionId; asked = false; edges.set(row.id, 'run'); heads.set(row.sessionId, heads.get(row.sessionId) ?? row.id) }
    if (row.entry.kind !== 'message') continue
    if (messageNote(row.entry.message, sessions.find(item => item.id === row.sessionId)!.agent)?.body === '') continue
    top ??= row.id
    if (asked && !edges.has(row.id)) edges.set(row.id, 'turn')
    asked = row.entry.message.role === 'user'
    if (!latest.has(row.sessionId)) latest.set(row.sessionId, row.id)
  }
  return { edges, heads, latest, top }
}

type ToolGroupProps = Omit<RunHeadProps, 'title'> & {
  items: readonly ToolActivity[]
  t: WorkbenchText
  focus: ConversationFocus | undefined
  streamId: string
  /** Call ids of questions the owner has not answered. */
  flagged: boolean
  /** 这一行是某个会话一段连续内容的第一行时，写出是哪个会话。 */
  from?: MonitorSession | undefined
  title?: string | undefined
}
/** 一行上方的分界：run 是换了会话，turn 是同一会话里更早的一轮。 */
type StreamEdge = 'run' | 'turn' | undefined

/** Grouping rebuilds the item list on every read; the records inside keep their identity. */
function sameToolGroup(before: ToolGroupProps, after: ToolGroupProps): boolean {
  return before.t === after.t && before.focus === after.focus && before.streamId === after.streamId && before.flagged === after.flagged &&
    before.title === after.title && before.started === after.started && before.running === after.running && before.from?.id === after.from?.id && before.from?.cwd === after.from?.cwd &&
    before.items.length === after.items.length &&
    before.items.every((item, index) => item.call === after.items[index]!.call && item.result === after.items[index]!.result)
}

const ToolGroup = memo(function ToolGroup({ items, t, focus, streamId, flagged, from, title, started, running, enter }: ToolGroupProps) {
  const group = useRef<HTMLDetailsElement>(null)
  useLayoutEffect(() => {
    const target = group.current?.querySelector<HTMLDetailsElement>('[data-focus-message="true"]')
    if (target && group.current) { group.current.open = true; target.open = true }
  }, [focus?.sequence])
  const failed = (item: ToolActivity) => item.result?.status === 'error' || item.call?.status === 'error'
  const failures = items.filter(failed).length
  const state = items.some(item => (item.result?.status ?? item.call?.status) === 'running') ? 'status.active'
    : items.some(item => !item.result && !failed(item) && item.call?.status !== 'done') ? 'monitor.streamAwaiting' : 'monitor.streamReturned'
  const at = toolsAt(items)
  return <details className={css.toolGroup} ref={group} data-stream-id={streamId} data-edge={from ? 'run' : undefined}>
    <summary>{from && <RunHead session={from} title={title} started={started} running={running} enter={enter} t={t}><time>{at === null ? t('monitor.timeMissing') : messageClock(at, t)}</time></RunHead>}<span className={css.toolGroupTitle}>{t('monitor.streamSteps', { count: items.length })} · {failures > 0
      ? <b data-error="">{t('monitor.streamFailed', { count: failures })}</b> : t(state)}</span>
      {flagged && <b className={css.stuckFlag}>▲ 等你处理</b>}
    </summary>
    <div className={css.toolGroupBody}>{items.map((item, index) =>
      <ToolItem key={item.call?.id ?? item.result?.id ?? index} item={item} t={t}
        focusSequence={focus?.messageId && (item.call?.id === focus.messageId || item.result?.id === focus.messageId)
          ? focus.sequence : undefined} />)}</div>
  </details>
}, sameToolGroup)

const noteLabels = { continued: 'monitor.chatContinued', system: 'monitor.chatInjected', notification: 'monitor.chatNotification',
  memory: 'monitor.chatMemory', receipt: 'monitor.chatReceipt', handoff: 'monitor.chatHandoff', attached: 'monitor.chatAttached' } as const
/** 监控台加在他的话前面的，收起来以后也放在前面。 */
const isLead = (note: FoldedNote) => note.kind === 'handoff' || note.kind === 'attached'

/** 交接里实际交代了几条：不算开头的说明和结尾的记录位置，也不算和它放在一起的额度提醒、立项要求。 */
const handoffItems = (text: string) => text.slice(text.indexOf('这是同一个群'), text.lastIndexOf('\n完整群记录在 ')).split('\n').filter(line => line.trim()).length - 1

/** 注入内容只占一行，点开才看原文。 */
function InjectedNote({ note, t }: { note: FoldedNote; t: WorkbenchText }) {
  const [open, setOpen] = useState(false)
  return <details className={css.chatInjected} open={open} onToggle={event => setOpen(event.currentTarget.open)}>
    <summary onClick={(event) => { event.preventDefault(); setOpen(value => !value) }}>{t(noteLabels[note.kind], { count: handoffItems(note.injected) })}</summary>
    {open && <StreamCode text={note.injected} />}
  </details>
}

const injectedNotes = new WeakMap<MonitorMessage, Injected | undefined>()

function messageNote(message: MonitorMessage, agent: MonitorSession['agent']) {
  if (message.role === 'tool' || (message.role === 'assistant' && agent === 'claude')) return
  if (!injectedNotes.has(message)) {
    let note: Injected | undefined
    if (message.notificationOffset !== undefined) note = { kind: 'notification', body: '', injected: message.text }
    else if (message.role === 'user') note = splitInjected(message.text, agent)
    else if (agent === 'codex') note = splitCodexReply(outputBody(message))
    else note = splitInjected(outputBody(message), 'antigravity-model')
    injectedNotes.set(message, note)
  }
  return injectedNotes.get(message)
}

const ChatMessage = memo(function ChatMessage({ message, session, rowId, waiting, focused, t, title, started, running, enter, edge, live, isAnchor }: RunHeadProps & {
  message: MonitorMessage; session: MonitorSession; rowId: string; waiting: boolean; focused: boolean; t: WorkbenchText
  /** 一段里第一条消息写标题行，同一会话接着的消息只写时间。 */
  edge: StreamEdge
  /** 对话区最顶上的一条，或正在运行的会话最新的一条：保持完整。 */
  live: boolean; isAnchor: (id: string) => boolean
}) {
  const [expanded, setExpanded] = useState<boolean>()
  const user = message.role === 'user'
  const note = messageNote(message, session.agent)
  const text = note?.body ?? outputBody(message)
  const cut = foldAt(text)
  const defaultOpen = cut === undefined ? undefined : focused ? 'focused' : waiting ? 'waiting' : live ? 'live' : undefined
  const [previousDefault, setPreviousDefault] = useState(defaultOpen)
  if (previousDefault !== defaultOpen) {
    setPreviousDefault(defaultOpen)
    if (defaultOpen && expanded === false) setExpanded(undefined)
    // 新消息到达时，读者正在翻看的原文要保留到手动收起。
    if (!defaultOpen && expanded === undefined && isAnchor(rowId)) setExpanded(true)
  }
  const folded = cut !== undefined && !(expanded ?? defaultOpen)
  const time = message.at === null ? t('monitor.timeMissing') : messageClock(message.at, t)
  return <article className={css.chatMessage} data-stream-id={rowId} data-role={message.role} data-edge={edge}
    data-injected={note && text === '' ? note.kind : undefined} data-focus-message={focused ? 'true' : undefined}>
    <header>{edge === 'run' && <RunHead session={session} title={title} started={started} running={running} enter={enter} t={t} />}
      {user && text !== '' && <strong className={css.chatWho}>{t('monitor.chatUser')}</strong>}
      <time>{time}</time>
      {waiting && <b className={css.stuckFlag}>▲ 等你处理</b>}</header>
    {note && isLead(note) && <InjectedNote note={note} t={t} />}
    {note?.additional?.filter(isLead).map((part, index) => <InjectedNote key={'h' + index} note={part} t={t} />)}
    {text !== '' && <StreamBody text={text} t={t} human={user} limit={folded ? cut : Infinity} folded={folded} />}
    {cut !== undefined && <button type="button" className={css.stuckLink} aria-expanded={!folded} onClick={() => setExpanded(folded)}>
      {t(folded ? 'monitor.expandQuestion' : 'monitor.collapseQuestion')}
    </button>}
    {note?.injected && !isLead(note) && <InjectedNote note={note} t={t} />}
    {note?.additional?.filter(part => !isLead(part)).map((part, index) => <InjectedNote key={index} note={part} t={t} />)}
  </article>
}, (a, b) => a.message === b.message && a.session.id === b.session.id && a.session.cwd === b.session.cwd && a.session.agent === b.session.agent
  && a.rowId === b.rowId && a.t === b.t && a.waiting === b.waiting && a.focused === b.focused && a.title === b.title && a.started === b.started && a.running === b.running && a.edge === b.edge && a.live === b.live && a.isAnchor === b.isAnchor)

const receiptBindingsKey = 'dsh-monitor-autoloop-bindings'

/** 保存卡号和内容摘要，使窗口重新打开后也不能把旧回执改绑到新卡。 */
function readReceiptBindings(): Map<string, string | null> {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(receiptBindingsKey) ?? '{}')
    if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
      return new Map(Object.entries(stored).filter((pair): pair is [string, string | null] => pair[1] === null || typeof pair[1] === 'string'))
    }
  } catch { /* 本地存储不可用时，仍保留窗口内的绑定。 */ }
  return new Map()
}

function useSessionRequests({ allSessions, conversations, autoloop }:
  Pick<MonitorBoardProps, 'allSessions' | 'conversations' | 'autoloop'>) {
  const [bindings] = useState(readReceiptBindings)
  const [services] = useState(() => new Map<string, string>())
  const result = useMemo(() => sessionRequests(allSessions, conversations ?? {}, autoloop?.cards ?? [], bindings,
    autoloop?.retiredByOrigin, services, autoloop?.onlineService), [allSessions, conversations, autoloop?.cards, autoloop?.retiredByOrigin, autoloop?.onlineService, bindings, services])
  useLayoutEffect(() => {
    for (const [card, owner] of result.owners) if (owner) services.set(owner.origin, card.serviceId)
    if (!result.newBindings.size && !result.closedBindings.length) return
    for (const key of result.closedBindings) bindings.delete(key)
    for (const [origin, identity] of result.newBindings) bindings.set(origin, identity)
    try { localStorage.setItem(receiptBindingsKey, JSON.stringify(Object.fromEntries(bindings))) } catch { /* 保留内存绑定。 */ }
  }, [result, bindings, services])
  return result
}

type Reading = {
  positions: Map<string, Omit<ConversationRestore, 'id'>>
  unseen: Map<string, number>
  paused: Map<string, Map<string, ReturnType<typeof streamIdentities>>>
  /** 「全部」停在最上面时，最后一次列出的范围；往下翻着看时照它留。 */
  timeline?: { since: number; held: Set<string>; sessions: Set<string> }
}
function ConversationPanel({ available, onHold, runningState, catalog, shown, unlisted, opening, filter, conversations, focus, onClearFocus, onOpenDetail, onOpenSession, onOpenSettings, restore, onRestored, onFilter, t, now, agents,
  autoloop, chat, openSession, processes, reading, points, resume, noAssistants, notice }: Pick<MonitorBoardProps, 'onHold' | 'runningState' | 'catalog' | 'shown' | 'unlisted' | 'opening' | 'filter' | 'conversations' | 'focus' | 'onClearFocus' | 'onOpenDetail' | 'onOpenSession' | 'onOpenSettings' | 'restore' | 'onRestored' | 'onFilter' | 't' | 'now' | 'agents' | 'autoloop' | 'chat' | 'openSession' | 'processes' | 'noAssistants'> & {
  available: ReadonlySet<string>; reading: Reading; points: readonly StuckPoint[]; resume: ReturnType<typeof useResume>; notice?: ReactNode
}) {
  const selectedId = focus ? focus.sessionId : filter
  const visible = useMemo(() => focus ? catalog.filter(s => s.id === focus.sessionId) : shown, [catalog, shown, focus])
  const views = useMemo(() => visible.flatMap(s => conversations?.[s.id] ?? []), [visible, conversations])
  const merged = useMemo(() => mergedOutput(views), [views])
  /** 「全部」只看最近半小时说的话。往下翻着看时起点停住，正在看的内容不会因为到点而消失。 */
  const timeline = !focus && filter === 'all'
  const [following, setFollowing] = useState(true)
  /** 看的是「全部」这条线自己停在哪，点进某个会话再回来不算回到顶部。 */
  const trailing = reading.positions.get('all')?.following ?? true
  const since = trailing || !reading.timeline ? Date.now() - RECENT_CHAT_MS : reading.timeline.since
  const latest = timeline ? recentOutput(merged, since, trailing ? undefined : reading.timeline?.held) : merged
  // 时间一直在走，留下的还是那几条时沿用上一份，免得整栏重画。
  const entries = useMemo(() => latest, [merged, timeline, latest[0]?.id, latest.length])
  useLayoutEffect(() => {
    if (timeline && trailing) reading.timeline = { since, held: new Set(entries.map(row => row.id)), sessions: new Set(entries.map(row => row.sessionId)) }
  }, [timeline, trailing, entries])
  // 只看一家时也一样：往下翻着看，列出的会话就先不退。
  const holding = !(reading.positions.get(filter)?.following ?? true)
  useEffect(() => { onHold(holding) }, [holding, onHold])
  const [, setExpired] = useState(0)
  const foreground = useForeground()
  const due = timeline && trailing && entries[0] && entries[0].order > since ? entries[0].order + RECENT_CHAT_MS : Infinity
  useEffect(() => {
    if (!foreground || !Number.isFinite(due)) return
    // 没有新消息时也按点退出；几条挨得近的一起退。
    const timer = setTimeout(() => setExpired(Date.now()), Math.max(0, due - Date.now()) + 1_000)
    return () => clearTimeout(timer)
  }, [due, foreground])
  const ordered = useMemo(() => newestFirst(entries), [entries])
  const waiting = points.filter(point => isWaiting(point, resume, autoloop))
  const waitingMessages = new Set<string>()
  const waitingCalls = new Set<string>()
  for (const point of waiting) {
    if (!point.session) continue
    if (point.messageId) waitingMessages.add(streamRowId(point.session.id, point.messageId))
    if (point.callId) waitingCalls.add(streamRowId(point.session.id, point.callId))
  }
  const current = focus && visible[0]
  const activeConversation = current && conversations?.[current.id]
  const messages = activeConversation?.messages
  const loaded = selectedId
  const known = useRef<{ sessionId: string; identities: Map<string, ReturnType<typeof streamIdentities>>; animated: boolean }>()
  const selectedReadError = views.some(view => view.error)
  // 没关联到会话的进程只在事件区列出，这里不重复。
  const running = runningState.items.filter((item): item is Extract<RunningItem, { session: MonitorSession }> =>
    item.session !== undefined && (focus ? item.session.id === focus.sessionId : filter === 'all' || item.agent === filter))
  const runs = useMemo(() => streamRuns(ordered, visible), [ordered, visible])
  /** 在跑、但下面没有它的消息，只能在最上面单独写一行的会话。 */
  const silent = running.filter(item => !runs.heads.has(item.session.id))
  /** 同一项目常有几个会话同时在跑，交错时光写项目名分不清。 */
  const titles = useMemo(() => sessionTitles([...visible, ...running.map(item => item.session)], catalog, t), [visible, running.map(item => item.session.id).join('\n'), catalog, t])
  const runningLabel = (session: MonitorSession) => {
    const step = runningToolStep(session)
    return step === undefined ? t('monitor.executing') : t('monitor.streamRunning', { step })
  }
  /** 上一次画出来时在跑的会话。接着跑的换到新的一行时不再落一次。 */
  const ran = useRef<ReadonlySet<string>>(new Set())
  useLayoutEffect(() => { ran.current = new Set(running.map(item => item.session.id)) })
  const starting = (id: string) => animated && known.current?.sessionId === loaded && !ran.current.has(id)
  const nameOf = (id: string) => focus?.whole ? {} : { title: titles.get(id)?.long, started: titles.get(id)?.started }
  const headOf = (id: string, session: MonitorSession) => {
    const live = runs.heads.get(session.id) === id ? running.find(item => item.session.id === session.id)?.session : undefined
    return { ...nameOf(session.id), running: live && runningLabel(live), enter: !!live && starting(session.id) }
  }
  const viewport = useRef<HTMLDivElement>(null)
  const positions = reading.positions
  const isAnchor = useCallback((id: string) => {
    const anchor = positions.get(selectedId)?.anchor
    return anchor?.id === id && anchor.offset <= 0
  }, [positions, selectedId])
  const followingRef = useRef(true)
  /** Entries that arrived while the reader was away from the newest end. */
  const [unseen, setUnseen] = useState(0)
  const reduced = useReducedMotion()
  /** A smooth return to the newest end is under way; its scroll events are not the reader leaving. */
  const gliding = useRef(false)
  /** Arriving entries that are still unrolling. */
  const reveal = useRef<StreamReveal>()
  /** The pending animation frame and the time of the one before it. */
  const frame = useRef<number>()
  const frameAt = useRef<number>()
  const animated = !reduced && typeof window.requestAnimationFrame === 'function'
  /** Where the glide last put the view. Anywhere else, short of the newest end, the reader put it. */
  const wrote = useRef<number>()
  const movedByReader = useRef((el: HTMLElement) =>
    wrote.current !== undefined && Math.abs(el.scrollTop - wrote.current) > 1 && !atNewest(el)).current
  /** Record where the reader is now. Called when the view moved without a scroll the reader made. */
  const settle = useRef(() => {})
  const finishReveal = useRef(() => {
    const active = reveal.current
    reveal.current = undefined
    for (const row of active?.rows ?? []) clearStreamEnter(row.el)
  }).current
  /** One loop moves both: the arriving entries unroll at the newest end, and a return glides up to it. */
  const step = useRef((now: number) => {
    frame.current = undefined
    const el = viewport.current
    if (!foregroundSnapshot() || !el) { finishReveal(); reveal.current = undefined; gliding.current = false; frameAt.current = undefined; return }
    // A late frame moves no further than a slow one, so a stall resumes where it stopped and nothing leaps.
    const elapsed = Math.min(50, Math.max(0, now - (frameAt.current ?? now)))
    frameAt.current = now
    // The reader moved the view since the last frame, by a scrollbar or any other way: it is theirs now.
    if (gliding.current && movedByReader(el)) { gliding.current = false; settle.current() }
    const active = reveal.current
    if (active) {
      active.elapsed += elapsed
      active.startedAt ??= now
      // Where frames are rare, the rest shows whole once the time it was given has really passed.
      if (active.elapsed >= active.duration || now - active.startedAt >= active.duration) finishReveal()
      else paintStreamReveal(active, active.elapsed / active.duration)
    }
    const gap = el.scrollTop - NEWEST_OFFSET
    if (gliding.current) {
      el.scrollTop -= followStep(gap, elapsed)
      wrote.current = el.scrollTop
      if (gap <= 1) { gliding.current = false; settle.current() }
    } else if (active && followingRef.current && gap > 0) el.scrollTop = NEWEST_OFFSET
    if (reveal.current || gliding.current) frame.current = window.requestAnimationFrame(step)
    else frameAt.current = undefined
  }).current
  const run = () => { if (animated && foregroundSnapshot()) frame.current ??= window.requestAnimationFrame(step) }
  useLayoutEffect(() => () => {
    gliding.current = false
    frameAt.current = undefined
    if (frame.current !== undefined) window.cancelAnimationFrame(frame.current)
    frame.current = undefined
  }, [animated])
  const glide = (el: HTMLElement) => {
    if (!animated) { el.scrollTop = NEWEST_OFFSET; return }
    gliding.current = true
    wrote.current = el.scrollTop
    run()
  }
  const setFollow = (value: boolean) => {
    if (value && selectedId && views.length && viewport.current && atNewest(viewport.current)) {
      reading.paused.delete(selectedId)
      reading.unseen.delete(selectedId)
      setUnseen(0)
    }
    if (!value && selectedId && known.current?.sessionId === selectedId) reading.paused.set(selectedId, known.current.identities)
    if (followingRef.current === value) return
    followingRef.current = value; setFollowing(value)
  }
  const restoring = restore?.id === selectedId ? restore : undefined
  useLayoutEffect(() => {
    setUnseen(reading.unseen.get(selectedId ?? '') ?? 0)
    gliding.current = false
  }, [selectedId])
  useLayoutEffect(() => {
    const el = viewport.current
    if (!el || !selectedId || restoring) return
    const position = positions.get(selectedId)
    setFollow(position?.following ?? true)
    // A glide already under way keeps heading for the newest end.
    if (gliding.current && animated) { run(); return }
    gliding.current = false
    // New entries land above the reader. The row being read is put back where it was.
    if (views.length) restoreReadingPosition(el, position)
  }, [views, selectedId, restoring, running.length, animated])
  const timed = useMemo(() => focus
    ? messages?.filter((message): message is typeof message & { at: number } => message.at !== null) ?? [] : [], [focus, messages])
  const noTime = focus && (!Number.isFinite(focus.at) || focus.at <= 0)
  const outside = focus && activeConversation?.limited && (!timed[0] || focus.at < timed[0].at)
  const exact = focus?.messageId ? messages?.find(message => message.id === focus.messageId) : undefined
  const user = focus && !focus.messageId && !outside && !noTime ? timed.findLast(message => message.role === 'user' && message.at <= focus.at) : undefined
  const focusedNotification = (exact ?? user)?.notificationOffset
  const nextUser = focus && !noTime ? timed.find(message => message.role === 'user' && message.at > focus.at) : undefined
  const assistant = focus && !focus.messageId && !outside && !noTime ? timed.find(message => message.role === 'assistant' && message.at >= focus.at && (!nextUser || message.at < nextUser.at)) : undefined
  const positioned = useRef<ConversationFocus | undefined>()
  useLayoutEffect(() => {
    const el = viewport.current
    if (!focus?.whole || !activeConversation || !el || positioned.current === focus) return
    // 打开整个会话时总从最新一条看起，不回到上次读的位置。
    positioned.current = focus
    gliding.current = false
    finishReveal()
    el.scrollTop = 0
    positions.delete(focus.sessionId)
    setFollow(true)
  }, [focus, activeConversation])
  useLayoutEffect(() => {
    if (!focus || focus.whole || !activeConversation || (!exact && (outside || noTime)) || positioned.current === focus) return
    const el = viewport.current
    const first = el?.querySelector('[data-focus-message="true"]')
    if (el && first && typeof first.scrollIntoView === 'function') {
      gliding.current = false
      finishReveal()
      first.scrollIntoView({ block: 'start' })
      positioned.current = focus
      const position = readingPosition(el)
      positions.set(focus.sessionId, position)
      setFollow(position.following)
    }
  }, [focus, activeConversation, outside, noTime, exact])
  useLayoutEffect(() => {
    if (!restoring || !views.length || !viewport.current) return
    gliding.current = false
    viewport.current.scrollTop = restoring.top
    restoreReadingPosition(viewport.current, restoring)
    positions.set(restoring.id, restoring)
    setFollow(restoring.following)
    onRestored()
  }, [restoring, views, onRestored])
  useLayoutEffect(() => finishReveal, [loaded, animated])
  useLayoutEffect(() => {
    if (!views.length) { known.current = undefined; return }
    const previous = known.current
    const continuing = previous?.sessionId === loaded
    const baseline = continuing ? previous.identities : reading.paused.get(loaded)
    // 刚从别的会话返回时，有的会话还没重新读到，先留着它上次的记录，读到后才数得出新来几条。
    const identities = new Map(baseline)
    for (const id of identities.keys()) if (!available.has(id)) identities.delete(id)
    const arrival = { count: 0, fadeIds: [] as string[] }
    for (const view of views) {
      const rowIds = new Set(entries.filter(row => row.sessionId === view.sessionId).map(row => streamId(row.entry)))
      const added = streamArrival(view.messages, rowIds, baseline?.get(view.sessionId))
      identities.set(view.sessionId, streamIdentities(view.messages))
      arrival.count += added.count
      arrival.fadeIds.push(...added.fadeIds.map(id => streamRowId(view.sessionId, id)))
    }
    if (arrival.count > 8) arrival.fadeIds = []
    known.current = { sessionId: loaded, identities, animated }
    const el = viewport.current
    if (!el || !arrival.count) return
    // What was still unrolling is shown whole before anything newer starts.
    finishReveal()
    if (!followingRef.current) {
      reading.paused.set(loaded, known.current.identities)
      const count = (reading.unseen.get(loaded) ?? 0) + arrival.count
      reading.unseen.set(loaded, count)
      setUnseen(count)
      return
    }
    // Only what arrives under a reader at the newest end unrolls. Everything else is simply there.
    // A hidden window draws no frames; what arrives then is whole when the reader comes back.
    if (continuing && previous.animated && animated && !document.hidden && arrival.fadeIds.length) {
      // Arrivals sit at the newest end, which is the top. They unroll oldest first, pushing older entries down.
      const pending = new Set(arrival.fadeIds)
      const found = new Map<string, HTMLElement>()
      for (let row = el.firstElementChild; row && pending.size; row = row.nextElementSibling) {
        if (row instanceof HTMLElement && row.dataset.streamId !== undefined && pending.delete(row.dataset.streamId)) found.set(row.dataset.streamId, row)
      }
      const measured = entries.flatMap(row => found.get(row.id) ?? []).map(row => ({ el: row, height: row.offsetHeight })).filter(row => row.height > 0)
      const total = measured.reduce((sum, row) => sum + row.height, 0)
      if (total > 0) {
        reveal.current = { rows: measured, duration: revealDuration(total), elapsed: 0 }
        paintStreamReveal(reveal.current, 0)
        run()
      }
    }
  }, [views, entries, loaded, animated, available])
  /** Watches the height of every entry on screen. */
  const rowSizes = useRef<ResizeObserver>()
  /** Save where the reader is. Away from the newest end, what is still unrolling above shows whole and the row being read stays put. */
  const record = (el: HTMLElement, id: string) => {
    let position = readingPosition(el)
    if (!position.following && reveal.current) {
      finishReveal()
      if (applyStreamAnchor(el, position.anchor)) position = { ...position, top: el.scrollTop }
    }
    positions.set(id, position)
    setFollow(position.following)
  }
  settle.current = () => {
    const el = viewport.current
    if (!el || !selectedId || !views.length || restoring) return
    record(el, selectedId)
  }
  useEffect(() => {
    const el = viewport.current
    if (!el) return
    // Let the reader stay on the opened question or tool record when its height changes.
    let opening: ReturnType<typeof setTimeout> | undefined
    const toggled = () => { clearTimeout(opening); opening = undefined; if (!gliding.current) settle.current() }
    const pressed = (event: Event) => {
      if (!(event.target instanceof Element)) return
      const control = event.target.closest('summary, button[aria-expanded]')
      if (!control) return
      clearTimeout(opening)
      opening = control.tagName === 'BUTTON' ? setTimeout(toggled, 0) : setTimeout(() => { opening = undefined }, 400)
    }
    el.addEventListener('toggle', toggled, true)
    el.addEventListener('click', pressed, true)
    // Cards and stream entries can change height after rendering.
    // The newest entry stays in view while it is followed, except while the reader is opening a record.
    const pin = () => { if (followingRef.current && !gliding.current && opening === undefined) el.scrollTop = NEWEST_OFFSET }
    const resized = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(pin)
    resized?.observe(el)
    rowSizes.current = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(pin)
    return () => {
      clearTimeout(opening)
      el.removeEventListener('toggle', toggled, true); el.removeEventListener('click', pressed, true)
      resized?.disconnect(); rowSizes.current?.disconnect(); rowSizes.current = undefined
    }
  }, [])
  useEffect(() => {
    const sizes = rowSizes.current
    if (!sizes || !viewport.current) return
    sizes.disconnect()
    for (const row of viewport.current.children) sizes.observe(row)
  }, [entries, running.length, loaded])
  const takeOver = (el: HTMLElement) => {
    if (!gliding.current || !selectedId) return
    gliding.current = false
    record(el, selectedId)
  }
  const empty = !entries.length && !silent.length
  const latestSession = useMemo(() => {
    if (!empty || focus || filter !== 'all') return undefined
    return catalog.filter(isMainSession)
      .sort((a, b) => (b.lastRecordedAt ?? b.startedAt) - (a.lastRecordedAt ?? a.startedAt))[0]
  }, [empty, focus, filter, catalog])
  return <section className={css.conversation} data-monitor-region="conversation">
    <div className={css.chatHead}>
      <h3 className={css.cardHeading}>{t('monitor.chat')}</h3>
      <SourceStatusBar runningState={runningState} agents={agents} filter={filter} onSelect={onFilter} t={t} waiting={waiting} />
    </div>
    {notice}
    <StuckDeck nativeFocus={focus} openSession={openSession} processes={processes} points={focus ? points.filter(point => point.session?.id === focus.sessionId) : points} resume={resume} chat={chat} hub={autoloop} filter={filter} t={t} now={now} showAll={() => onFilter('all')} />
    {opening && <div className={css.focusNote}><span role="status">{t(opening.missing ? 'monitor.openingMissing' : 'monitor.opening')}</span>
      <button type="button" onClick={opening.onStop}>{t(opening.missing ? 'monitor.returnToOrigin' : 'monitor.openingStop')}</button></div>}
    {focus && <div className={css.focusNote}><span title={focus.whole && current ? longName(current, catalog) : undefined}>{!activeConversation ? t(selectedReadError ? 'monitor.chatError' : 'monitor.chatLoading') : focus.whole ? t('monitor.focusSession', { title: displayName(current!, catalog) }) : focus.messageId && !exact ? t('monitor.focusOutside') : exact ? t('monitor.focused') : outside ? t('monitor.focusOutside') : t(noTime || timed.length === 0 ? 'monitor.focusNoTime' : 'monitor.focused')}</span>{focus.whole && current && <button type="button" onClick={() => onOpenDetail(current)}>{t('monitor.sessionDetail')}</button>}<button type="button" onClick={onClearFocus}>{t(focus.trayOrigin ? 'monitor.returnToOrigin' : 'monitor.returnAll')}</button></div>}
    {selectedReadError && entries.length > 0 && <p className={css.chatNote} role="status">{t('monitor.chatStale')}</p>}
    {!following && <button type="button" className={css.chatLatest} onClick={() => {
      const el = viewport.current
      if (!el || !selectedId) return
      glide(el)
      if (atNewest(el)) {
        gliding.current = false
        positions.set(selectedId, readingPosition(el))
        setFollow(true)
      }
    }}>{unseen > 0 ? t('monitor.chatUnseen', { count: unseen }) : t('monitor.chatLatest')} ↑</button>}
    <div className={css.chatViewport} ref={viewport} role="log" tabIndex={0} aria-label={t('monitor.chat')} data-empty={empty ? '' : undefined}
      onWheel={event => { if (event.deltaY && !event.ctrlKey) takeOver(event.currentTarget) }}
      onTouchMove={event => takeOver(event.currentTarget)}
      onPointerDown={event => {
        const el = event.currentTarget
        if (!gliding.current || event.target !== el || event.button !== 0) return
        const left = el.getBoundingClientRect().left + el.clientLeft
        if (event.clientX < left || event.clientX >= left + el.clientWidth) takeOver(el)
      }}
      onKeyDown={event => {
        if (event.defaultPrevented || event.altKey || !['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', 'Home', 'End', ' '].includes(event.key)) return
        const target = event.target
        if (target instanceof HTMLElement && (target.isContentEditable || target.closest('input,textarea,select') || (event.key === ' ' && target.closest('button,summary')))) return
        takeOver(event.currentTarget)
      }}
      onScroll={(event) => {
        const el = event.currentTarget
        if (gliding.current && !movedByReader(el) && !atNewest(el)) return
        // A return that has reached the newest end stops exactly on it.
        if (gliding.current && atNewest(el)) el.scrollTop = NEWEST_OFFSET
        gliding.current = false
        if (!views.length || !selectedId || restoring) return
        record(el, selectedId)
      }}>
      {silent.length > 0 && <div className={css.streamRunningList}>{silent.map(({ session }) =>
        <RunHead key={session.id} session={session} {...nameOf(session.id)} running={runningLabel(session)} enter={starting(session.id)} t={t} />)}</div>}
      {ordered.map(({ sessionId, entry, id }) => {
        const session = visible.find(item => item.id === sessionId)!
        const head = runs.edges.get(id) === 'run' ? headOf(id, session) : undefined
        if (entry.kind === 'tools') {
          const flagged = entry.items.some(item => item.call?.callId && waitingCalls.has(streamRowId(sessionId, item.call.callId)))
          return <ToolGroup key={id} streamId={id} items={entry.items} t={t} focus={focus} flagged={flagged} from={head && session} {...head} />
        }
        const message = entry.message
        return <ChatMessage key={id} rowId={id} session={session} message={message} t={t}
          isAnchor={isAnchor} waiting={waitingMessages.has(id)} edge={runs.edges.get(id)} {...head}
          live={id === runs.top || (runs.latest.get(sessionId) === id && runningState.ids.has(sessionId))}
          focused={!!focus && (message.id === exact?.id || message.id === user?.id || message.id === assistant?.id
            || (focusedNotification !== undefined && message.notificationOffset === focusedNotification))} />
      })}
      {empty && <div className={css.chatEmpty} data-chat-empty="">
        {noAssistants ? <>
          <strong>{t('monitor.onboardingTitle')}</strong>
          <p>{t('monitor.onboardingBody')}</p>
          <div className={css.installLinks}>
            <InstallLink href="https://github.com/openai/codex">{t('monitor.installCodex')}</InstallLink>
            <InstallLink href="https://claude.com/claude-code">{t('monitor.installClaude')}</InstallLink>
            <InstallLink href="https://antigravity.google">{t('monitor.installAntigravity')}</InstallLink>
          </div>
        </> : agents.length === 0 ? <>
          <p>{t('monitor.sourcesOff')}</p>
          <div className={css.chatEmptyActions}>
            <button type="button" className={css.quietButton} onClick={onOpenSettings}>{t('explain.openSettings')}</button>
          </div>
        </> : <>
          <p>{t(selectedReadError ? 'monitor.chatError' : visible.length && !views.length ? 'monitor.chatLoading' : 'monitor.chatEmpty')}</p>
          {!selectedReadError && !(visible.length && !views.length) && <div className={css.chatEmptyActions}>
            {focus ? <button type="button" className={css.quietButton} onClick={onClearFocus}>{t(focus.trayOrigin ? 'monitor.returnToOrigin' : 'monitor.returnAll')}</button>
              : filter !== 'all' ? <button type="button" className={css.quietButton} onClick={() => onFilter('all')}>{t('monitor.returnAll')}</button>
              : latestSession ? <button type="button" className={css.quietButton} onClick={() => onOpenSession(latestSession)}>{t('monitor.openLatestSession', { title: displayName(latestSession, catalog) })}</button>
              : <button type="button" className={css.quietButton} onClick={onOpenSettings}>{t('explain.openSettings')}</button>}
          </div>}
        </>}
      </div>}
      {views.some(view => view.limited) && <p className={css.chatEnd}>{t('monitor.chatLimited')}</p>}
      {!focus && unlisted > 0 && <p className={css.chatEnd}>{t('monitor.chatUnlisted', { count: unlisted })}</p>}
    </div>
  </section>
}

/** 窗口矮时，点开的文件在一屏之外，滚到看得见的地方。 */
const showPreview = (el: HTMLElement | null) => el?.scrollIntoView?.({ block: 'nearest' })

const noAnchor = () => false

/** 会话详情里最近的对话：写法和总览的对话栏一样，不用跳过去就能看。 */
function DetailTalk({ session, view, t }: { session: MonitorSession; view: NonNullable<MonitorSnapshot['conversations']>[string] | undefined; t: WorkbenchText }) {
  const ordered = useMemo(() => view ? newestFirst(mergedOutput([view])).slice(0, DETAIL_TALK_MAX) : [], [view])
  const runs = useMemo(() => streamRuns(ordered, [session]), [ordered, session])
  if (!ordered.length) return null
  return <section className={`${css.conversation} ${css.detailTalk}`} aria-label={t('monitor.chat')} data-monitor-region="detail-talk">
    <div className={css.chatHead}><h3 className={css.cardHeading}>{t('monitor.chat')}</h3></div>
    <div className={css.chatViewport}>{ordered.map(({ entry, id }) => entry.kind === 'tools'
      ? <ToolGroup key={id} streamId={id} items={entry.items} t={t} focus={undefined} flagged={false} />
      : <ChatMessage key={id} rowId={id} session={session} message={entry.message} t={t} isAnchor={noAnchor} waiting={false} focused={false}
        edge={runs.edges.get(id) === 'turn' ? 'turn' : undefined} live={id === runs.top} />)}</div>
  </section>
}

function unlinkedLabel(item: Extract<RunningItem, { pid: number }>, t: WorkbenchText) {
  const project = item.cwd ? pathTail(item.cwd) : ''
  const title = item.title ? safeToolText(item.title) : ''
  return [t(agentKey(item.agent)), project, title && title !== project ? title : '',
    // 点号跟着前一段、编号跟着「进程」走，换行时不会落到下一行开头；不管有没有标题都写清暂不能点开的原因。
    t('monitor.unlinkedNote'), t('monitor.process', { id: item.pid })].filter(Boolean).join('\u00a0· ')
}

const runningKeys = new WeakMap<MonitorSnapshot, string>()
/** 运行中的会话和进程，用来判断失焦时要不要换快照。同一快照只算一次。 */
function runningKey(view: MonitorSnapshot) {
  let key = runningKeys.get(view)
  if (key === undefined) {
    const { items } = runningActivity(view.sessions, view.processes, Date.now(), view.resumeTasks)
    const workers = Object.values(view.processes ?? {}).flat().map(worker => `${worker.pid}:${worker.busy ? 1 : 0}:${worker.terminal ? 1 : 0}:${worker.sessionId ?? ''}`)
    key = [...items.map(item => item.session ? item.session.id : `${item.agent}:${item.pid}:${item.title ?? ''}:${item.cwd ?? ''}`), ...workers].sort().join('\n')
    runningKeys.set(view, key)
  }
  return key
}

/** 这一轮从什么时候开始跑。开头的记录已经不在手上时说不准，返回 undefined。 */
function turnStartedAt(session: MonitorSession): number | undefined {
  const step = session.openTurnStart === undefined || session.openTurnStart < 0 ? undefined : session.steps[session.openTurnStart]
  return step && step.atRecorded !== false && step.at > 0 ? step.at : undefined
}

/** 跑了多久，和多久前有过动静：让人分清“在跑但很久没动静”和“刚刚还在写”。 */
function runText(started: number | undefined, last: number, at: number, t: WorkbenchText) {
  const minutes = started === undefined ? 0 : Math.floor((at - started) / MINUTE_MS)
  if (minutes < 1) return outputAgo(last, at, t)
  const elapsed = t('monitor.runElapsed', { time: minutes < 60 ? t('monitor.elapsed.minutes', { n: minutes }) : t('monitor.elapsed.hours', { n: Math.floor(minutes / 60) }) })
  return at - last < MINUTE_MS ? elapsed : `${elapsed} · ${outputAgo(last, at, t)}`
}

function outputAgo(last: number, at: number, t: WorkbenchText) {
  const minutes = Math.floor((at - last) / MINUTE_MS)
  if (minutes < 1) return t('monitor.runOutputJust')
  return t('monitor.runOutputAgo', { time: minutes < 60 ? t('monitor.elapsed.minutes', { n: minutes }) : t('monitor.elapsed.hours', { n: Math.floor(minutes / 60) }) })
}

/** 调度中心里的一行运行中会话：哪件事、哪个 Agent、哪个项目、手上这一步、多久前有输出；关联到会话的可点开。 */
function RunningRow({ item, name, now, t, onFocus }: { item: RunningItem; name: SessionTitle | undefined; now: number; t: WorkbenchText
  onFocus: (session: MonitorSession, at?: number) => void }) {
  if (!item.session) {
    const project = item.cwd ? pathTail(item.cwd) : ''
    const title = item.title ? safeToolText(item.title) : ''
    const heading = [title || project || t(agentKey(item.agent)), title && project && project !== title ? project : ''].filter(Boolean).join(' · ')
    const source = [t(agentKey(item.agent)), project && project !== heading ? project : ''].filter(Boolean).join(' · ')
    return <li className={css.eventLive} data-list-row="" data-agent={item.agent} data-event-state="running" data-unlinked="" title={unlinkedLabel(item, t)}>
      <div className={css.eventLiveLine}>
        <i className={css.agentMark} aria-hidden="true" />
        <div className={css.eventLiveUnlinked}>
          <span className={css.eventLiveName}><span>{heading}</span></span>
          <span className={css.eventLiveStep} data-unlinked-step="">
            <span className={css.unlinkedReason}>{t('monitor.unlinkedNote')}</span>
            {source && <span className={css.unlinkedSource}> · {source}</span>}
          </span>
        </div>
      </div>
    </li>
  }
  return <LinkedRunningRow item={item} session={item.session} name={name!} now={now} t={t} onFocus={onFocus} />
}

/** 已关联到会话的运行行；目录尚未核实时不显示不可点的灰色按钮，原因放到行悬停提示里。 */
function LinkedRunningRow({ item, session, name, now, t, onFocus }: { item: RunningItem; session: MonitorSession; name: SessionTitle; now: number; t: WorkbenchText
  onFocus: (session: MonitorSession, at?: number) => void }) {
  const { title, long, started } = name
  const project = pathTail(session.cwd)
  const agent = t(agentKey(item.agent))
  const source = [agent, project !== title ? project : ''].filter(Boolean).join(' · ')
  const last = session.activityAt || session.lastRecordedAt
  const step = session.steps.at(-1)
  const hasExplain = useHasExplain()
  const explainState: { reason: 'unverifiedCwd' | 'noActivity' } = { reason: 'unverifiedCwd' }
  const explain = useExplain('activity:' + session.id, views => {
    const { cwd, parts, lastActivityAt, unavailable } = activityExplainSnapshot(session, views?.[session.id], Date.now())
    if (unavailable) explainState.reason = unavailable
    return { request: { kind: 'activity', cwd, parts }, lastActivityAt }
  }, t)
  const unverifiedHint = !explain && hasExplain && explainState.reason === 'unverifiedCwd' ? t('explain.activityUnavailableHelp') : undefined
  return <li className={css.eventLive} data-list-row="" data-agent={item.agent} data-event-state="running" title={unverifiedHint}>
    <div className={css.eventLiveLine}>
      <i className={css.agentMark} aria-hidden="true" />
      <button type="button" className={css.eventLiveOpen} data-running-session={session.id} title={unverifiedHint} onClick={() => onFocus(session, last)}>
        <span className={css.eventLiveName}><span title={long}>{title}</span>{started && <span className={css.startedAt}>{started}</span>}</span>
        <span className={css.eventLiveStep}><span>{source}{step && ' · '}</span>{step && <b>{stepLabel(step)}</b>}</span>
        <span className={css.eventLiveAge}>{last && last <= now ? <MinuteText now={now} format={at => runText(turnStartedAt(session), last, at, t)} /> : t('monitor.lane.running')}</span>
      </button>
      {explain ? <>
        <button type="button" className={css.explainButton} aria-expanded={explain.open} onClick={explain.toggle}>{t(explain.open ? 'explain.activityClose' : 'explain.activity')}</button>
        {explain.panel}
      </> : hasExplain && explainState.reason === 'noActivity' ? (
        <span className={css.explainUnavailable} data-explain-unavailable="noActivity" title={t('explain.activityNoDataHelp')}>{t('explain.activityNoData')}</span>
      ) : null}
    </div>
  </li>
}

/** 调度中心里的一行歇着的会话：哪件事、哪个项目、哪一家、几点做完或停下。点开看它的对话。 */
function RestingRow({ session, name, at, now, done, issue, t, onOpen }: { session: MonitorSession; name: SessionTitle; at: number; now: number; done: boolean
  issue: 'waiting' | 'error' | undefined; t: WorkbenchText; onOpen: () => void }) {
  const project = pathTail(projectPath(session.cwd))
  return <li className={css.restingRow} data-list-row="" data-agent={session.agent}><button type="button" data-resting-session={session.id} onClick={onOpen}>
    <i className={css.agentMark} aria-hidden="true" />
    <b title={name.long}>{name.title}</b>
    {name.started && <span className={css.startedAt}>{name.started}</span>}
    {project !== '' && project !== name.title && <span className={css.restingProject}>{project}</span>}
    <span className={css.restingAgent}>{t(agentKey(session.agent))}</span>
    <span className={css.restingWhen} data-state={issue}>{issue ? t(`monitor.sessionState.${issue}`)
      : at > 0 && t(done ? 'monitor.recentDone' : 'monitor.recentStopped', { time: activityTime(at, now, t) })}</span>
  </button></li>
}

type MonitorBoardProps = {
  noAssistants: boolean
  runningState: ReturnType<typeof runningActivity>
  /** 各模块存下的尺寸，以及改动它的入口。 */
  layout: PaneLayout
  onLayout: (next: PaneLayout) => void
  resumeTasks?: MonitorSnapshot['resumeTasks']
  failedSessionIds?: MonitorSnapshot['failedSessionIds']
  t: WorkbenchText
  sessions: readonly MonitorSession[]
  catalog: readonly MonitorSession[]
  /** 对话栏显示的会话，跟读哪些正文也以它为准。 */
  shown: readonly MonitorSession[]
  /** 最近有动静却放不下的会话有几个。 */
  unlisted: number
  /** 点了通知，会话的记录还没读到，或者清单里没有它。 */
  opening?: { missing: boolean; onStop: () => void } | undefined
  /** 正往下翻着看：已经列出的会话先不退，免得正文停读。 */
  onHold: (held: boolean) => void
  selected: MonitorSession | undefined
  filter: 'all' | 'codex' | 'antigravity' | 'claude'
  /** Identifies the source filter, search and enabled sources that chose `sessions`. */
  eventScope: string
  page: MonitorPage
  file: ActivityFile | null
  now: number
  night: boolean
  conversations: MonitorSnapshot['conversations']
  processes: MonitorSnapshot['processes']
  ready: boolean
  /** 正在搜索：事件栏空着是被搜索筛掉的，不是没有记录。 */
  searching: boolean
  health: MonitorSnapshot['health']
  focus: ConversationFocus | undefined
  restore: ConversationRestore | undefined
  onRestored: () => void
  preferences: ReturnType<typeof useMonitorSettings>
  agents: readonly MonitorSession['agent'][]
  allSessions: readonly MonitorSession[]
  widgetUpdatedAt: number | undefined
  openHarness?: (() => Promise<boolean>) | undefined
  renderModelSettings?: (() => ReactNode) | undefined
  onFocus: (session: MonitorSession, step?: MonitorStep, messageId?: string, messageAt?: number, native?: NativeCardFocus, errorNotice?: boolean) => void
  /** Unanswered agent-autoloop cards; absent where the host has no hub connection. */
  autoloop?: AutoloopState | undefined
  /** Sends text to a session; absent where the host cannot. */
  openSession?: WorkbenchShellProps['openSession']
  chat?: ChatBridge | undefined
  onClearFocus: () => void
  onOpenSession: (session: MonitorSession) => void
  onOpenSettings: () => void
  projectUsage?: WorkbenchShellProps['projectUsage']
  dispatch?: { bridge: NonNullable<WorkbenchShellProps['dispatch']>; cases: import('../../shared/committee.ts').CommitteeSnapshot | undefined; hasCommittee: boolean; hasDaily: boolean; dailyNeed: boolean | null; openOnce: 'cases' | 'daily' | undefined; onOpened: () => void } | undefined
  usage: MonitorSnapshot['usage']
  onOpenDetail: (session: MonitorSession) => void
  onFilter: (next: 'all' | 'codex' | 'antigravity' | 'claude', showConversation?: boolean) => void
  onOpenFile: (path: string | undefined) => void
  onBack: () => void
  /** 与左栏共用的待处理清单与恢复状态，避免重复计算、保证各处排序一致。 */
  requests: ReturnType<typeof useSessionRequests>
  resume: ReturnType<typeof useResume>
  points: readonly StuckPoint[]
  activeWaiting: readonly StuckPoint[]
}

const SCOPE_SAMPLES = 90
const EVENT_ENTER_MS = 1300
/** 事件面板的扫光和示波线两次之间至少隔这么久；间隔内到的新记录只逐行印出。 */
const EVENT_PULSE_GAP_MS = 30_000
const NO_ENTERING: ReadonlyMap<string, number> = new Map()
/**
 * 一批新行落位时的让位：整批用多久（毫秒）、从哪一刻开始、后面各行各让出多少像素（按行的 key 记）。
 * turn 每来一批翻一次：样式按它换动画名，上一轮没走完时动画才会从新的起点重来。
 */
type EventDrops = { ms: number; at: number; turn: boolean; px: ReadonlyMap<string, number> }
const NO_DROPS: EventDrops = { ms: 0, at: 0, turn: false, px: new Map() }
/** 让位的速度和原先新行撑开时一样：0.28 秒走 220 像素，更高的行按 220 算。 */
const EVENT_DROP_MS_PER_PX = 280 / 220
const EVENT_DROP_MAX_PX = 220

const eventItems = (list: HTMLElement) => [...list.children].filter(item => item.classList.contains(css.eventRow!)) as HTMLElement[]

/** 事件行现在各自排在哪（相对列表）。下一批新记录到的时候，拿它和新位置比，就知道每一行实际挪了多少。 */
function eventTops(list: HTMLElement | null, keys: readonly string[]): ReadonlyMap<string, number> | undefined {
  if (!list) return undefined
  const items = eventItems(list)
  return new Map(keys.flatMap((key, index): [string, number][] => items[index] ? [[key, items[index].offsetTop]] : []))
}

/**
 * 一批新行落位后，留下来的每一行要从旧位置滑下来多少：按它更新前后实际的位置差算，
 * 所以同一轮里有别的行换了位置（一组又做了一步，挪到最上面）也算得准。之后的滑动只动 transform，不再重排。
 * 上一轮让位还没走完时，把没走完的那一段加进来，从行现在看得见的位置接着滑，不跳。
 * 列表滚动过时不让位：浏览器会稳住正在看的内容。
 */
function eventDrops(list: HTMLElement | null, keys: readonly string[], fresh: ReadonlySet<string>,
  was: ReadonlyMap<string, number> | undefined, here: ReadonlyMap<string, number> | undefined, running: EventDrops, now: number): EventDrops {
  if (!list || !was || !here || list.scrollTop > 0) return NO_DROPS
  const items = eventItems(list)
  // 同一批的几行原先是一起撑开的，所以时长按最高的一行算。
  const tallest = keys.reduce((height, key, index) => fresh.has(key) ? Math.max(height, items[index]?.clientHeight ?? 0) : height, 0)
  const left = running.px.size && running.ms > 0 ? Math.max(0, 1 - (now - running.at) / running.ms) : 0
  const px = new Map<string, number>()
  for (const key of keys) {
    const before = was.get(key), after = here.get(key)
    if (fresh.has(key) || before === undefined || after === undefined) continue
    const total = Math.max(0, after - before) + (running.px.get(key) ?? 0) * left
    if (total >= 0.5) px.set(key, Math.round(total * 10) / 10)
  }
  const ms = Math.max(Math.round(Math.min(tallest, EVENT_DROP_MAX_PX) * EVENT_DROP_MS_PER_PX), Math.ceil(running.ms * left))
  return px.size === 0 || ms < 1 ? NO_DROPS : { ms, at: now, turn: !running.turn, px }
}

/** Whether motion should stay off: the system asks for reduced motion, or the host cannot say. */
function useReducedMotion(): boolean {
  const media = useMemo(() => window.matchMedia?.('(prefers-reduced-motion: reduce)'), [])
  const subscribe = useCallback((change: () => void) => {
    media?.addEventListener('change', change)
    return () => media?.removeEventListener('change', change)
  }, [media])
  const reduced = () => media?.matches ?? true
  const systemReduced = useSyncExternalStore(subscribe, reduced, reduced)
  return !useForeground() || systemReduced
}

/**
 * Title-bar trace. It rests as a still line and runs a timer only while a jump set off by a change of `pulse` dies away.
 * While `still`, it never moves.
 */
function ScopeLine({ pulse, still }: { pulse: number; still: boolean }) {
  const path = useRef<SVGPathElement>(null)
  const state = useRef<{ samples: number[]; spike: number; timer: number | undefined; pulse: number }>()
  state.current ??= { samples: Array<number>(SCOPE_SAMPLES).fill(0), spike: 0, timer: undefined, pulse }
  useEffect(() => {
    const scope = state.current!
    const draw = () => path.current?.setAttribute('d', scope.samples.map((y, i) =>
      `${i ? 'L' : 'M'}${(i * 200 / (SCOPE_SAMPLES - 1)).toFixed(1)} ${(11 - Math.max(-1, Math.min(1, y)) * 10).toFixed(1)}`).join(''))
    const stop = () => { window.clearInterval(scope.timer); scope.timer = undefined }
    const jumped = scope.pulse !== pulse
    scope.pulse = pulse
    if (still) stop()
    else if (jumped || scope.spike > 0) {
      if (jumped) scope.spike = 1
      scope.timer ??= window.setInterval(() => {
        scope.samples.push((Math.random() - .5) * 2.2 * scope.spike)
        scope.samples.shift()
        scope.spike = scope.spike * .84 < .05 ? 0 : scope.spike * .84
        draw()
        if (scope.spike === 0) stop()
      }, 70)
    }
    draw()
  }, [pulse, still])
  useEffect(() => () => window.clearInterval(state.current?.timer), [])
  return <svg className={css.eventScope} viewBox="0 0 200 22" preserveAspectRatio="none" aria-hidden="true"><path ref={path} /></svg>
}

/** 每条记录前面的小图标：查看、运行、写入、编辑。文字里已经写明做了什么，图标只为了一眼扫过去好认。 */
const actionIcons = {
  read: <IconEyeOutlineMedium size={14} />, command: <IconCodeOutlineMedium size={14} />,
  write: <IconEditOutlineMedium size={14} />, edit: <IconEditOutlineMedium size={14} />,
} as const

function EventRecords({ items, selected, onSelect, t }: {
  items: readonly { id: string; time: string; label: string }[]
  selected: string | undefined
  onSelect: (id: string) => void
  t: WorkbenchText
}) {
  const [open, setOpen] = useState(false)
  const hasSelected = selected !== undefined && items.some(item => item.id === selected)
  useLayoutEffect(() => { if (hasSelected) setOpen(true) }, [hasSelected])
  return <>
    <button type="button" className={css.eventMore} aria-expanded={open} aria-label={t(open ? 'monitor.eventCollapse' : 'monitor.eventExpand', { n: items.length })}
      onClick={() => setOpen(!open)}>×{items.length}</button>
    {open && <ol className={css.eventRecords}>{items.map(item => <li key={item.id}>
      <button type="button" data-workbench-trace={item.id} aria-current={selected === item.id ? 'true' : undefined}
        onClick={() => onSelect(item.id)}><span>{item.time}</span> <span>{item.label}</span></button>
    </li>)}</ol>}
  </>
}

function RecentEvents({ sessions, catalog, runningState, now, t, focus, failed, onFocus, scope, searching, ready, attentionMenu, tabs }: Pick<MonitorBoardProps,
  'sessions' | 'catalog' | 'runningState' | 'now' | 't' | 'focus' | 'onFocus' | 'ready' | 'searching'> & { scope: string; tabs: ReactNode; attentionMenu: ReactNode; /** 正在看的会话还有没消掉的出错。 */ failed: boolean }) {
  const [eventList] = useState(createEventList)
  // 导航清单相同时不再带动整页刷新，事件入栏、计数过期和跨日改由事件栏自己按时更新。
  const [checkedAt, setCheckedAt] = useState(now)
  const at = Math.max(now, checkedAt)
  const { groups, totals, next } = useMemo(() => eventList(sessions, at), [eventList, sessions, at])
  const foreground = useForeground()
  useEffect(() => {
    if (!foreground) return
    const due = groups.length ? Math.min(next, new Date(at).setHours(24, 0, 0, 0)) : next
    if (!Number.isFinite(due)) return
    const timer = setTimeout(() => setCheckedAt(Date.now()), Math.min(due - at, 2_147_483_647))
    return () => clearTimeout(timer)
  }, [at, groups, next, foreground])
  const today = new Date(at).toDateString()
  const titles = useMemo(() => sessionTitles(groups.map(({ records }) => records[0].session), catalog, t), [groups, catalog, t, today])
  const rows = useMemo(() => groups.map(({ key, records }, index) => {
    const [{ session, step }] = records
    return {
      // 连着几条是同一个会话时，名字只在最上面写一次。
      lead: groups[index - 1]?.records[0].session.id !== session.id,
      project: pathTail(projectPath(session.cwd)), place: stepPlace(step, session.cwd),
      key, sessionId: session.id, currentStep: session.openTurnStart === undefined || session.steps.indexOf(step) >= session.openTurnStart, id: `${session.id}:${step.id}`, agent: session.agent, at: step.at, action: step.command ? 'command' : step.action,
      status: step.status === 'error' ? 'error' : step.status === 'running' ? 'running' : 'done',
      time: step.atRecorded === false ? undefined : new Date(step.at).toISOString(),
      name: titles.get(session.id)!,
      command: stepCommand(step),
      detail: stepLabel(step),
      records: records.length > 1 ? records.map(({ session, step }) => ({
        id: `${session.id}:${step.id}`,
        time: step.atRecorded === false ? t('monitor.timeMissing') : messageClock(step.at, t),
        label: stepLabel(step),
      })) : undefined,
    }
  }), [groups, titles, t, today])
  // 有不是今天的，时间那一列要多写日期，整列一起放宽，各行才对得齐。
  const dated = rows.some(row => row.time !== undefined && new Date(row.at).toDateString() !== today)
  // Only steps that arrive while the list is on screen move it. The first list after the monitor is ready, and a change of
  // source filter or search (`scope`), swap in quietly and restart the comparison.
  const reduced = useReducedMotion()
  const known = useRef<{ scope: string; keys: Set<string>; ids: Set<string>; latest: number; reduced: boolean }>()
  const [entering, setEntering] = useState(NO_ENTERING)
  const [drops, setDrops] = useState(NO_DROPS)
  const list = useRef<HTMLOListElement>(null)
  const tops = useRef<ReadonlyMap<string, number>>()
  /** 正在播的那一轮让位，和 drops 同步；算下一轮时要读它，不等重新渲染。 */
  const dropping = useRef(NO_DROPS)
  const [pulse, setPulse] = useState(0)
  const pulsedAt = useRef(-Infinity)
  useLayoutEffect(() => {
    const before = known.current
    known.current = ready ? {
      scope, reduced, keys: new Set(rows.map(row => row.key)), ids: new Set(rows.map(row => row.id)),
      latest: rows.reduce((at, row) => Math.max(at, row.at), 0),
    } : undefined
    if (reduced || !rows.length) setPulse(0)
    if (!before || !ready || before.scope !== scope || before.reduced || reduced) { setEntering(NO_ENTERING); dropping.current = NO_DROPS; setDrops(NO_DROPS); return }
    const arrived = rows.filter(row => !before.ids.has(row.id) && row.at >= before.latest)
    if (arrived.length === 0 || arrived.length > 3) return
    const at = performance.now()
    if (at - pulsedAt.current >= EVENT_PULSE_GAP_MS) { pulsedAt.current = at; setPulse(count => count + 1) }
    // A step joining a group already listed refreshes that row in place; only a new row prints in.
    const fresh = arrived.filter(row => !before.keys.has(row.key))
    if (fresh.length === 0) return
    // Each row keeps its own deadline, so a second arrival leaves the first one's print-in running.
    // 同一批到的几条一起开始、一起结束：后面的行只让位一次，让出的是这一批的总高度。
    const until = performance.now() + EVENT_ENTER_MS
    setEntering(current => new Map([...current, ...fresh.map((row): [string, number] => [row.key, until])]))
    const keys = rows.map(row => row.key)
    const moved = eventDrops(list.current, keys, new Set(fresh.map(row => row.key)), tops.current, eventTops(list.current, keys), dropping.current, at)
    // 算不出让位（列表翻过、量不到）时不打断上一轮。
    if (moved !== NO_DROPS) { dropping.current = moved; setDrops(moved) }
  }, [rows, scope, reduced, ready])
  // 允许动效时，每次渲染完记下各行的位置（上面的运行行增减也会挪动它们），留给下一批新记录算让位；不允许时不量。
  // 写在上面那段之后：那一段读到的还是这次更新之前的位置。
  useLayoutEffect(() => { tops.current = ready && !reduced ? eventTops(list.current, rows.map(row => row.key)) : undefined })
  useEffect(() => {
    if (drops.px.size === 0) return
    const timer = window.setTimeout(() => { dropping.current = NO_DROPS; setDrops(NO_DROPS) }, drops.ms)
    return () => window.clearTimeout(timer)
  }, [drops])
  useEffect(() => {
    if (entering.size === 0) return
    const timer = window.setTimeout(() => setEntering((current) => {
      const left = [...current].filter(([, until]) => until > performance.now())
      return left.length === 0 ? NO_ENTERING : new Map(left)
    }), Math.max(0, Math.min(...entering.values()) - performance.now()))
    return () => window.clearTimeout(timer)
  }, [entering])
  const liveRows = new Map<string, string>()
  for (const row of rows) {
    if (row.currentStep && row.status === 'running' && runningState.ids.has(row.sessionId) && !liveRows.has(row.sessionId)) liveRows.set(row.sessionId, row.id)
  }
  const selected = focus?.stepId ? `${focus.sessionId}:${focus.stepId}` : undefined
  const selectedFound = selected !== undefined && rows.some(row => row.id === selected || row.records?.some(item => item.id === selected))
  const scrolledSequence = useRef<number>()
  useEffect(() => {
    if (!focus || !selected || !selectedFound || scrolledSequence.current === focus.sequence) return
    const el = list.current
    if (!el) return
    const target = [...el.querySelectorAll<HTMLElement>('[data-workbench-trace]')].find(node => node.dataset.workbenchTrace === selected)
    if (!target) return
    scrolledSequence.current = focus.sequence
    target.scrollIntoView?.({ block: 'nearest' })
  }, [focus, selected, selectedFound, rows])
  const select = (id: string) => {
    for (const { records } of groups) {
      const found = records.find(({ session, step }) => `${session.id}:${step.id}` === id)
      if (found) return onFocus(found.session, found.step)
    }
  }
  return (
    <section className={css.eventCard} data-monitor-region="events">
      {pulse > 0 && rows.length > 0 && !reduced && <i key={pulse} className={css.eventBand} aria-hidden="true" />}
      <div className={css.cardHead}>{tabs}<ScopeLine pulse={pulse} still={reduced || !rows.length} />
        {totals.steps > 0 && <p className={css.cardHint}>{totals.errors > 0 && <><b title={t('monitor.eventErrorsHelp')}>{t('monitor.eventErrors', { n: totals.errors })}</b> · </>}{t('monitor.eventSteps', { n: totals.steps })}{totals.files > 0 && <span> · {t('monitor.eventFiles', { n: totals.files })}</span>}</p>}{attentionMenu}</div>
      {failed && focus?.error && <p className={css.eventErrorNote} role="status" data-event-error-missing="">{t('monitor.eventErrorMissing', { reason: focus.error })}</p>}
      {rows.length === 0 ? <p className={css.empty}>{t(searching ? 'monitor.noEventMatches' : 'monitor.noEvents')}</p> : <ol ref={list} className={css.eventList} data-dated={dated ? '' : undefined} aria-label={t('monitor.events')} style={drops.px.size ? { '--event-drop-ms': drops.ms } as CSSProperties : undefined}>
        {rows.map(row => {
          const status = row.status === 'running' && liveRows.get(row.sessionId) !== row.id ? 'done' : row.status
          const drop = drops.px.get(row.key)
          return <li key={row.key} className={css.eventRow} data-status={status} data-agent={row.agent} data-lead={row.lead ? '' : undefined} data-enter={entering.has(row.key) ? '' : undefined}
            data-drop={drop ? drops.turn ? '' : 'again' : undefined} style={drop ? { '--event-drop': drop } as CSSProperties : undefined}>
          <div className={css.eventOpen} data-workbench-trace={row.id} aria-current={selected === row.id ? 'true' : undefined} tabIndex={0} role="button" title={row.lead ? undefined : fullTitle(row.name, t)}
            onClick={() => select(row.id)}
            onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); select(row.id) } }}>
            <span className={css.eventTitle}>
              <i className={css.agentMark} aria-hidden="true" />
              {row.lead && <>
                <span className={css.eventSession} title={row.name.long}>{row.name.title}</span>
                {row.name.started && <span className={css.startedAt}>{row.name.started}</span>}
                {row.project !== '' && row.project !== row.name.title && <span className={css.eventProject}>{row.project}</span>}
                <span className={css.eventAgent} data-event-source="">{t(agentKey(row.agent))}</span>
              </>}
            </span>
            <time className={css.eventTime} dateTime={row.time}>{row.time === undefined ? t('monitor.timeMissing') : messageClock(row.at, t)}</time>
            <span className={css.eventDot} aria-hidden="true">{actionIcons[row.action]}</span>
            <span className={css.eventBody}>
              <span className={css.eventDetail}>{row.detail}</span>
              {row.place !== '' && <span className={css.eventPlace}>{row.place}</span>}
              {status !== 'done' && <span className={css.eventState} data-event-state={status}>{t(status === 'error' ? 'monitor.error' : 'monitor.lane.running')}</span>}
            </span>
          </div>
          {row.records && <EventRecords items={row.records} selected={selected} onSelect={select} t={t} />}
          {row.command && <div className={css.eventCommand}><OriginalText text={row.command} command /></div>}
        </li>})}
      </ol>}
    </section>
  )
}

/** 点开一条等你处理的事，对话栏跳到那道题。 */
function openPoint(point: StuckPoint & { session: MonitorSession }, issue: MonitorSession['attention'], step: MonitorStep | undefined, onFocus: MonitorBoardProps['onFocus']) {
  const native = point.decisionId ? { decisionId: point.decisionId } : undefined
  if (issue) onFocus({ ...point.session, attention: issue }, step, undefined, undefined, native, false)
  else onFocus(point.session, undefined, point.messageId, point.at ?? undefined, native, false)
}

/** 只在看进度时才算，数据没变就不重算。 */
function ProgressPane({ input, catalog, ready, searching, t, onFocus, onOpenSession, onOpenCard }: Pick<MonitorBoardProps, 'catalog' | 'ready' | 'searching' | 't' | 'onFocus' | 'onOpenSession'> & { onOpenCard: (id: number) => void
  input: Pick<Parameters<typeof progressRows>[0], 'sessions' | 'running' | 'waitingMessages' | 'tasks' | 'now' | 'failedSessionIds'> & { points: readonly StuckPoint[]; all: boolean } }) {
  const { sessions, running, points, all, waitingMessages, tasks, now, failedSessionIds } = input
  const today = useMinuteValue(now, at => new Date(at).setHours(0, 0, 0, 0))
  const { rows, nameOf } = useMemo(() => {
    const waiting = points.filter(point => point.session ? sessions.includes(point.session) : all && !searching)
    const rows = progressRows({ sessions, catalog, running, waiting, issues: sessionIssues(sessions, waiting, tasks ?? [], now), waitingMessages, tasks, today, now, failedSessionIds })
    const shown = [...rows.waiting, ...rows.failed, ...rows.active, ...rows.done].flatMap(({ session }) => session ? [session] : [])
    const titles = sessionTitles(shown, catalog, t), projects = new Map<string, Set<string>>()
    for (const session of shown) { const title = titles.get(session.id)!.title; projects.set(title, (projects.get(title) ?? new Set()).add(projectPath(session.cwd))) }
    // 不同项目里的同名对话，后面写上项目；项目文件夹也同名时，连上一级一起写。
    const nameOf = (session: MonitorSession) => {
      const name = titles.get(session.id)!, paths = [...projects.get(name.title)!], own = projectPath(session.cwd), tail = pathTail(own)
      if (paths.length < 2) return name
      return { ...name, long: `${name.long} · ${own}`, project: paths.filter(path => pathTail(path) === tail).length > 1 ? own.split('/').slice(-2).join('/') : tail }
    }
    return { rows, nameOf }
  }, [sessions, running, points, all, searching, waitingMessages, tasks, today, now, catalog, t, failedSessionIds])
  return <ProgressList rows={rows} now={now} t={t} empty={t(!ready ? 'dispatch.detailLoading' : searching ? 'monitor.noMatches' : 'progress.none')} nameOf={nameOf} clock={at => messageClock(at, t)}
    onPoint={point => { if (point.card) onOpenCard(point.card.id); else openPoint({ ...point, session: point.session! }, point.approval, undefined, onFocus) }}
    onFailed={({ session, issue }) => onFocus({ ...session, attention: issue }, session.steps.find(step => step.id === issue.stepId) ?? issue.step, undefined, undefined, undefined, true)}
    onSession={onOpenSession} />
}

const SIDE_VIEW = 'dsh-monitor-side-view'
/** 右下那张卡：各对话进度，或者逐条的事件。点到某一条记录、某次出错时才先翻到事件，换回来就回到他选的那一栏。 */
function SideCard({ focus, left, setLeft, t, progress, events }: Pick<MonitorBoardProps, 'focus' | 't'> & {
  /** 他已经从事件换回来过的那次定位；存在外层，离开总览再回来不重新翻过去。 */ left: number | undefined; setLeft: (sequence: number | undefined) => void; progress: ReactNode; events: (tabs: ReactNode) => ReactNode }) {
  const [saved, setSaved] = useState(() => { try { return localStorage.getItem(SIDE_VIEW) === 'events' ? 'events' : 'progress' } catch { return 'progress' } })
  const asked = focus && (focus.stepId || focus.error) ? focus.sequence : undefined
  const view = asked !== undefined && asked !== left ? 'events' : saved
  const tabs = <div className={css.sideTabs} role="group" aria-label={t('progress.views')}>{(['progress', 'events'] as const).map(name =>
    <button key={name} type="button" aria-pressed={view === name} onClick={() => { setLeft(asked); setSaved(name); try { localStorage.setItem(SIDE_VIEW, name) } catch { /* 记不住时下次仍先看进度。 */ } }}>{t(name === 'events' ? 'monitor.events' : 'progress.title')}</button>)}</div>
  return view === 'events' ? events(tabs) : <section className={css.eventCard} data-monitor-region="progress"><div className={css.cardHead}>{tabs}</div>{progress}</section>
}

function AttentionMenu({ waiting, attentionItems, openCard, catalog, t, onFocus }: Pick<MonitorBoardProps, 'catalog' | 't' | 'onFocus'> &
  { waiting: readonly StuckPoint[]; attentionItems: ReturnType<typeof sessionIssues>; openCard: (id: number) => void }) {
  const titleCounts = new Map<string, number>()
  const approvalByKey = new Map<string, (typeof attentionItems)[number]>()
  for (const row of attentionItems) {
    if (row.issue.kind !== 'approval') continue
    approvalByKey.set(row.session.id + '\u0000' + (row.issue.id ?? ''), row)
  }
  const waitRows = waiting.map(point => {
    if (point.card) {
      const title = `${point.session ? t(agentKey(point.session.agent)) : '自动化中台'} · ${safeToolText(point.card.title)}`
      return { kind: 'card' as const, point, title }
    }
    const session = point.session!
    const matched = approvalByKey.get(session.id + '\u0000' + (point.decisionId ?? ''))
    const issue = matched?.issue ?? point.approval
    const step = issue ? (session.steps.find(candidate => candidate.id === issue.stepId) ?? issue.step) : undefined
    const label = point.kind === 'stopped' ? stoppedReasonText(point.stopped) : issue?.label ?? (issue?.native ? nativeLabels[issue.native.kind] : point.kind === 'question' ? t('deck.question') : t('monitor.attention'))
    const title = `${displayName(session, catalog)} · ${label}`
    titleCounts.set(title, (titleCounts.get(title) ?? 0) + 1)
    return { kind: 'session' as const, point, session, issue, step, title }
  })
  const errorRows = attentionItems.filter(({ issue }) => issue.kind === 'error').map(({ session, issue }) => {
    const step = session.steps.find(candidate => candidate.id === issue.stepId) ?? issue.step
    // 认不出原因的报错，步骤的说明里带着原文。
    const label = step?.note ? stepLabel(step) : issue.label ?? (step ? stepLabel(step) : t('monitor.latestError'))
    const title = `${displayName(session, catalog)} · ${label}`
    titleCounts.set(title, (titleCounts.get(title) ?? 0) + 1)
    return { session, issue, step, title }
  })
  const waitNodes: ReactNode[] = waitRows.map((row, index) => {
    if (row.kind === 'card') {
      const { card, key, session } = row.point
      return <button type="button" key={key} data-agent={session?.agent} title={row.title} onClick={event => {
        event.currentTarget.closest('details')?.removeAttribute('open')
        openCard(card!.id)
      }}><DecisionMark label={t(card?.kind === 'notice' ? 'deck.notice' : 'deck.ask')} />{row.title}</button>
    }
    const { point, session, issue, step, title } = row
    let caption = title
    if (titleCounts.get(title)! > 1) {
      const stamp = point.at !== null && point.at > 0 ? messageClock(point.at, t) : t('monitor.issueOrdinal', { n: index + 1 })
      caption = `${stamp} · ${title}`
    }
    return <button type="button" key={point.key} data-agent={session.agent} title={caption} onClick={event => {
      event.currentTarget.closest('details')?.removeAttribute('open')
      openPoint({ ...point, session }, issue, step, onFocus)
    }}>{caption}</button>
  })
  const errorNodes: ReactNode[] = errorRows.map(({ session, issue, step, title }, index) => {
    let caption = title
    if (titleCounts.get(title)! > 1) {
      const stamp = issue.at > 0 && issue.timeRecorded !== false ? messageClock(issue.at, t) : t('monitor.issueOrdinal', { n: index + 1 })
      caption = `${stamp} · ${title}`
    }
    return <button type="button" key={`err:${session.id}:${issue.id ?? index}`} data-agent={session.agent} title={caption} onClick={event => {
      event.currentTarget.closest('details')?.removeAttribute('open')
      onFocus({ ...session, attention: issue }, step, undefined, undefined, undefined, true)
    }}>{caption}</button>
  })
  const waitCount = waitNodes.length
  const errorCount = errorNodes.length
  if (waitCount === 0 && errorCount === 0) return null
  const summaryLabel = waitCount > 0 && errorCount > 0
    ? `${t('monitor.attention')} · ${waitCount} · ${t('monitor.sessionState.error')} ${errorCount}`
    : waitCount > 0 ? `${t('monitor.attention')} · ${waitCount}` : `${t('monitor.sessionState.error')} · ${errorCount}`
  return <details className={css.attentionMore} data-attention-menu="" onKeyDown={(event) => { if (isEscape(event)) { event.currentTarget.open = false; event.currentTarget.querySelector('summary')?.focus() } }}>
    <summary>{summaryLabel}</summary>
    <div className={css.attentionMoreList}>{waitNodes}{errorNodes}</div>
  </details>
}

function MonitorBoard({
  t, sessions, catalog, shown, unlisted, opening, onHold, selected, filter, page, file, now, night, conversations, runningState,
  processes, focus, ready, restore, health, onFilter, onOpenFile, onBack, onFocus, onClearFocus, onOpenSession, onOpenSettings, onOpenDetail, onRestored, preferences,
  noAssistants, agents, allSessions, resumeTasks, failedSessionIds, widgetUpdatedAt, openHarness, renderModelSettings, eventScope, searching, autoloop, chat, openSession, layout, onLayout, projectUsage, dispatch, usage,
  requests, resume, points, activeWaiting,
}: MonitorBoardProps) {
  const board = useRef<HTMLDivElement>(null)
  const [boardSize, setBoardSize] = useState({ width: 0, height: 0 })
  const overview = page === 'overview' && selected === undefined
  useLayoutEffect(() => {
    const el = board.current
    if (!el || typeof ResizeObserver !== 'function') return
    const measure = () => {
      const { width, height } = el.getBoundingClientRect()
      setBoardSize(current => current.width === width && current.height === height ? current : { width, height })
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [overview])
  const reading = useRef<Reading>({ unseen: new Map(), paused: new Map(), positions: new Map() })
  const available = useMemo(() => new Set(allSessions.map(session => session.id)), [allSessions])
  useLayoutEffect(() => {
    // 搜索、切换助手或暂时停止跟读都要保留阅读位置，只有离开完整清单才清掉。
    const { positions, unseen, paused, timeline } = reading.current
    if (timeline) for (const id of timeline.sessions) {
      if (available.has(id)) continue
      timeline.sessions.delete(id)
      const prefix = streamRowId(id, '')
      for (const key of timeline.held) if (key.startsWith(prefix)) timeline.held.delete(key)
    }
    for (const rows of paused.values()) for (const id of rows.keys()) if (!available.has(id)) rows.delete(id)
    for (const map of [positions, unseen, paused]) for (const id of map.keys()) {
      if (id !== 'all' && !dispatchSources.some(agent => agent === id) && !available.has(id)) map.delete(id)
    }
  }, [available])
  const [harnessError, setHarnessError] = useState(false)
  const away = useAwayPeriod()
  const [sideLeft, setSideLeft] = useState<number>()
  // 默认分工是设置里的一页：离开设置就收起，回到设置时键盘的位置放回入口上。
  const [defaultRoles, setDefaultRoles] = useState(false)
  useEffect(() => { if (page !== 'settings') setDefaultRoles(false) }, [page])
  const leftRoles = useRef(false)
  useEffect(() => {
    if (defaultRoles || !leftRoles.current) return
    leftRoles.current = false
    document.querySelector<HTMLElement>('[data-default-roles]')?.focus({ preventScroll: true })
  }, [defaultRoles])
  if (page === 'settings' && defaultRoles && dispatch) {
    return <DefaultRoles bridge={dispatch.bridge} t={t} onBack={() => { leftRoles.current = true; setDefaultRoles(false) }} />
  }
  if (page === 'settings') {
    return <MonitorSettings t={t} preferences={preferences} sessions={allSessions} health={health} processes={processes} time={at => activityTime(at, now, t)}
      widgetUpdatedAt={widgetUpdatedAt} now={now} autoloopConfigured={!!autoloop} defaultRoles={dispatch ? { read: dispatch.bridge.roles, onOpen: () => setDefaultRoles(true) } : undefined}
      backups={dispatch?.bridge.project && <MonitorBackups bridge={dispatch.bridge.project} t={t} now={now} />}>
      {renderModelSettings ? <div data-column="models">{renderModelSettings()}</div> : openHarness && <div className={css.harnessSettings}>
        <h3>{t('monitor.harnessModels')}</h3><p className={css.settingsNote}>{t('monitor.harnessHelp')}</p>
        <button type="button" className={css.settingsButton} onClick={() => { void openHarness().then(ok => setHarnessError(!ok), () => setHarnessError(true)) }}>{t('monitor.harnessOpen')}</button>
        {harnessError && <p role="alert">{t('monitor.harnessUnavailable')}</p>}
      </div>}
    </MonitorSettings>
  }
  if (page === 'dispatch' && dispatch && (dispatch.hasCommittee || dispatch.hasDaily)) return <DispatchPage bridge={dispatch.hasCommittee ? dispatch.bridge.committee : undefined} voice={dispatch.bridge} snapshot={dispatch.cases} t={t} dailyNeed={dispatch.dailyNeed} openOnce={dispatch.openOnce} onOpened={dispatch.onOpened} />
  if (page === 'usage' && projectUsage) return <ProjectUsagePage read={projectUsage} catalog={catalog} agents={agents} t={t} titlesOf={sessions => sessionTitles(sessions, catalog, t)} onOpen={onOpenSession} />
  if (selected !== undefined) {
    const inputRows: TableRow[] = []
    if (selected.prompt !== '') {
      inputRows.push({
        key: 'prompt', at: selected.startedAt, name: t('monitor.promptName'), path: '', content: selected.prompt,
      })
    }
    for (const read of selected.reads ?? []) {
      if (read.content === '') continue
      inputRows.push({
        key: `read:${read.path}`,
        at: read.at ?? selected.startedAt,
        name: read.name || labelName(read.path),
        path: read.path,
        content: read.content,
      })
    }
    // 和总览一样，最新的在最上面；日志是分几次读进来的，不能照存的顺序列。
    const newest = <T extends { at: number }>(rows: readonly T[]) => [...rows].sort((a, b) => b.at - a.at)
    const outputRows: TableRow[] = newest(selected.files).map(item => ({
      key: `file:${item.path}`,
      at: item.at,
      name: item.name || labelName(item.path),
      path: item.path,
      content: item.content,
      working: selected.steps.findLast(step => step.label === item.path && (step.action === 'write' || step.action === 'edit'))?.status === 'running'
        && now >= item.at && now - item.at < 20_000,
    }))
    const detailView = conversations?.[selected.id]
    const hasTalk = detailView ? mergedOutput([detailView]).length > 0 : false
    const lane = laneOf(selected, now, runningState.ids)
    const table = (rows: readonly TableRow[], head: 'monitor.col.file' | 'monitor.col.from', empty: WorkbenchKey) =>
      <IoTable rows={rows} head={head} now={now} empty={t(empty)} t={t} onOpenFile={onOpenFile} selectedPath={file?.path} openable={selected.files.map(item => item.path)} />
    return (
      <div className={css.detailPage} data-monitor-region="detail">
        <div className={css.detailHeading}>
          <button type="button" className={css.backButton} onClick={onBack}>← {t('monitor.back')}</button>
          <div className={css.detailTitle}><p className={css.cardHint}>{t(agentKey(selected.agent))} · {t(originKey(selected.surface))}</p>
            <h3>{longName(selected, catalog)}</h3></div>
          <span className={css.detailStatus} data-lane={lane}>{t(laneKey(lane))}</span>
          <button type="button" className={css.quietButton} onClick={() => onOpenSession(selected)}>{t('monitor.focusOpen')}</button>
        </div>
        <div className={css.detailGrid} data-file-open={file !== null ? '' : undefined} data-has-talk={hasTalk ? '' : undefined} data-has-files={outputRows.length ? '' : undefined}>
          <div className={css.detailSide}>
            <article className={css.detailCard} aria-label={t('monitor.input')} data-input=""><h3 className={css.cardHeading}>{t('monitor.input')}</h3>
              {table(inputRows, 'monitor.col.from', 'monitor.inputEmpty')}
            </article>
            <article className={css.detailCard} data-monitor-region="output" aria-label={t('editor.label')}><h3 className={css.cardHeading}>{t('monitor.outputPane')}</h3>
              {outputRows.length === 0 ? <p className={css.detailEmpty}>{t('monitor.outputEmpty')}</p> : table(outputRows, 'monitor.col.file', 'monitor.outputEmpty')}
            </article>
          </div>
          {file !== null && <section key={file.path} ref={showPreview} className={`${css.detailCard} ${css.monitorPreview} ${css.detailPreview}`} aria-label={t('monitor.preview')}>
            <header><p className={css.previewName}>{file.crumbs.slice(-2).join(' / ')}</p>
              <button type="button" className={css.quietButton} aria-label={t('monitor.previewClose')} onClick={event => {
                // 收起以后焦点回到清单里那个文件，用键盘的人不会丢了位置。
                event.currentTarget.closest('[data-monitor-region="detail"]')?.querySelector<HTMLElement>('[data-workbench-open-file][aria-pressed="true"]')?.focus()
                onOpenFile(undefined)
              }}>{t('deck.collapse')}</button></header>
            <div className={css.previewViewport} role="region" aria-label={t('monitor.preview')}>
              <CodeBlock className={css.previewCode} code={file.lines.join('\n')} lang={fileName(file).split('.').at(-1)?.toLowerCase()} lineNumbers showHeader={false} copyLabel="" copiedLabel="" />
            </div>
          </section>}
          <DetailTalk session={selected} view={detailView} t={t} />
          <article className={css.detailCard} data-detail-events=""><h3 className={css.cardHeading}>{t('monitor.events')}</h3>
            <ol className={css.detailTrace}>{newest(selected.steps).map(step => {
              const command = stepCommand(step)
              return <li key={step.id}><time>{detailTime(step.at, now, t, { recorded: step.atRecorded !== false, seconds: true })}</time>
                <span>{stepLabel(step)}</span>
                {command && <div className={css.eventCommand}><OriginalText text={command} command /></div>}
              </li>
            })}</ol>
          </article>
        </div>
      </div>
    )
  }
  // 调度中心和「等你处理」菜单用同一份等待和出错清单，两处的数才对得上。
  const visibleWaiting = activeWaiting.filter(point => point.session ? sessions.includes(point.session) : filter === 'all')
  const attentionItems = sessionIssues(sessions, visibleWaiting, resumeTasks ?? [], now)
  // 汇总按全部已启用的助手算，不受筛选和搜索影响。
  const focusFailed = attentionItems.some(({ session, issue }) => issue.kind === 'error' && session.id === focus?.sessionId)
  const awayRows = away.period && !focus ? awayItems(away.period, catalog, activeWaiting, sessionIssues(catalog, activeWaiting, resumeTasks ?? [], now), requests.waitingMessages, resumeTasks, now, failedSessionIds) : []
  const box = { shell: 0, boardWidth: boardSize.width, boardHeight: boardSize.height }
  const fit = fitLayout(layout, box)
  const sized = boardSize.width > 0 && boardSize.height > 0
  const split = (key: PaneKey, axis: 'x' | 'y', label: WorkbenchKey) => sized && <PaneSplit pane={key} axis={axis} label={t(label)} fit={fit[key]}
    onResize={px => onLayout(resizePane(layout, key, px, box))} onReset={() => onLayout({ ...layout, [key]: DEFAULT_LAYOUT[key] })} />
  return (
    <>
      <div className={css.board} data-monitor-region="overview" ref={board} data-sized={sized ? '' : undefined}
        style={sized ? { '--mon-chat': `${fit.chat.value}px`, '--mon-ops': `${fit.ops.value}px` } as CSSProperties : undefined}>
        <ActivityFlow runningState={runningState} sessions={sessions} catalog={catalog} agents={agents} ready={ready} now={now} night={night} t={t}
          waiting={activeWaiting} issues={attentionItems} waitingMessages={requests.waitingMessages} resumeTasks={resumeTasks} failedSessionIds={failedSessionIds} unlinked={filter === 'all'} filter={filter} onFocus={onFocus} onOpenSession={onOpenSession}
          onOpenCard={autoloop ? id => autoloop.reveal(id) : undefined} scope={eventScope ?? ''}
          focusedAgent={focus ? catalog.find(item => item.id === focus.sessionId)?.agent : undefined} />
        <ConversationPanel available={available} notice={<>
          {!focus && (filter === 'all' || filter === 'codex') && agents.includes('codex') && !!preferences.invalidHomes?.length && <div className={css.focusNote}>
            <span>{t('monitor.codexHomeLost')}</span><button type="button" onClick={onOpenSettings}>{t('explain.openSettings')}</button></div>}
          {away.period && !focus && <AwaySummary period={away.period} items={awayRows} shown={away.shown} t={t} time={at => activityTime(at, now, t)}
          nameOf={session => displayName(session, catalog)} projectOf={session => pathTail(projectPath(session.completion?.sourceCwd || session.cwd))} onDismiss={away.dismiss}
          onOpen={({ session, point }) => { if (session) onOpenSession(session); else if (point?.card) autoloop?.reveal(point.card.id) }} />}
        </>} noAssistants={noAssistants} onHold={onHold} runningState={runningState} catalog={catalog} shown={shown} unlisted={unlisted} opening={opening} filter={filter} conversations={conversations} focus={focus} restore={restore} onRestored={onRestored}
          onClearFocus={onClearFocus} onOpenDetail={onOpenDetail} onOpenSession={onOpenSession} onOpenSettings={onOpenSettings} onFilter={onFilter} t={t} now={now} agents={agents} autoloop={autoloop} openSession={openSession} processes={processes} chat={chat}
          reading={reading.current} points={points} resume={resume} />
        <SideCard focus={focus} left={sideLeft} setLeft={setSideLeft} t={t} progress={<ProgressPane input={{ sessions, running: runningState.items, points: activeWaiting, all: filter === 'all', waitingMessages: requests.waitingMessages, tasks: resumeTasks, now, failedSessionIds }}
          catalog={catalog} ready={ready} searching={searching} t={t} onFocus={onFocus} onOpenSession={onOpenSession} onOpenCard={id => autoloop?.reveal(id)} />} events={tabs => <RecentEvents tabs={tabs} runningState={runningState} attentionMenu={<AttentionMenu catalog={catalog} t={t} onFocus={onFocus}
          waiting={visibleWaiting}
          attentionItems={attentionItems}
          openCard={id => autoloop?.reveal(id)} />} sessions={sessions} catalog={catalog} now={now} t={t} focus={focus} failed={focusFailed} onFocus={onFocus} scope={eventScope} searching={searching} ready={ready} />} />
        {split('chat', 'x', 'resize.chat')}
        {split('ops', 'y', 'resize.ops')}
      </div>
    </>
  )
}

/** 后台继续跟读最新会话，托盘能核对新题和回执。 */
function MonitorStreams({ useMonitor, agents, focusId, shown }: {
  useMonitor: NonNullable<WorkbenchShellProps['useMonitor']>
  agents: readonly MonitorSession['agent'][]
  focusId: string | undefined
  shown: readonly MonitorSession[]
}) {
  const sessions = useMonitor(snapshot => snapshot.sessions)
  const streamIds = useMemo(() => {
    const catalog = sessions.filter(session => agents.includes(session.agent))
    // 正在看的排最前，超出同时跟读的上限时先保住它和对话栏里显示的。
    const ids = new Set(focusId && catalog.some(session => session.id === focusId) ? [focusId] : [])
    for (const session of [...shown, ...recentSessions(catalog)]) ids.add(session.id)
    return JSON.stringify([...ids])
  }, [sessions, agents, focusId, shown])
  useEffect(() => {
    window.dispatchEvent(new CustomEvent('dsh:monitor-streams', { detail: JSON.parse(streamIds) }))
  }, [streamIds])
  return null
}

export function WorkbenchShell({
  t, useActivity, sessionOf, startSession, openSessions, openFiles, openSettings, openHarness, renderModelSettings,
  installations, onEnterSettings, useMonitor, reportUsageAlerts, projectUsage, dispatch, settingsBridge, autoloopBridge, chatBridge, openSession, explain, SessionProvider, renderSlot,
}: WorkbenchShellProps) {
  type SessionFocus = import('../../shared/native-decision.ts').SessionFocus
  const focusSequence = useRef(0)
  // 左上角的计数也跟着「不用处理」更新。
  const dismissed = useSyncExternalStore(subscribeDismissed, dismissedSnapshot)
  /** 点通知或菜单条目要去的地方。会话的记录还没读到时先等着：origin 是来之前在看哪里，missing 表示清单里没有它。 */
  const [trayFocus, setTrayFocus] = useState<{ id: number; sequence: number } | { session: SessionFocus; sequence: number; origin?: TrayOrigin; missing?: true }>()
  /** 使用者自己去了别处，就不再等那个会话。 */
  const stopOpening = () => setTrayFocus(value => value && 'session' in value ? undefined : value)
  const requestFocus = useCallback((target: number | SessionFocus) => {
    const sequence = ++focusSequence.current
    // 上一条还在等就又点了一条：画面已经换到总览，来之前在看哪里要接着记住。
    setTrayFocus(previous => typeof target === 'number' ? { id: target, sequence }
      : { session: target, sequence, ...(previous && 'session' in previous && previous.origin && { origin: previous.origin }) })
  }, [])
  const autoloop = useAutoloop(autoloopBridge, t, requestFocus, trayFocus && 'id' in trayFocus ? trayFocus : undefined)
  const beginSession = startSession ?? ignoreSession
  const showSessions = openSessions ?? ignoreOpen
  const showFiles = openFiles ?? ignoreOpen
  const showSettings = openSettings ?? ignoreSession
  const [preference, setPreference] = useState(PREFERRED)
  const [container, setContainer] = useState(0)
  const [layout, setLayout] = useState(readLayout)
  const changeLayout = useCallback((next: PaneLayout) => {
    if (next === layout) return
    setLayout(next)
    writeLayout(next)
  }, [layout])
  const [stepsOpen, setStepsOpen] = useState(true)
  const [traceOpen, setTraceOpen] = useState(true)
  const [sessionsOpen, setSessionsOpen] = useState(false)
  const [filesOpen, setFilesOpen] = useState(false)
  const [selectedPath, setSelectedPath] = useState<string | undefined>(undefined)
  const [chosenFilter, setFilter] = useState<'all' | 'codex' | 'antigravity' | 'claude'>('all')
  const [monitorId, setMonitorId] = useState<string | undefined>(undefined)
  const [focus, setFocus] = useState<ConversationFocus | undefined>()
  const [restore, setRestore] = useState<ConversationRestore | undefined>()
  const [query, setQuery] = useState('')
  const [page, setPage] = useState<MonitorPage>('overview')
  const goTo = (next: MonitorPage) => { stopOpening(); setPage(next) }
  const goSettings = () => { if (openSettings) { stopOpening(); showSettings() } else goTo('settings') }
  useEffect(() => {
    if (page === 'settings') onEnterSettings?.()
  }, [page, onEnterSettings])
  const preferences = useMonitorSettings(settingsBridge)
  const { night, disabled } = preferences
  const agents = useMemo(() => dispatchSources.filter(agent => !disabled.includes(agent)), [disabled])
  useLayoutEffect(() => { setSources(agents) }, [agents])
  const filter = chosenFilter !== 'all' && !agents.includes(chosenFilter) ? 'all' : chosenFilter
  const activity = useActivity(view => view)
  const foreground = useForeground()
  const visible = useVisible()
  const cases = useCommittee(dispatch?.committee)
  const dailyNeed = useDaily(dispatch?.daily)?.need ?? null
  // 窗口可见时每分钟问一次今日分工要不要他处理，重新可见时马上问。
  useEffect(() => {
    if (!dispatch?.daily || !visible) return
    const { recheck } = dailyStore(dispatch.daily)
    void recheck()
    const timer = setInterval(() => { void recheck() }, 60_000)
    return () => clearInterval(timer)
  }, [visible, dispatch?.daily])
  const [openOnce, setOpenOnce] = useState<'cases' | 'daily'>()
  const opened = useCallback(() => setOpenOnce(undefined), [])
  // 点了系统提醒：是立项的就直接打开那一份，一次性切到立项页签。
  useEffect(() => dispatch?.onFocus?.(key => { if (key.startsWith(committeeFocus)) { openCase(key.slice(committeeFocus.length)); setOpenOnce('cases') } goTo('dispatch') }), [dispatch])
  const hasCommittee = dispatch?.committee !== undefined && cases !== null
  const hasDaily = dispatch?.daily !== undefined && dailyNeed !== null
  const canDispatch = hasCommittee || hasDaily
  const casesWaiting = !!cases?.waiting.length, dailyWaiting = dailyNeed === true
  const dispatchWaiting = casesWaiting || dailyWaiting
  const dispatchNavLabel: WorkbenchKey = casesWaiting && dailyWaiting ? 'dispatch.navBoth' : casesWaiting ? 'dispatch.navWaiting' : dailyWaiting ? 'dispatch.navDaily' : 'dispatch.title'
  // 标记只为今日分工亮着时，点进来就停在今日分工。
  const openDispatch = () => { if (dailyWaiting && !casesWaiting) setOpenOnce('daily'); goTo('dispatch') }
  const dispatchOn = useMemo(() => dispatch && { bridge: dispatch, cases: cases ?? undefined, hasCommittee, hasDaily, dailyNeed, openOnce, onOpened: opened }, [dispatch, cases, hasCommittee, hasDaily, dailyNeed, openOnce, opened])
  useEffect(() => { if (page === 'dispatch' && !canDispatch) setPage('overview') }, [page, canDispatch])
  const lastPresented = useRef<MonitorSnapshot>()
  const monitor = useMonitor?.(view => {
    const previous = lastPresented.current
    if (!previous) return view
    if (view === previous) return previous
    // 不在最前面时画面停在上一帧省电；只有在跑的会话或进程变了才换成最新快照，退出的进程不会一直挂着。
    if (!foreground) return runningKey(view) === runningKey(previous) ? previous : view
    if (page === 'overview' && equalFields(previous, { ...view, usage: previous.usage } as MonitorSnapshot)) return previous
    return view
  })
  // 在画出来的那一刻记下运行清单，失焦后拿它和新快照比，不按之后的时间重算。
  useLayoutEffect(() => { lastPresented.current = monitor; if (monitor) runningKey(monitor) }, [monitor])
  const monitorMode = useMonitor !== undefined
  const timeNow = Date.now()
  const [, setDeadline] = useState(0)
  useEffect(() => {
    if (!monitor || !foreground) return
    let next = Infinity
    const expires = (at: number) => { if (at > timeNow) next = Math.min(next, at) }
    for (const session of monitor.sessions) {
      if (session.decisionMessage?.at) expires(session.decisionMessage.at + sessionDecisionLifetime + 1)
      for (const issue of session.attentions ?? (session.attention ? [session.attention] : [])) {
        if (issue.timeRecorded !== false && issue.at > 0) expires(issue.at + sessionDecisionLifetime + 1)
        if (issue.stopped?.resetsAt) expires(issue.stopped.resetsAt + 1)
      }
    }
    expires(nextChatExpiry(monitor.sessions, timeNow))
    for (const task of monitor.resumeTasks ?? []) if (task.endedAt) expires(task.endedAt + sessionDecisionLifetime + 1)
    if (!Number.isFinite(next)) return
    const timer = setTimeout(() => setDeadline(Date.now()), Math.min(2_147_483_647, next - timeNow))
    return () => clearTimeout(timer)
  }, [monitor, foreground, timeNow])
  const catalog = useMemo(() => monitor?.sessions.filter(session => agents.includes(session.agent)) ?? [], [monitor?.sessions, agents])
  const allSessions = monitor?.sessions ?? []
  const activeAutoloop = autoloop.available ? autoloop : undefined
  const requests = useSessionRequests({ allSessions, conversations: monitor?.conversations, autoloop: activeAutoloop })
  const resume = useResume(chatBridge)
  const rawPoints = useMemo(() => stuckPoints(allSessions, requests.waitingMessages, requests.owners, activeAutoloop?.shown ?? [], monitor?.conversations ?? {}, activeAutoloop?.records, timeNow, undefined, monitor?.resumeTasks ?? [])
    .filter(point => !point.session || agents.includes(point.session.agent)), [allSessions, requests, activeAutoloop?.shown, activeAutoloop?.records, monitor?.conversations, monitor?.resumeTasks, timeNow, agents, dismissed])
  const retainedPoints: StuckPoint[] = Object.entries(resume.attempts).flatMap(([key, { sessionId, at }]) => {
    const session = catalog.find(item => item.id === sessionId)
    return session && !rawPoints.some(point => point.key === key) ? [{ key, session, kind: 'question', at, text: '' }] : []
  })
  // 全页共用一份排序：仍待处理的在前（等得最久在前、时间不明最后、同刻按固定标识排），已处理回执在后。
  const orderedPoints = useMemo(() => {
    const combined = retainedPoints.length ? [...rawPoints, ...retainedPoints] : rawPoints
    return [...combined].sort((a, b) => {
      const wa = isWaiting(a, resume, activeAutoloop)
      const wb = isWaiting(b, resume, activeAutoloop)
      if (wa !== wb) return wa ? -1 : 1
      return compareWaitingOrder({ at: a.at, key: pointSortKey(a) }, { at: b.at, key: pointSortKey(b) })
    })
  }, [rawPoints, retainedPoints, resume, activeAutoloop])
  const activeWaiting = useMemo(() => orderedPoints.filter(point => isWaiting(point, resume, activeAutoloop)), [orderedPoints, resume, activeAutoloop])
  const openFirstWaiting = () => {
    const first = activeWaiting[0]
    if (!first && cases?.waiting.length) { openCase(cases.waiting[0]!); setOpenOnce('cases'); goTo('dispatch'); return }
    if (!first) { autoloop.reveal(); return }
    if (first.card) { autoloop.reveal(first.card.id); return }
    if (first.session) {
      requestFocus({
        sessionId: first.session.id,
        ...(first.decisionId && { issueId: first.decisionId }),
        ...(first.at !== null && { at: first.at }),
      })
    }
  }
  const lastActivity = latestAt(catalog, timeNow)
  const runningState = runningActivity(catalog, monitor?.processes && {
    codex: agents.includes('codex') ? monitor.processes.codex : [],
    antigravity: agents.includes('antigravity') ? monitor.processes.antigravity : [],
    claude: agents.includes('claude') ? monitor.processes.claude : [],
  }, timeNow, monitor?.resumeTasks)
  const newestChats = useMemo(() => chatSessions(catalog, filter), [catalog, filter])
  const [holding, setHolding] = useState(false)
  /** 列着的会话，连同是在看哪一家时列的：换一家就重新挑。 */
  const held = useRef<{ filter: MonitorBoardProps['filter']; ids: readonly string[] }>({ filter, ids: [] })
  const wanted = shownSessions(newestChats, timeNow, filter).map(session => session.id)
  held.current = { filter, ids: holding && held.current.filter === filter ? [...new Set([...held.current.ids, ...wanted])].slice(0, MAX_SHOWN) : wanted }
  const shownKey = JSON.stringify(held.current.ids)
  const shown = useMemo(() => {
    const byId = new Map(catalog.map(session => [session.id, session]))
    return (JSON.parse(shownKey) as string[]).flatMap(id => byId.get(id) ?? [])
  }, [catalog, shownKey])
  const chooseFilter: MonitorBoardProps['onFilter'] = value => {
    stopOpening(); setFilter(value); setQuery(''); setFocus(undefined); setRestore(undefined)
  }
  const conversationId = focus?.sessionId ?? filter
  const needle = query.trim().toLowerCase()
  const sourceSessions = useMemo(() => filter === 'all' ? catalog : catalog.filter(session => session.agent === filter), [catalog, filter])
  const searchHits = useMemo(() => searchMonitor(sourceSessions, Object.fromEntries(Object.entries(monitor?.conversations ?? {}).map(([id, v]) => [id, v.messages])), query),
    [sourceSessions, monitor?.conversations, query])
  const visibleSessions = useMemo(() => {
    if (needle === '') return sourceSessions
    const found = new Set(searchHits.map(hit => hit.session.id))
    return sourceSessions.filter(session => found.has(session.id))
  }, [sourceSessions, searchHits, needle])
  const selectedMonitor = visibleSessions.find(session => session.id === monitorId)
  const monitorFiles = (selectedMonitor?.files ?? []).map(monitorFile)
  const shownFiles = monitorMode ? monitorFiles : activity.files
  const file = monitorMode
    ? shownFiles.find(item => item.path === selectedPath) ?? null
    : visibleFile(activity, selectedPath)
  useEffect(() => {
    if (!monitorMode) return
    const detail = page === 'overview' && selectedMonitor
      ? { sessionId: selectedMonitor.id, ...(file ? { path: file.path } : {}) }
      : undefined
    window.dispatchEvent(new CustomEvent('dsh:monitor-file-selected', { detail }))
  }, [monitorMode, page, selectedMonitor?.id, file?.path])
  const session = sessionOf()
  const here = (): TrayOrigin => ({ page, filter, query, monitorId, selectedPath })
  const goBack = (origin: TrayOrigin) => {
    setPage(origin.page); setFilter(origin.filter)
    setQuery(origin.query); setMonitorId(origin.monitorId); setSelectedPath(origin.selectedPath)
  }
  const shellRef = useRef<HTMLDivElement | null>(null)
  const openWhole = (item: MonitorSession) => {
    // 从项目用量点进来的，返回时回到那一页。
    const origin = page === 'usage' ? { page, filter: chosenFilter, query, monitorId, selectedPath } : undefined
    setQuery(''); setPage('overview')
    setFilter(value => value === item.agent ? value : 'all')
    focusOn(item, undefined, undefined, 0, undefined, false, origin)
    setFocus(value => value && { ...value, whole: true })
  }
  const focusOn = (item: MonitorSession, step?: MonitorStep, messageId?: string, messageAt?: number, native?: NativeCardFocus, errorNotice = false, trayOrigin?: TrayOrigin, sequence = ++focusSequence.current) => {
    setTrayFocus(undefined)
    // 正开着某个会话的详情页时，先离开它，对话栏才看得见。
    setMonitorId(undefined); setSelectedPath(undefined)
    const log = shellRef.current?.querySelector<HTMLElement>('[data-monitor-region="conversation"] [role="log"]')
    const previous = log ? focus : undefined
    const originId = previous ? previous.originId : conversationId
    const originPosition = previous ? previous.originPosition : originId && log ? { id: originId, ...readingPosition(log) } : undefined
    const returnView = previous?.trayOrigin ?? trayOrigin
    // 只有从「出错停下」、关注清单里的错误项或错误通知跳过来时，才带错误定位和缺失说明；普通打开会话、搜索或选其他事件不带。
    const errorIssue = errorNotice && item.attention?.kind === 'error' ? item.attention : undefined
    const targetStepId = step?.id ?? errorIssue?.stepId
    const errorText = errorNotice
      ? (step?.note ? stepLabel(step) : errorIssue?.label ?? (step ? stepLabel(step) : t('monitor.latestError')))
      : undefined
    const timeIssue = errorNotice || native ? item.attention : undefined
    setFocus({
      sequence, sessionId: item.id, originId,
      ...native,
      ...(originPosition ? { originPosition } : {}),
      ...(returnView ? { trayOrigin: returnView } : {}),
      ...(targetStepId ? { stepId: targetStepId } : {}),
      ...(messageId ? { messageId } : {}),
      ...(errorText ? { error: errorText } : {}),
      at: step?.atRecorded === false || timeIssue?.timeRecorded === false ? 0 : messageAt ?? step?.at ?? timeIssue?.at ?? 0,
    })
    setRestore(undefined)
  }

  useEffect(() => {
    const receive = (event: Event) => requestFocus((event as CustomEvent<SessionFocus>).detail)
    window.addEventListener('dsh:monitor-tray-focus', receive)
    return () => window.removeEventListener('dsh:monitor-tray-focus', receive)
  }, [requestFocus])
  const appliedFocus = useRef(0)
  useEffect(() => {
    if (!foreground || !trayFocus || trayFocus.sequence !== focusSequence.current || appliedFocus.current === trayFocus.sequence) return
    if ('id' in trayFocus) {
      setFilter('all'); setFocus(undefined); setPage('overview'); setMonitorId(undefined); setSelectedPath(undefined)
    } else {
      const detail = trayFocus.session
      const item = catalog.find(session => session.id === detail.sessionId)
      const waiting = (!item && !monitor?.ready) || (detail.issueId && !item?.attentions?.some(issue => issue.id === detail.issueId)
        && (monitor?.pendingQuestionSessionIds?.includes(detail.sessionId) || monitor?.failedSessionIds?.includes(detail.sessionId)))
      const origin = trayFocus.origin ?? here()
      if (waiting || !item) {
        // 先到总览写明在等什么，免得点了通知像没反应。
        if (!trayFocus.origin) { setQuery(''); setPage('overview'); setMonitorId(undefined); setSelectedPath(undefined) }
        if (!trayFocus.origin || !waiting) setTrayFocus({ ...trayFocus, origin, ...(!waiting && { missing: true as const }) })
        if (waiting) return
      } else {
        setQuery(''); setFilter('all'); setPage('overview')
        const issue = item.attentions?.find(candidate => candidate.id === detail.issueId)
        const native = issue?.native ? { decisionId: issue.id, ...(detail.openFailed && { openFailed: true as const }) }
          : issue?.kind === 'approval' && issue.id ? { decisionId: issue.id }
            : detail.issueId && (item.decisionMessage?.id === detail.issueId || activeWaiting.some(point => point.session?.id === item.id && point.decisionId === detail.issueId))
              ? { decisionId: detail.issueId } : undefined
        focusOn(issue ? { ...item, attention: issue } : item, item.steps.find(step => step.id === detail.stepId) ?? issue?.step,
          undefined, detail.at, native, issue?.kind === 'error' && !issue.stopped && !detail.whole, origin, trayFocus.sequence)
        if (detail.whole) setFocus(value => value && { ...value, whole: true })
      }
    }
    appliedFocus.current = trayFocus.sequence
  }, [foreground, trayFocus, monitor?.ready, monitor?.pendingQuestionSessionIds, monitor?.failedSessionIds, catalog, activeWaiting, conversationId, focus, page, filter, query, monitorId, selectedPath])
  const containerRef = useRef(0)
  const capture = useRef<{ element: HTMLDivElement; id: number; origin: number; base: number } | null>(null)
  const rendered = container > 0 ? fitWorkflow(preference, container) : preference
  useLayoutEffect(() => {
    const el = shellRef.current
    if (typeof ResizeObserver !== 'function') return
    /* v8 ignore next -- the shell div renders before this effect, so the ref is set */
    if (el === null) return
    const measure = () => {
      const next = el.getBoundingClientRect().width
      if (next <= 0) return
      containerRef.current = next
      setContainer(next)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  useEffect(() => () => {
    const active = capture.current
    if (active !== null && active.element.hasPointerCapture(active.id)) active.element.releasePointerCapture(active.id)
  }, [])
  useEffect(() => {
    const onSessions = (event: Event): void => {
      const open = (event as CustomEvent<{ open?: boolean }>).detail?.open
      if (typeof open === 'boolean') setSessionsOpen(open)
    }
    const onFiles = (event: Event): void => {
      const open = (event as CustomEvent<{ open?: boolean }>).detail?.open
      if (typeof open === 'boolean') setFilesOpen(open)
    }
    window.addEventListener('dsh:workbench-sessions', onSessions)
    window.addEventListener('dsh:workbench-files', onFiles)
    return () => {
      window.removeEventListener('dsh:workbench-sessions', onSessions)
      window.removeEventListener('dsh:workbench-files', onFiles)
    }
  }, [])

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || capture.current !== null) return
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    capture.current = { element: event.currentTarget, id: event.pointerId, origin: event.clientX, base: rendered }
  }
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const active = capture.current
    if (active?.id !== event.pointerId) return
    setPreference(fitWorkflow(active.base + event.clientX - active.origin, containerRef.current))
  }
  const endDrag = (event: PointerEvent<HTMLDivElement>) => {
    const active = capture.current
    if (active?.id !== event.pointerId) return
    capture.current = null
    if (active.element.hasPointerCapture(active.id)) active.element.releasePointerCapture(active.id)
    setPreference(fitWorkflow(active.base + event.clientX - active.origin, containerRef.current))
  }
  const onLostPointerCapture = (event: PointerEvent<HTMLDivElement>) => {
    if (capture.current?.id !== event.pointerId) return
    capture.current = null
  }
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    event.preventDefault()
    const delta = event.key === 'ArrowRight' ? 16 : -16
    setPreference(current => fitWorkflow(current + delta, containerRef.current))
  }
  const shellBox = { shell: container, boardWidth: 0, boardHeight: 0 }
  const railFit = fitLayout(layout, shellBox).rail
  const widthStyle = container > 0
    ? { [monitor !== undefined ? '--mon-rail' : '--dsh-workbench-workflow']: `${monitor !== undefined ? railFit.value : rendered}px` } as CSSProperties
    : undefined
  const room = Math.max(0, container - RAIL_WIDTH)
  const editorFloor = room === 0 ? 0 : Math.min(PANE_MIN, room / 2)
  const valueMin = room === 0 ? 0 : Math.min(PANE_MIN, Math.max(0, room - editorFloor))
  const valueMax = room === 0 ? rendered : Math.max(valueMin, room - editorFloor)

  return (
    <div
      ref={shellRef}
      className={css.shell}
      data-workbench-shell=""
      data-dsh-workbench=""
      data-monitor={monitor !== undefined ? '' : undefined}
      data-theme={night ? 'night' : undefined}
      style={widthStyle}
    >
      {useMonitor && <MonitorStreams useMonitor={useMonitor} agents={agents} focusId={monitorId ?? focus?.sessionId} shown={shown} />}
      {monitor !== undefined && <div className={css.monitorDragStrip} data-window-drag aria-hidden="true" />}
      <nav className={css.rail} aria-label={t('rail.label')}>
        <div className={css.railGroup}>
          {monitor !== undefined && (
            <>
              <div className={css.railTop}>
                <span className={css.mark} role="img" aria-label={t('monitor.title')}>{t('monitor.mark')}</span>
                <AutoloopCount count={activeWaiting.length + (cases?.waiting.length ?? 0)} state={autoloop} t={t} onOpen={openFirstWaiting} />
              </div>
              <button
                type="button"
                className={css.navItem}
                aria-label={t('monitor.overview')}
                aria-current={page === 'overview' ? 'page' : undefined}
                onClick={() => { goTo('overview'); setMonitorId(undefined); setSelectedPath(undefined) }}
              >
                <IconLayersOutlineMedium size={16} />
                <span>{t('monitor.overview')}</span>
              </button>
              {canDispatch && <button type="button" className={css.navItem} aria-label={t(dispatchNavLabel)} aria-current={page === 'dispatch' ? 'page' : undefined} onClick={openDispatch}>
                <IconBranchOutlineMedium size={16} /><span>{t('dispatch.title')}</span>{dispatchWaiting && <i className={css.navMark} data-nav-mark="" aria-hidden="true" />}
              </button>}
              {projectUsage && <button type="button" className={css.navItem} aria-label={t('usage.title')} aria-current={page === 'usage' ? 'page' : undefined} onClick={() => goTo('usage')}>
                <IconGaugeOutlineMedium size={16} /><span>{t('usage.title')}</span>
              </button>}
              <button type="button" className={css.navItem} aria-label={t('rail.settings')} aria-current={page === 'settings' ? 'page' : undefined} onClick={goSettings}>
                <IconSettingsOutlineMedium size={16} /><span>{t('rail.settings')}</span>
              </button>
            </>
          )}
          {monitor === undefined && RAIL.map((item) => {
            const Icon = item.Icon
            const pressed = item.id === 'chat' ? sessionsOpen : item.id === 'files' ? filesOpen : undefined
            return (
              <button
                key={item.id}
                type="button"
                className={css.railButton}
                aria-label={t(item.nameKey)}
                aria-current={item.current ? 'page' : undefined}
                aria-pressed={pressed}
                onClick={() => {
                  if (item.id === 'workflow') {
                    showSessions(false)
                    showFiles(false)
                    return
                  }
                  if (item.id === 'chat') {
                    beginSession()
                    showSessions(true)
                    return
                  }
                  showFiles(!filesOpen)
                }}
              >
                <Icon size={18} />
              </button>
            )
          })}
        </div>
        {monitor !== undefined && <UsageRail useMonitor={useMonitor} usage={monitor.usage} t={t} now={timeNow} agents={agents} running={runningState.counts} filter={filter}
          reportUsageAlerts={settingsBridge && preferences.version === undefined ? undefined : reportUsageAlerts}
          onOpenSettings={goSettings}
          onFilter={(value) => { setPage('overview'); setMonitorId(undefined); setSelectedPath(undefined); chooseFilter(value) }} />}
        {monitor === undefined && (
          <button type="button" className={`${css.railButton} ${css.railSettings}`} aria-label={t('rail.settings')} onClick={showSettings}>
            <IconSettingsOutlineMedium size={18} />
          </button>
        )}
      </nav>
      <section className={css.workflow} aria-label={t('section.workflow')}>
        <header className={`${css.workflowHead} ${css.paneTop}`} data-window-drag>
          {monitor === undefined && <IconBranchOutlineMedium size={16} />}
          <h2 className={css.topTitle}>{t(monitor !== undefined ? PAGE_TITLE[page] : 'section.workflow')}</h2>
          {monitor !== undefined && (
            <>
              {page === 'overview' && (
                <span className={css.watching}>
                  <SessionPicker sessions={sourceSessions} catalog={catalog} conversations={monitor.conversations} tasks={monitor.resumeTasks} onExpand={() => setQuery('')} running={runningState.ids} current={focus?.sessionId} now={timeNow} t={t} onOpen={openWhole} />
                  {lastActivity > 0 && <span className={css.checked}> · <MinuteText now={timeNow} format={at => t('monitor.updated', { time: activityTime(lastActivity, at, t) })} /></span>}
                </span>
              )}
              <label className={css.search} data-window-drag-exclude>
                <IconSearchOutlineMedium size={16} />
                <input
                  type="search"
                  aria-label={t('monitor.search')}
                  placeholder={t('monitor.search')}
                  value={query}
                  onChange={event => { stopOpening(); setFocus(now => { if (!now?.error) return now; const { error, ...rest } = now; return rest }); setQuery(event.target.value) }}
                />
              </label>
              {needle !== '' && <div className={css.searchResults} role="region" aria-label={t('monitor.searchResults')} data-window-drag-exclude>
                <p>{t('monitor.searchCoverage')}</p>
                {searchHits.length === 0 ? <p>{t('monitor.noMatches')}</p> : shownHits(searchHits).map(hit => {
                  const [before, match, after] = searchSnippet(hit.text, query)
                  return <button type="button" key={`${hit.session.id}:${hit.kind}:${hit.key}`} data-agent={hit.session.agent} onClick={() => {
                  setQuery(''); setFilter('all'); setPage('overview')
                  if (hit.kind === 'file') { setMonitorId(hit.session.id); setSelectedPath(hit.key); return }
                  if (hit.kind === 'step') { focusOn(hit.session, hit.session.steps.find(item => item.id === hit.key)); return }
                  if (hit.kind === 'message') { focusOn(hit.session, undefined, hit.messageId, hit.at); return }
                  openWhole(hit.session)
                }}><strong>{displayName(hit.session, catalog)}</strong><span>{t(hit.kind === 'message' ? hit.tool ? 'monitor.searchTool' : 'monitor.searchReply' : hit.kind === 'file' ? 'monitor.searchFile' : hit.kind === 'step' ? 'monitor.searchStep' : 'monitor.searchSession')} · {before}{match && <mark>{match}</mark>}{after}</span>
                  {hit.at !== undefined && <em>{activityTime(hit.at, timeNow, t)}</em>}</button>
                })}
              </div>}
              <ThemeSwitch t={t} preferences={preferences} />
            </>
          )}
        </header>
        {monitor !== undefined && (
          <ExplainProvider explain={explain} enabled={preferences.explain?.enabled} sensitiveWords={preferences.explain?.sensitiveWords}
            projects={preferences.explain?.projects} allow={preferences.allowProject} conversations={monitor.conversations}
            openSettings={goSettings}>
          <MonitorBoard noAssistants={installations?.assistantExecutable === false && !monitor.sessions.length &&
            dispatchSources.every(agent => monitor.health?.[agent].status === 'missing' && !monitor.processes?.[agent].length)} runningState={runningState} resumeTasks={monitor.resumeTasks} layout={layout} onLayout={changeLayout}
            t={t}
            sessions={visibleSessions}
            catalog={catalog}
            shown={shown}
            unlisted={unlistedSessions(newestChats, timeNow, held.current.ids)}
            onHold={setHolding}
            allSessions={monitor.sessions}
            failedSessionIds={monitor.failedSessionIds}
            agents={agents}
            widgetUpdatedAt={monitor.usage?.widgetUpdatedAt}
            selected={selectedMonitor}
            filter={filter}
            eventScope={JSON.stringify([filter, needle, agents])}
            searching={needle !== ''}
            page={page}
            file={file}
            now={timeNow}
            night={night}
            preferences={preferences}
            openHarness={installations?.harness === false ? undefined : openHarness}
            renderModelSettings={installations?.harness === false ? undefined : renderModelSettings}
            conversations={monitor.conversations}
            openSession={openSession} chat={chatBridge}
            processes={monitor.processes}
            health={monitor.health}
            ready={monitor.ready ?? monitor.sessions.length > 0}
            focus={focus}
            restore={restore}
            onRestored={() => setRestore(undefined)}
            onFocus={focusOn}
            onOpenSession={openWhole}
            onOpenSettings={goSettings}
            projectUsage={projectUsage}
            dispatch={dispatchOn}
            usage={monitor.usage}
            onOpenDetail={item => { stopOpening(); setMonitorId(item.id); setSelectedPath(undefined) }}
            autoloop={activeAutoloop}
            requests={requests}
            resume={resume}
            points={orderedPoints}
            activeWaiting={activeWaiting}
            opening={trayFocus && 'session' in trayFocus && trayFocus.origin ? { missing: trayFocus.missing === true, onStop: () => { stopOpening(); goBack(trayFocus.origin!) } } : undefined}
            onClearFocus={() => {
              stopOpening()
              if (focus?.trayOrigin) goBack(focus.trayOrigin)
              setRestore(focus?.originPosition)
              setFocus(undefined)
            }}
            onFilter={chooseFilter}
            onOpenFile={setSelectedPath}
            onBack={() => { setMonitorId(undefined); setSelectedPath(undefined) }}
          />
          </ExplainProvider>
        )}
        {monitor === undefined && (
          <div className={css.workflowBody} data-all-collapsed={stepsOpen || traceOpen ? undefined : ''}>
            <div className={stepsOpen ? css.stepsPane : `${css.stepsPane} ${css.paneCollapsed}`} data-workbench-steps-pane="" data-collapsed={stepsOpen ? undefined : ''}>
              <PaneToggle open={stepsOpen} label={t('section.steps')} onToggle={() => setStepsOpen(open => !open)} />
              {stepsOpen && <ol className={css.steps}>
                {activity.steps.map((step, index) => {
                  const active = step.status === 'active'
                  const waiting = step.status === 'waiting'
                  return (
                    <li
                      key={step.id}
                      className={active ? css.stepActive : waiting ? `${css.step} ${css.stepWaiting}` : css.step}
                      data-workbench-step={step.id}
                      data-status={step.status}
                      aria-current={active ? 'step' : undefined}
                    >
                      <span className={css.marker} aria-hidden="true">
                        {step.status === 'done'
                          ? <IconCheckCircleFillMedium size={16} />
                          : <span className={step.status === 'active' ? css.dotActive : css.dotWaiting} />}
                      </span>
                      <div>
                        <div className={css.stepMain}>
                          <span className={css.stepIndex}>{index + 1}</span>
                          <span className={css.stepTitle}>{stepTitle(step, t)}</span>
                          <span className={css.stepStatus}>{t(STATUS_KEY[step.status])}</span>
                          {step.time !== undefined && <time className={css.stepTime} dateTime={step.time}>{step.time}</time>}
                        </div>
                        {step.detail !== undefined && step.path !== undefined && (
                          <p className={css.stepDetail}>{t(step.detail === 'writing' ? 'step.detail.writing' : 'step.detail.editing', { path: step.path })}</p>
                        )}
                      </div>
                    </li>
                  )
                })}
              </ol>}
            </div>
            <div className={traceOpen ? css.tracePane : `${css.tracePane} ${css.paneCollapsed}`} data-workbench-trace-pane="" data-collapsed={traceOpen ? undefined : ''}>
              <PaneToggle open={traceOpen} label={t('section.trajectory')} onToggle={() => setTraceOpen(open => !open)} />
              {traceOpen && <ol className={css.trace}>
                {activity.trace.map((event) => {
                  const Icon = TRACE_ICON[event.action]
                  const path = openablePath(event, activity.files)
                  const row = (
                    <>
                      <Icon size={14} />
                      <span className={css.kind}>{event.kind}</span>
                      <span className={css.traceBody}>{traceBody(event, t)}</span>
                      <time className={css.traceTime} dateTime={event.time}>{event.time}</time>
                    </>
                  )
                  return (
                    <li key={event.id} className={css.traceRow} data-workbench-trace={event.id} data-status={event.status}>
                      {path === undefined ? row : (
                        <button
                          type="button"
                          className={css.traceOpen}
                          aria-current={file?.path === path ? 'true' : undefined}
                          aria-label={t('trajectory.open', { path })}
                          data-workbench-open-file={path}
                          onClick={() => setSelectedPath(path)}
                        >
                          {row}
                        </button>
                      )}
                    </li>
                  )
                })}
              </ol>}
            </div>
          </div>
        )}
        {monitor === undefined && <div className={css.composer} data-workbench-composer="">
          <SessionProvider session={session} empty={() => renderSlot('workbench.composer', {})}>
            {renderSlot('workbench.composer', {})}
          </SessionProvider>
        </div>}
      </section>
      {monitor === undefined && (
        <section className={css.editor} aria-label={t('editor.label')} data-workbench-editor-file={file?.path ?? ''}>
          <div className={`${css.editorHead} ${css.tabBar} ${css.paneTop}`} data-window-drag>
            {shownFiles.length > 1 ? (
              <div className={css.tabs} role="tablist" aria-label={t('editor.tabs')}>
                {shownFiles.map(item => (
                  <button
                    key={item.path}
                    type="button"
                    role="tab"
                    className={css.tab}
                    aria-label={fileName(item)}
                    aria-selected={file?.path === item.path}
                    data-workbench-file-tab={item.path}
                    onClick={() => setSelectedPath(item.path)}
                  >
                    {item.badge !== '' && <span className={css.badge}>{item.badge}</span>}
                    <span className={css.tabPath}>{fileName(item)}</span>
                  </button>
                ))}
              </div>
            ) : (
              <>
                {file !== null && file.badge !== '' && <span className={css.badge}>{file.badge}</span>}
                <span className={css.tabPath}>{file?.path ?? ''}</span>
              </>
            )}
          </div>
          {file === null ? (
            <p className={css.empty}>{t('editor.empty')}</p>
          ) : (
            <>
              <p className={css.crumbs}>
                {file.crumbs.map((crumb, index) => (
                  <span key={`${index}-${crumb}`} className={css.crumb}>
                    {index > 0 && <IconChevronRightOutlineMedium size={12} />}
                    {crumb}
                  </span>
                ))}
              </p>
              <div className={css.codeScroll}>
                {file.lines.map((line, index) => {
                  const lineNo = index + 1
                  return (
                    <div key={lineNo} className={css.codeLine}>
                      <span className={css.lineNo}>{lineNo}</span>
                      <code className={css.lineCode}>
                        {sourceTokens(line).map((value, tokenIndex) => (
                          <span key={tokenIndex} className={css[tokenKind(value)]}>{value}</span>
                        ))}
                      </code>
                      {file.annotated.includes(lineNo) && <span className={css.annotation}>{t('editor.written')}</span>}
                    </div>
                  )
                })}
              </div>
              <p className={css.statusBar}>
                <span className={css.statusCursor}>{t('editor.cursor', { line: file.cursorLine, column: file.cursorColumn })}</span>
                <span className={css.statusGroup}>
                  <span>{t('editor.encoding')}</span>
                  <span>{t('editor.newlines')}</span>
                  <span>{t('editor.indent')}</span>
                </span>
              </p>
            </>
          )}
        </section>
      )}
      {monitor === undefined && (
        <div
          className={css.handle}
          role="separator"
          aria-orientation="vertical"
          aria-label={t('resize.label')}
          aria-valuemin={valueMin}
          aria-valuemax={valueMax}
          aria-valuenow={rendered}
          tabIndex={0}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onLostPointerCapture={onLostPointerCapture}
          onKeyDown={onKeyDown}
        />
      )}
      {monitor !== undefined && container > 0 && <PaneSplit pane="rail" axis="x" label={t('resize.rail')} fit={railFit}
        onResize={px => changeLayout(resizePane(layout, 'rail', px, shellBox))} onReset={() => changeLayout({ ...layout, rail: DEFAULT_LAYOUT.rail })} />}
      <AutoloopConfirm state={autoloop} t={t} />
    </div>
  )
}
