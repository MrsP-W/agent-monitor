import { sessionDecisionLifetime } from '../../shared/chat-decision.ts'
import { equalFields } from './monitor/equal.ts'
import { MinuteText } from './monitor/minute.ts'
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
import { abbreviateConversation } from './monitor/parse.ts'
import { searchMonitor, searchSnippet, shownHits } from './monitor/search.ts'
import { ACTIVITY_SLOT_MS, RECENT_MS, commandDescription, groupRecentEvents, recentActivity, recentTotals, stepCommand } from './monitor/events.ts'
import { runningActivity, type RunningItem } from './monitor/running.ts'
import { runningToolStep, streamArrival, streamId, streamIdentities, toolSummary, type ToolActivity } from './monitor/stream.ts'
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
import { isWaiting, OriginalText, SourceLabel, StuckDeck, useResume } from './StuckDeck.tsx'
import { ExplainProvider, useExplain, type ExplainBridge } from './Explain.tsx'
import { activityExplainSnapshot } from './monitor/explain-text.ts'
import { currentSessionIssues, isMainSession, mainSessionCounts } from './monitor/model.ts'
import { dismissedSnapshot, subscribeDismissed } from './monitor/dismissed.ts'
import { awayItems, useAwayPeriod } from './monitor/away.ts'
import { projectPath } from './monitor/project-usage.ts'
import { AwaySummary } from './AwaySummary.tsx'
import { ProjectUsagePage } from './ProjectUsagePage.tsx'
import { MonitorBackups } from './MonitorBackups.tsx'
import { DispatchPage } from './DispatchPage.tsx'
import { DefaultRoles } from './DispatchRoles.tsx'
import { chatSessions, MAX_SHOWN, mergedOutput, streamRowId, sessionIssues, unlistedSessions, nativePoints, nextChatExpiry, RECENT_CHAT_MS, recentOutput, recentSessions, sessionRequests, shownSessions, stuckPoints, type StuckPoint } from './monitor/stuck.ts'
import { whenText } from './monitor/auto-view.ts'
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
  /** 派活记录和新项目入口；缺省或本机没装派活脚本时不出现「调度」。 */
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

function isOnlyPath(value: string): boolean {
  return value !== '' && !/\s/u.test(value) && (value.includes('/') || value.includes('\\'))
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

type SessionTitle = { title: string; started?: string }
/** 一起列出的几个会话各叫什么。同一个助手在同一项目里有几个同名的，再写上各自什么时候开始；对话、调度中心和事件列表共用。 */
function sessionTitles(sessions: Iterable<MonitorSession>, catalog: readonly MonitorSession[], t: WorkbenchText): ReadonlyMap<string, SessionTitle> {
  const named = [...new Map([...sessions].map(session => [session.id, session])).values()].map(session => {
    const title = displayName(session, catalog)
    return { session, title, key: JSON.stringify([session.agent, session.cwd, title]) }
  })
  const seen = new Map<string, number>()
  for (const { key } of named) seen.set(key, (seen.get(key) ?? 0) + 1)
  return new Map(named.map(({ session, title, key }) => [session.id,
    { title, ...(session.startedAt > 0 && seen.get(key)! > 1 && { started: t('monitor.startedAt', { time: messageClock(session.startedAt, t) }) }) }]))
}
/** 名字和开始时间写成一句。 */
const fullTitle = ({ title, started }: SessionTitle, t: WorkbenchText) => started ? t('monitor.titleStarted', { title, started }) : title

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
function stepLabel(step: MonitorStep): string {
  return safeToolText(describeStep(step))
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

/** 多久看一次有没有群在等回话。 */
export const DISPATCH_NAV_MS = 15_000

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
    for (const { session, issue } of sessionIssues(catalog, stuckPoints(catalog, requests.waitingMessages, requests.owners, [], conversations ?? {}, {}, now), tasks ?? [], now)) {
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
  status?: 'monitor.fileWorking' | 'monitor.fileRecorded'
}

function previewText(text: string): string {
  const line = text.replace(/\s+/gu, ' ').trim()
  return line.length > 96 ? `${line.slice(0, 96)}…` : line
}

/** One input or output table. Only the selected page is mounted. */
function IoTable({
  rows, now, empty, t, onOpenFile, selectedPath, openable,
}: {
  rows: readonly TableRow[]
  now: number
  empty: string
  t: WorkbenchText
  onOpenFile: (path: string) => void
  selectedPath: string | undefined
  openable: readonly string[]
}) {
  return (
    <div className={css.ioTableWrap}>
      <table className={css.ioTable}>
        <thead>
          <tr>
            <th>{t('monitor.col.time')}</th>
            <th>{t('monitor.col.file')}</th>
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
              <td>{row.status !== undefined && <span className={css.fileState} data-working={row.status === 'monitor.fileWorking'}>{t(row.status)}</span>}{row.content !== '' ? previewText(row.content) : row.status === undefined ? t('monitor.elapsed.none') : ''}</td>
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
        {count > 0 && <> <b aria-label={`${count} 个卡点`}>{count}</b></>}</button>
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

function ActivityFlow({ sessions, catalog, ready, now, night, focusedAgent, runningState, waiting, issues, unlinked, filter, scope, onFocus, t }: {
  sessions: readonly MonitorSession[]
  catalog: readonly MonitorSession[]
  ready: boolean
  now: number
  night: boolean
  runningState: ReturnType<typeof runningActivity>
  focusedAgent: MonitorSession['agent'] | undefined
  /** 还在等使用者批准或回答的卡点。 */
  waiting: readonly StuckPoint[]
  /** 和“需要关注”菜单同一份清单，出错只认这里面的错误项。 */
  issues: ReturnType<typeof sessionIssues>
  /** 是否把没关联到会话的中台请求算进“等你”：只有“全部”视图算。 */
  unlinked: boolean
  filter: MonitorBoardProps['filter']
  onFocus: MonitorBoardProps['onFocus']
  /** 筛选和搜索的范围，变了的那一轮不冒尖峰。 */
  scope: string
  t: WorkbenchText
}) {
  const expandButton = useRef<HTMLButtonElement>(null)
  const closeButton = useRef<HTMLButtonElement>(null)
  const wasExpanded = useRef(false)
  const [expanded, setExpanded] = useState(false)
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
  // 记录从全部已启用来源里取，再按当前筛选分出要显示的：被筛选挡住的也要进“已见”基线。
  const recordedAll = useMemo(() => catalog.flatMap(session => session.steps.map(step => ({ session, step })))
    .filter(({ step }) => step.atRecorded !== false && Number.isFinite(step.at) && step.at > 0)
    .sort((a, b) => b.step.at - a.step.at), [catalog])
  const counts = useMemo(() => mainSessionCounts(catalog), [catalog])
  const shownIds = useMemo(() => new Set(sessions.map(session => session.id)), [sessions])
  const recorded = useMemo(() => recordedAll.filter(({ session }) => shownIds.has(session.id)), [recordedAll, shownIds])
  const recent = recorded.filter(({ step }) => step.at <= at && at - step.at < RECENT_MS)
  useEffect(() => {
    if (!foreground) return
    let next = Infinity
    for (const { step } of recorded) {
      const boundary = step.at > at ? step.at : step.at + RECENT_MS
      if (boundary > at) next = Math.min(next, boundary)
    }
    for (const session of sessions) {
      const boundary = 60 * MINUTE_MS + 1 - activityAge(session, at)
      if (boundary > 0) next = Math.min(next, at + boundary)
    }
    // 活动图里还有东西时，每过一格左移一次。
    if (recent.length) next = Math.min(next, (Math.floor(at / ACTIVITY_SLOT_MS) + 1) * ACTIVITY_SLOT_MS)
    if (!Number.isFinite(next)) return
    const timer = setTimeout(() => setCheckedAt(Date.now()), Math.min(next - at, 2_147_483_647))
    return () => clearTimeout(timer)
  }, [foreground, recorded, recent.length, sessions, at])
  const activity = recentActivity(recent, dispatchSources, at)
  // 正在干活的按哪家排，同一家里刚有动静的在前。
  const running = runningState.items.filter(item => item.session ? shownIds.has(item.session.id) : unlinked || item.agent === filter)
    .sort((a, b) => dispatchSources.indexOf(a.agent) - dispatchSources.indexOf(b.agent) || (b.session?.activityAt ?? 0) - (a.session?.activityAt ?? 0))
  const errored = erroredSessions(issues, runningState.ids)
  const toEvent = ({ session, step }: (typeof recordedAll)[number]): DispatchEvent => ({
    key: `${session.id}\u0000${step.id}\u0000${step.status}\u0000${step.at}`, at: step.at, source: dispatchSources.indexOf(session.agent),
    // 命令原文不进画面：有说明写说明，没有就写在做哪类事；文件只留文件名，并和别处一样脱敏。
    text: stepLabel(step).slice(0, 36),
    status: step.status === 'error' ? 'error' : step.status === 'running' ? 'running' : 'done',
  })
  const fresh: (DispatchEvent & { shown: boolean })[] = []
  for (const item of recordedAll) {
    if (item.step.at > at) continue
    if (at - item.step.at >= MINUTE_MS) break
    fresh.push({ ...toEvent(item), shown: shownIds.has(item.session.id) })
  }
  const loose = { codex: 0, antigravity: 0, claude: 0 }
  for (const item of runningState.items) if (!item.session) loose[item.agent]++
  const last: Partial<Record<MonitorSession['agent'], number>> = {}
  // 从新到旧排着，三家都找到就不用再往下翻。
  for (const { session, step } of recordedAll) {
    if (step.at <= at) last[session.agent] ??= step.at
    if (Object.keys(last).length === dispatchSources.length) break
  }
  const titles = sessionTitles([...running.flatMap(item => item.session ?? []), ...waiting.flatMap(point => point.session && shownIds.has(point.session.id) ? point.session : []),
    ...errored.flatMap(({ session }) => shownIds.has(session.id) ? session : [])], catalog, t)
  const model = dispatchModel({
    order: dispatchSources,
    names: { codex: t(agentKey('codex')), antigravity: t(agentKey('antigravity')), claude: t(agentKey('claude')) },
    catalog, counts, sessions, running: runningState.counts, loose, last, active: runningState.items.length, focused: focusedAgent, scope, unlinked,
    title: session => titles.get(session.id)!.title, started: session => titles.get(session.id)!.started,
    errored,
    // 每条等待用卡片上同样的说法：原生的批准、选择、确认计划各是各的，其余是回答、决定或确认。
    waiting: waiting.map(point => ({
      session: point.session, at: point.at,
      label: point.kind === 'native' ? nativeLabels[point.native.kind] : t(point.kind === 'request' ? (point.card?.kind === 'notice' ? 'deck.notice' : 'deck.ask') : 'deck.question'),
      ...(!point.session && { title: safeToolText(point.card?.title ?? point.text) }),
    })),
    eventCount: recent.length, events: recent.slice(0, 30).map(toEvent), fresh,
  })
  return <article className={`${css.chartCard} ${css.flowCard}`} data-monitor-region="activity" data-recorded-events={recent.length}>
    <div className={css.cardHead}><h3 className={css.cardHeading}>调度中心</h3>
      <button ref={expandButton} type="button" className={css.opsExpand} aria-label="放大查看" title="放大查看" onClick={() => setExpanded(true)}><span aria-hidden="true">↗</span></button>
    </div>
    <div className={css.opsPreview}>
      <div className={expanded ? css.opsOverlay : css.opsFrame} data-window-drag-exclude={expanded ? '' : undefined} role={expanded ? 'dialog' : undefined} aria-label={expanded ? '调度中心放大视图' : undefined}>
        {expanded && <button ref={closeButton} type="button" className={css.opsClose} onClick={() => setExpanded(false)}>返回监控</button>}
        <DispatchWave model={model} activity={activity} detailed={expanded} night={night} visible={visible} foreground={foreground} ready={ready}>
          {running.length > 0 && <ol className={css.eventLives} aria-label={t('monitor.runningNow')}>{running.map(item => <RunningRow key={item.session?.id ?? item.pid} item={item}
            name={item.session && titles.get(item.session.id)} now={now} t={t} onFocus={(session, at) => { setExpanded(false); onFocus(session, undefined, undefined, at) }} />)}</ol>}
        </DispatchWave>
      </div>
    </div>
  </article>
}

type ReadingAnchor = { id: string; offset: number }
type TrayOrigin = Pick<MonitorBoardProps, 'page' | 'filter' | 'ioPage'> & { query: string; monitorId: string | undefined; selectedPath: string | undefined }
type NativeCardFocus = { decisionId: string; openFailed?: true }
type ConversationFocus = Partial<NativeCardFocus> & {
  sequence: number
  sessionId: string
  stepId?: string
  messageId?: string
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
    {open && item.call?.text && <><p>{t('monitor.streamInput')}</p><StreamBody text={item.call.text} t={t} code /></>}
    {open && item.result && <><p>{t('monitor.streamResult')}</p><StreamBody text={item.result.text || t('monitor.streamNoBody')} t={t} code /></>}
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

/** The running line drops in at the top when it appears in a stream already on screen. Its step number then changes in place. */
function RunningLine({ enter, children }: { enter: boolean; children: ReactNode }) {
  const [entered] = useState(enter)
  return <p data-stream-running="" data-enter={entered ? '' : undefined} className={css.streamRunning}>
    <span className={css.streamRunningDot} aria-hidden="true" />{children}
  </p>
}

type ToolGroupProps = {
  items: readonly ToolActivity[]
  t: WorkbenchText
  focus: ConversationFocus | undefined
  streamId: string
  /** Call ids of questions the owner has not answered. */
  flagged: boolean
  /** 这一行是否是某个会话一段连续内容的第一行。 */
  start: boolean
  /** 这一行排在一段最前面时，写出是哪个会话。 */
  from?: MonitorSession | undefined
  title?: string | undefined
}
/** 一行上方的分界：run 是换了会话，turn 是同一会话里更早的一轮。 */
type StreamEdge = 'run' | 'turn' | undefined

/** Grouping rebuilds the item list on every read; the records inside keep their identity. */
function sameToolGroup(before: ToolGroupProps, after: ToolGroupProps): boolean {
  return before.t === after.t && before.focus === after.focus && before.streamId === after.streamId && before.flagged === after.flagged && before.start === after.start &&
    before.title === after.title && before.from?.id === after.from?.id && before.from?.cwd === after.from?.cwd &&
    before.items.length === after.items.length &&
    before.items.every((item, index) => item.call === after.items[index]!.call && item.result === after.items[index]!.result)
}

const ToolGroup = memo(function ToolGroup({ items, t, focus, streamId, flagged, start, from, title }: ToolGroupProps) {
  const group = useRef<HTMLDetailsElement>(null)
  useLayoutEffect(() => {
    const target = group.current?.querySelector<HTMLDetailsElement>('[data-focus-message="true"]')
    if (target && group.current) { group.current.open = true; target.open = true }
  }, [focus?.sequence])
  const failed = (item: ToolActivity) => item.result?.status === 'error' || item.call?.status === 'error'
  const failures = items.filter(failed).length
  const state = items.some(item => (item.result?.status ?? item.call?.status) === 'running') ? 'status.active'
    : items.some(item => !item.result && !failed(item) && item.call?.status !== 'done') ? 'monitor.streamAwaiting' : 'monitor.streamReturned'
  return <details className={css.toolGroup} ref={group} data-stream-id={streamId} data-edge={start ? 'run' : undefined}>
    <summary>{from && <SourceLabel session={from} cwd={from.cwd} title={title} t={t} />}<span className={css.toolGroupTitle}>{t('monitor.streamSteps', { count: items.length })} · {failures > 0
      ? <b data-error="">{t('monitor.streamFailed', { count: failures })}</b> : t(state)}</span>
      {flagged && <b className={css.stuckFlag}>▲ 停在这里等你</b>}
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

const ChatMessage = memo(function ChatMessage({ message, session, rowId, waiting, focused, t, head, title, edge, live, isAnchor }: {
  message: MonitorMessage; session: MonitorSession; rowId: string; waiting: boolean; focused: boolean; t: WorkbenchText
  /** 一段里第一条消息写出处，同一会话接着的消息只写时间。 */
  edge: StreamEdge; head: boolean; title: string | undefined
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
    <header>{head && <SourceLabel session={session} cwd={session?.cwd} title={title} t={t} />}
      {user && text !== '' && <span className={css.chatWho}><strong>{t('monitor.chatUser')}</strong></span>}
      <time>{time}</time>
      {waiting && <b className={css.stuckFlag}>▲ 停在这里等你</b>}</header>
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
  && a.rowId === b.rowId && a.t === b.t && a.waiting === b.waiting && a.focused === b.focused && a.head === b.head && a.title === b.title && a.edge === b.edge && a.live === b.live && a.isAnchor === b.isAnchor)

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
  timeline?: { since: number; held: ReadonlySet<string> }
}
function ConversationPanel({ onHold, runningState, catalog, shown, unlisted, opening, filter, conversations, focus, onClearFocus, onOpenDetail, restore, onRestored, onFilter, t, now, agents,
  autoloop, chat, openSession, processes, reading, points, resume, noAssistants, notice }: Pick<MonitorBoardProps, 'onHold' | 'runningState' | 'catalog' | 'shown' | 'unlisted' | 'opening' | 'filter' | 'conversations' | 'focus' | 'onClearFocus' | 'onOpenDetail' | 'restore' | 'onRestored' | 'onFilter' | 't' | 'now' | 'agents' | 'autoloop' | 'chat' | 'openSession' | 'processes' | 'noAssistants'> & {
  reading: Reading; points: readonly StuckPoint[]; resume: ReturnType<typeof useResume>; notice?: ReactNode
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
    if (timeline && trailing) reading.timeline = { since, held: new Set(entries.map(row => row.id)) }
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
  /** 最新在上时，同一会话连着的几行算一段：段首留出间隔，段里第一条消息写出处。 */
  const runs = useMemo(() => {
    const edges = new Map<string, StreamEdge>()
    const heads = new Set<string>()
    const latest = new Map<string, string>()
    let top: string | undefined
    let session: string | undefined
    let unnamed = false
    // 一轮里用户那条排在最下面，它下方的下一条消息就是更早的一轮。
    let asked = false
    for (const row of ordered) {
      if (row.sessionId !== session) { session = row.sessionId; unnamed = true; asked = false; edges.set(row.id, 'run') }
      // 几个会话交错时，工具行也可能排在一段的最前面，由它标出处。
      if (row.entry.kind !== 'message') { if (unnamed && !focus) { heads.add(row.id); unnamed = false } continue }
      if (unnamed) { heads.add(row.id); unnamed = false }
      if (messageNote(row.entry.message, visible.find(item => item.id === row.sessionId)!.agent)?.body === '') continue
      top ??= row.id
      if (asked && !edges.has(row.id)) edges.set(row.id, 'turn')
      asked = row.entry.message.role === 'user'
      if (!latest.has(row.sessionId)) latest.set(row.sessionId, row.id)
    }
    return { edges, heads, latest, top }
  }, [ordered, visible, focus])
  const listed = useMemo(() => new Set(entries.map(row => row.sessionId)), [entries])
  /** 同一项目常有几个会话同时在跑，交错时光写项目名分不清。 */
  const titles = useMemo(() => new Map([...sessionTitles([...visible, ...running.map(item => item.session)], catalog, t)].map(([id, entry]) => [id, fullTitle(entry, t)])), [visible, running.map(item => item.session.id).join('\n'), catalog, t])
  const titleOf = (session: MonitorSession) => focus ? undefined : titles.get(session.id)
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
    if (el && first && 'scrollIntoView' in first) {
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
  }, [views, entries, loaded, animated])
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
  return <section className={css.conversation} data-monitor-region="conversation">
    <div className={css.chatHead}>
      <h3 className={css.cardHeading}>{t('monitor.chat')}</h3>
      <SourceStatusBar runningState={runningState} agents={agents} filter={filter} onSelect={onFilter} t={t} waiting={waiting} />
    </div>
    {notice}
    <StuckDeck nativeFocus={focus} openSession={openSession} processes={processes} points={focus ? points.filter(point => point.session?.id === focus.sessionId) : points} resume={resume} chat={chat} hub={autoloop} filter={filter} t={t} now={now} showAll={() => onFilter('all')} />
    {opening && <div className={css.focusNote}><span role="status">{t(opening.missing ? 'monitor.openingMissing' : 'monitor.opening')}</span>
      <button type="button" onClick={opening.onStop}>{t(opening.missing ? 'monitor.returnToOrigin' : 'monitor.openingStop')}</button></div>}
    {focus && <div className={css.focusNote}><span>{!activeConversation ? t(selectedReadError ? 'monitor.chatError' : 'monitor.chatLoading') : focus.whole ? t('monitor.focusSession', { title: displayName(current!, catalog) }) : focus.messageId && !exact ? t('monitor.focusOutside') : exact ? t('monitor.focused') : outside ? t('monitor.focusOutside') : noTime || timed.length === 0 ? t('monitor.focusNoTime') : !user || !assistant ? t('monitor.focusPartial') : t('monitor.focused')}</span>{focus.whole && current && <button type="button" onClick={() => onOpenDetail(current)}>{t('monitor.sessionDetail')}</button>}<button type="button" aria-label={t(focus.trayOrigin ? 'monitor.returnToOrigin' : 'monitor.returnAll')} onClick={onClearFocus}>{t(focus.trayOrigin ? 'monitor.returnToOrigin' : focus.whole ? 'monitor.returnAll' : 'monitor.showAll')}</button></div>}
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
    <div className={css.chatViewport} ref={viewport} role="log" tabIndex={0} aria-label={t('monitor.chat')}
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
      {running.length > 0 && <div className={css.streamRunningList}>{running.map(item => {
        const step = runningToolStep(item.session)
        const label = step === undefined ? t('monitor.executing') : t('monitor.streamRunning', { step })
        return <RunningLine key={item.session.id} enter={animated && known.current?.sessionId === loaded}>
          {running.length > 1 || !listed.has(item.session.id) ? titles.get(item.session.id) + ' · ' + label : label}
        </RunningLine>
      })}</div>}
      {ordered.map(({ sessionId, entry, id }) => {
        const session = visible.find(item => item.id === sessionId)!
        if (entry.kind === 'tools') {
          const flagged = entry.items.some(item => item.call?.callId && waitingCalls.has(streamRowId(sessionId, item.call.callId)))
          return <ToolGroup key={id} streamId={id} items={entry.items} t={t} focus={focus} flagged={flagged} start={runs.edges.get(id) === 'run'} from={runs.heads.has(id) ? session : undefined} title={runs.heads.has(id) ? titleOf(session) : undefined} />
        }
        const message = entry.message
        return <ChatMessage key={id} rowId={id} session={session} message={message} t={t}
          isAnchor={isAnchor} waiting={waitingMessages.has(id)} edge={runs.edges.get(id)} head={runs.heads.has(id)} title={runs.heads.has(id) ? titleOf(session) : undefined}
          live={id === runs.top || (runs.latest.get(sessionId) === id && runningState.ids.has(sessionId))}
          focused={!!focus && (message.id === exact?.id || message.id === user?.id || message.id === assistant?.id
            || (focusedNotification !== undefined && message.notificationOffset === focusedNotification))} />
      })}
      {!entries.length && (noAssistants ? <div className={css.chatNote}>
        <strong>{t('monitor.onboardingTitle')}</strong><p>{t('monitor.onboardingBody')}</p>
        <div className={css.installLinks}>
          <InstallLink href="https://github.com/openai/codex">{t('monitor.installCodex')}</InstallLink>
          <InstallLink href="https://claude.com/claude-code">{t('monitor.installClaude')}</InstallLink>
          <InstallLink href="https://antigravity.google">{t('monitor.installAntigravity')}</InstallLink>
        </div>
      </div> : <p className={css.chatNote}>{t(selectedReadError ? 'monitor.chatError' : visible.length && !views.length ? 'monitor.chatLoading' : 'monitor.chatEmpty')}</p>)}
      {views.some(view => view.limited) && <p className={css.chatEnd}>{t('monitor.chatLimited')}</p>}
      {!focus && unlisted > 0 && <p className={css.chatEnd}>{t('monitor.chatUnlisted', { count: unlisted })}</p>}
    </div>
  </section>
}

function unlinkedLabel(item: Extract<RunningItem, { pid: number }>, t: WorkbenchText) {
  const project = item.cwd ? pathTail(item.cwd) : ''
  const title = item.title ? safeToolText(item.title) : ''
  return [t(agentKey(item.agent)), project, title && title !== project ? title : '',
    title ? t('monitor.lane.running') : t('monitor.unlinkedRun'), 'PID ' + item.pid].filter(Boolean).join(' · ')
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
  if (!item.session) return <li className={css.eventLive} data-agent={item.agent} data-event-state="running"><div className={css.eventLiveLine}><i className={css.agentMark} aria-hidden="true" />{unlinkedLabel(item, t)}</div></li>
  const session = item.session
  const { title, started } = name!
  const project = pathTail(session.cwd)
  const agent = t(agentKey(item.agent))
  const source = [agent, project !== title ? project : ''].filter(Boolean).join(' · ')
  const last = session.activityAt || session.lastRecordedAt
  const step = session.steps.at(-1)
  return <li className={css.eventLive} data-agent={item.agent} data-event-state="running">
    <div className={css.eventLiveLine}>
      <i className={css.agentMark} aria-hidden="true" />
      <button type="button" className={css.eventLiveOpen} data-running-session={session.id} onClick={() => onFocus(session, last)}>
        <span className={css.eventLiveName}><span>{title}</span>{started && <span className={css.startedAt}>{started}</span>}</span>
        <span className={css.eventLiveStep}><span>{source}{step && ' · '}</span>{step && <b>{stepLabel(step)}</b>}</span>
        <span className={css.eventLiveAge}>{last && last <= now ? <MinuteText now={now} format={at => runText(turnStartedAt(session), last, at, t)} /> : t('monitor.lane.running')}</span>
      </button>
      <ActivityExplain session={session} t={t} />
    </div>
  </li>
}

/** 运行行右侧的「在干什么」和它下面的结果区。按钮在整行的跳转按钮之外，点它不跳转。 */
function ActivityExplain({ session, t }: { session: MonitorSession; t: WorkbenchText }) {
  const explain = useExplain('activity:' + session.id, views => {
    const {cwd, parts, lastActivityAt} = activityExplainSnapshot(session, views?.[session.id], Date.now())
    return {request: {kind: 'activity', cwd, parts}, lastActivityAt}
  }, t)
  if (!explain) return null
  return <>
    <button type="button" className={css.explainButton} aria-expanded={explain.open} onClick={explain.toggle}>{t(explain.open ? 'explain.activityClose' : 'explain.activity')}</button>
    {explain.panel}
  </>
}

type MonitorBoardProps = {
  noAssistants: boolean
  runningState: ReturnType<typeof runningActivity>
  /** 各模块存下的尺寸，以及改动它的入口。 */
  layout: PaneLayout
  onLayout: (next: PaneLayout) => void
  resumeTasks?: MonitorSnapshot['resumeTasks']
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
  ioPage: 'input' | 'output'
  onIoPage: (page: 'input' | 'output') => void
  processes: MonitorSnapshot['processes']
  ready: boolean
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
  onFocus: (session: MonitorSession, step?: MonitorStep, messageId?: string, messageAt?: number, native?: NativeCardFocus) => void
  /** Unanswered agent-autoloop cards; absent where the host has no hub connection. */
  autoloop?: AutoloopState | undefined
  /** Sends text to a session; absent where the host cannot. */
  openSession?: WorkbenchShellProps['openSession']
  chat?: ChatBridge | undefined
  onClearFocus: () => void
  onOpenSession: (session: MonitorSession) => void
  onOpenSettings: () => void
  projectUsage?: WorkbenchShellProps['projectUsage']
  /** 已确认装了派活脚本时才有。 */
  dispatch?: { bridge: NonNullable<WorkbenchShellProps['dispatch']>; initial: import('../../shared/dispatch.ts').GroupsSnapshot } | undefined
  usage: MonitorSnapshot['usage']
  onOpenDetail: (session: MonitorSession) => void
  onFilter: (next: 'all' | 'codex' | 'antigravity' | 'claude', showConversation?: boolean) => void
  onOpenFile: (path: string) => void
  onBack: () => void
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
  return <>
    <button type="button" className={css.eventMore} aria-expanded={open} aria-label={t(open ? 'monitor.eventCollapse' : 'monitor.eventExpand', { n: items.length })}
      onClick={() => setOpen(!open)}>×{items.length}</button>
    {open && <ol className={css.eventRecords}>{items.map(item => <li key={item.id}>
      <button type="button" data-workbench-trace={item.id} aria-current={selected === item.id ? 'true' : undefined}
        onClick={() => onSelect(item.id)}><span>{item.time}</span> <span>{item.label}</span></button>
    </li>)}</ol>}
  </>
}

function RecentEvents({ sessions, catalog, runningState, now, t, focus, onFocus, scope, ready, attentionMenu }: Pick<MonitorBoardProps,
  'sessions' | 'catalog' | 'runningState' | 'now' | 't' | 'focus' | 'onFocus' | 'ready'> & { scope: string; attentionMenu: ReactNode }) {
  const { timed, latest } = useMemo(() => {
    const timed = sessions.flatMap(session => session.steps.map(step => ({ session, step })))
      .filter(({ step }) => Number.isFinite(step.at) && step.at > 0)
    return { timed, latest: timed.reduce((at, { step }) => Math.max(at, step.at), 0) }
  }, [sessions])
  // A clock tick changes the event list only when a recorded timestamp crosses into view.
  const through = latest <= now ? latest : timed.reduce((at, { step }) => step.at <= now ? Math.max(at, step.at) : at, 0)
  const recorded = useMemo(() => through === latest ? timed : timed.filter(({ step }) => step.at <= through), [timed, latest, through])
  const today = new Date(now).toDateString()
  const groups = useMemo(() => groupRecentEvents(recorded, 40), [recorded])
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
  const totals = recentTotals(recorded, now)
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
  const select = (id: string) => { const found = recorded.find(({ session, step }) => `${session.id}:${step.id}` === id); if (found) onFocus(found.session, found.step) }
  return (
    <section className={css.eventCard} data-monitor-region="events">
      {pulse > 0 && rows.length > 0 && !reduced && <i key={pulse} className={css.eventBand} aria-hidden="true" />}
      <div className={css.cardHead}><h3 className={css.cardHeading}>{t('monitor.events')}</h3><ScopeLine pulse={pulse} still={reduced || !rows.length} />
        {totals.steps > 0 && <p className={css.cardHint}>{totals.errors > 0 && <><b>{t('monitor.eventErrors', { n: totals.errors })}</b> · </>}{t('monitor.eventSteps', { n: totals.steps })}{totals.files > 0 && <span> · {t('monitor.eventFiles', { n: totals.files })}</span>}</p>}{attentionMenu}</div>
      {rows.length === 0 ? <p className={css.empty}>{t('monitor.noEvents')}</p> : <ol ref={list} className={css.eventList} data-dated={dated ? '' : undefined} aria-label={t('monitor.events')} style={drops.px.size ? { '--event-drop-ms': drops.ms } as CSSProperties : undefined}>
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
                <span className={css.eventSession}>{row.name.title}</span>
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

function AttentionMenu({ attentionItems, cards, openCard, catalog, t, onFocus }: Pick<MonitorBoardProps, 'catalog' | 't' | 'onFocus'> &
  { attentionItems: ReturnType<typeof sessionIssues>; cards: readonly StuckPoint[]; openCard: (id: number) => void }) {
  const titleCounts = new Map<string, number>()
  const rows = attentionItems.map(({ session, issue }) => {
    const step = session.steps.find(candidate => candidate.id === issue.stepId) ?? issue.step
    // 认不出原因的报错，步骤的说明里带着原文。
    const label = issue.kind === 'error' && step?.note ? stepLabel(step) : issue.label ?? (step ? stepLabel(step) : t(issue.kind === 'approval' ? 'monitor.pendingApproval' : 'monitor.latestError'))
    const title = `${displayName(session, catalog)} · ${label}`
    titleCounts.set(title, (titleCounts.get(title) ?? 0) + 1)
    return { session, issue, step, title }
  })
  // Stuck points arrive newest first. An unowned hub request has only its own card identity.
  const owners = new Set<string>()
  const menuCards = cards.filter(({ session }) => {
    if (!session) return true
    if (owners.has(session.id)) return false
    owners.add(session.id)
    return true
  })
  const count = rows.length + menuCards.length
  return count > 0 ? <details className={css.attentionMore} onKeyDown={(event) => { if (isEscape(event)) { event.currentTarget.open = false; event.currentTarget.querySelector('summary')?.focus() } }}>
    <summary>{t('monitor.attention')} · {count}</summary>
    <div className={css.attentionMoreList}>{rows.map(({ session, issue, step, title }, index) => {
      let caption = title
      if (titleCounts.get(title)! > 1) {
        const stamp = issue.at > 0 && issue.timeRecorded !== false ? messageClock(issue.at, t) : t('monitor.issueOrdinal', { n: index + 1 })
        caption = `${stamp} · ${title}`
      }
      const native = issue.native && issue.id ? { decisionId: issue.id } : undefined
      return <button type="button" key={`${session.id}:${issue.id ?? index}`} data-agent={session.agent} title={caption} onClick={(event) => { event.currentTarget.closest('details')?.removeAttribute('open'); onFocus({ ...session, attention: issue }, step, undefined, undefined, native) }}>{issue.kind === 'approval' && <DecisionMark label={t('autoloop.waiting')} />}{caption}</button>
    })}{menuCards.map(({ card, key, session }) => <button type="button" key={key} data-agent={session?.agent} onClick={event => {
      event.currentTarget.closest('details')?.removeAttribute('open')
      openCard(card!.id)
    }}><DecisionMark label={t(card?.kind === 'notice' ? 'deck.notice' : 'deck.ask')} />{session ? t(agentKey(session.agent)) : '自动化中台'} · {safeToolText(card!.title)}</button>)}</div>
  </details> : null
}

function MonitorBoard({
  t, sessions, catalog, shown, unlisted, opening, onHold, selected, filter, page, file, now, night, conversations, runningState,
  ioPage, onIoPage, processes, focus, ready, restore, health, onFilter, onOpenFile, onBack, onFocus, onClearFocus, onOpenSession, onOpenSettings, onOpenDetail, onRestored, preferences,
  noAssistants, agents, allSessions, resumeTasks, widgetUpdatedAt, openHarness, renderModelSettings, eventScope, autoloop, chat, openSession, layout, onLayout, projectUsage, dispatch, usage,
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
  const requests = useSessionRequests({ allSessions, conversations, autoloop })
  const resume = useResume(chat)
  const dismissed = useSyncExternalStore(subscribeDismissed, dismissedSnapshot)
  const points = useMemo(() => stuckPoints(allSessions, requests.waitingMessages, requests.owners, autoloop?.shown ?? [], conversations ?? {}, autoloop?.records, now)
    .filter(point => !point.session || agents.includes(point.session.agent)), [allSessions, requests, autoloop?.shown, autoloop?.records, conversations, now, agents, dismissed])
  const retained: StuckPoint[] = Object.entries(resume.attempts).flatMap(([key, { sessionId, at }]) => {
    const session = catalog.find(item => item.id === sessionId)
    return session && !points.some(point => point.key === key) ? [{ key, session, kind: 'question', at, text: '' }] : []
  })
  const [harnessError, setHarnessError] = useState(false)
  const away = useAwayPeriod()
  const openFile = (path: string) => { onOpenFile(path); onIoPage('output') }
  // 默认分工是设置里的一页：离开设置就收起，回到设置时键盘的位置放回入口上。
  const [defaultRoles, setDefaultRoles] = useState(false)
  useEffect(() => { if (page !== 'settings') setDefaultRoles(false) }, [page])
  const leftRoles = useRef(false)
  useEffect(() => {
    if (defaultRoles || !leftRoles.current) return
    leftRoles.current = false
    document.querySelector<HTMLElement>('[data-default-roles]')?.focus({ preventScroll: true })
  }, [defaultRoles])
  const canDefaultRoles = dispatch?.initial.roles === true
  if (page === 'settings' && defaultRoles && dispatch && canDefaultRoles) {
    return <DefaultRoles bridge={dispatch.bridge} t={t} onBack={() => { leftRoles.current = true; setDefaultRoles(false) }} />
  }
  if (page === 'settings') {
    return <MonitorSettings t={t} preferences={preferences} sessions={allSessions} health={health} processes={processes} time={at => activityTime(at, now, t)}
      widgetUpdatedAt={widgetUpdatedAt} now={now} autoloopConfigured={!!autoloop} onDefaultRoles={canDefaultRoles ? () => setDefaultRoles(true) : undefined}
      backups={dispatch?.bridge.project && dispatch.initial.registry !== 'halted' && <MonitorBackups bridge={dispatch.bridge.project} t={t} now={now} />}>
      {renderModelSettings ? renderModelSettings() : openHarness && <div className={css.harnessSettings}>
        <h3>{t('monitor.harnessModels')}</h3><p className={css.settingsNote}>{t('monitor.harnessHelp')}</p>
        <button type="button" className={css.settingsButton} onClick={() => { void openHarness().then(ok => setHarnessError(!ok), () => setHarnessError(true)) }}>{t('monitor.harnessOpen')}</button>
        {harnessError && <p role="alert">{t('monitor.harnessUnavailable')}</p>}
      </div>}
    </MonitorSettings>
  }
  if (page === 'dispatch' && dispatch) return <DispatchPage bridge={dispatch.bridge} initial={dispatch.initial} t={t} sessions={catalog} titleOf={session => displayName(session, catalog)} onOpenSession={onOpenSession} />
  if (page === 'usage' && projectUsage) return <ProjectUsagePage read={projectUsage} catalog={catalog} agents={agents} t={t} nameOf={session => displayName(session, catalog)} onOpen={onOpenSession} />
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
      status: selected.steps.findLast(step => step.label === item.path && (step.action === 'write' || step.action === 'edit'))?.status === 'running'
        && now >= item.at && now - item.at < 20_000 ? 'monitor.fileWorking' : 'monitor.fileRecorded',
    }))
    const lane = laneOf(selected, now, runningState.ids)
    return (
      <div className={css.detailPage} data-monitor-region="detail">
        <button type="button" className={css.backButton} onClick={onBack}>← {t('monitor.back')}</button>
        <div className={css.detailHeading}>
          <div><p className={css.cardHint}>{t(agentKey(selected.agent))} · {t(originKey(selected.surface))}</p>
            <h3>{displayName(selected, catalog)}</h3></div>
          <span className={css.detailStatus} data-lane={lane}>{t(laneKey(lane))}</span>
          <button type="button" className={css.quietButton} onClick={() => onOpenSession(selected)}>{t('monitor.focusOpen')}</button>
        </div>
        <div className={css.detailGrid}>
          <article className={css.detailCard} data-monitor-region="output" aria-label={t('editor.label')}>
            <div className={css.ioHead}><div className={css.viewSwitch} role="tablist" aria-label={`${t('monitor.input')}/${t('monitor.outputPane')}`}>
              <button type="button" role="tab" className={css.viewButton} aria-selected={ioPage === 'input'} onClick={() => onIoPage('input')}>{t('monitor.input')}</button>
              <button type="button" role="tab" className={css.viewButton} aria-selected={ioPage === 'output'} onClick={() => onIoPage('output')}>{t('monitor.outputPane')}</button>
            </div></div>
            <IoTable rows={ioPage === 'input' ? inputRows : outputRows} now={now} empty={t(ioPage === 'input' ? 'monitor.inputEmpty' : 'monitor.outputEmpty')} t={t} onOpenFile={openFile} selectedPath={file?.path} openable={(selected.files ?? []).map(item => item.path)} />
            {file !== null && ioPage === 'output' && <section className={css.monitorPreview} aria-label={t('monitor.preview')}>
              <p className={css.previewName}>{file.crumbs.slice(-2).join(' / ')}</p>
              <div className={css.previewViewport} role="region" aria-label={t('monitor.preview')}>
                <CodeBlock className={css.previewCode} code={file.lines.join('\n')} lang={fileName(file).split('.').at(-1)?.toLowerCase()} lineNumbers showHeader={false} copyLabel="" copiedLabel="" />
              </div></section>}
          </article>
          <article className={css.detailCard}><h3 className={css.cardHeading}>{t('monitor.events')}</h3>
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
  // 调度中心和“需要关注”菜单用同一份等待和出错清单，两处的数才对得上。
  const activeWaiting = points.filter(point => isWaiting(point, resume, autoloop))
  const attentionItems = sessionIssues(sessions, activeWaiting, resumeTasks ?? [], now)
  // 汇总按全部已启用的助手算，不受筛选和搜索影响。
  const awayRows = away.period && !focus ? awayItems(away.period, catalog, activeWaiting, sessionIssues(catalog, activeWaiting, resumeTasks ?? [], now), requests.waitingMessages, resumeTasks, now) : []
  const box = { shell: 0, boardWidth: boardSize.width, boardHeight: boardSize.height }
  const fit = fitLayout(layout, box)
  const sized = boardSize.width > 0 && boardSize.height > 0
  const split = (key: PaneKey, axis: 'x' | 'y', label: WorkbenchKey) => sized && <PaneSplit pane={key} axis={axis} label={t(label)} fit={fit[key]}
    onResize={px => onLayout(resizePane(layout, key, px, box))} onReset={() => onLayout({ ...layout, [key]: DEFAULT_LAYOUT[key] })} />
  return (
    <>
      <div className={css.board} data-monitor-region="overview" ref={board} data-sized={sized ? '' : undefined}
        style={sized ? { '--mon-chat': `${fit.chat.value}px`, '--mon-ops': `${fit.ops.value}px` } as CSSProperties : undefined}>
        <ActivityFlow runningState={runningState} sessions={sessions} catalog={catalog} ready={ready} now={now} night={night} t={t}
          waiting={activeWaiting} issues={attentionItems} unlinked={filter === 'all'} filter={filter} onFocus={onFocus} scope={eventScope ?? ''}
          focusedAgent={focus ? catalog.find(item => item.id === focus.sessionId)?.agent : undefined} />
        <ConversationPanel notice={<>
          {!focus && (filter === 'all' || filter === 'codex') && agents.includes('codex') && !!preferences.invalidHomes?.length && <div className={css.focusNote}>
            <span>{t('monitor.codexHomeLost')}</span><button type="button" onClick={onOpenSettings}>{t('explain.openSettings')}</button></div>}
          {away.period && !focus && <AwaySummary period={away.period} items={awayRows} shown={away.shown} t={t} time={at => activityTime(at, now, t)}
          nameOf={session => displayName(session, catalog)} projectOf={session => pathTail(projectPath(session.completion?.sourceCwd || session.cwd))} onDismiss={away.dismiss}
          onOpen={({ session, point }) => { if (session) onOpenSession(session); else if (point?.card) autoloop?.reveal(point.card.id) }} />}
        </>} noAssistants={noAssistants} onHold={onHold} runningState={runningState} catalog={catalog} shown={shown} unlisted={unlisted} opening={opening} filter={filter} conversations={conversations} focus={focus} restore={restore} onRestored={onRestored}
          onClearFocus={onClearFocus} onOpenDetail={onOpenDetail} onFilter={onFilter} t={t} now={now} agents={agents} autoloop={autoloop} openSession={openSession} processes={processes} chat={chat}
          reading={reading.current} points={retained.length ? [...points, ...retained].sort((a, b) => (b.at ?? -Infinity) - (a.at ?? -Infinity)) : points} resume={resume} />
        <RecentEvents runningState={runningState} attentionMenu={<AttentionMenu catalog={catalog} t={t} onFocus={onFocus}
          attentionItems={attentionItems}
          cards={points.filter(point => point.card?.kind === 'ask' && autoloop?.waiting.includes(point.card)
            && (point.session ? sessions.includes(point.session) : filter === 'all'))}
          openCard={id => autoloop?.reveal(id)} />} sessions={sessions} catalog={catalog} now={now} t={t} focus={focus} onFocus={onFocus} scope={eventScope} ready={ready} />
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
  useSyncExternalStore(subscribeDismissed, dismissedSnapshot)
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
  const [ioPage, setIoPage] = useState<MonitorBoardProps['ioPage']>('output')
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
  // 没装派活脚本时 groups() 是 null，左栏不出现「调度」。窗口在前面时不管在哪一页都每 15 秒看一次，有群等回话就在左栏标出来。
  const [dispatchSeen, setDispatchSeen] = useState<import('../../shared/dispatch.ts').GroupsSnapshot | null>()
  const dispatchFocus = useRef<number>()
  useEffect(() => {
    if (!dispatch || !foreground) return
    let live = true
    const load = () => { void dispatch.groups().then(next => {
      if (!live) return
      setDispatchSeen(next)
      // 点了群的系统通知：直接打开这一页，页面自己切到那个群。
      if (next?.focus && next.focus.at !== dispatchFocus.current) { dispatchFocus.current = next.focus.at; goTo('dispatch') }
    }, () => {}) }
    load()
    const timer = setInterval(load, DISPATCH_NAV_MS)
    return () => { live = false; clearInterval(timer) }
  }, [dispatch, foreground])
  const dispatchWaiting = !!dispatchSeen?.groups.some(group => group.waiting)
  const dispatchOn = useMemo(() => dispatch && dispatchSeen ? { bridge: dispatch, initial: dispatchSeen } : undefined, [dispatch, dispatchSeen])
  useEffect(() => { if (page === 'dispatch' && !dispatchOn) setPage('overview') }, [page, dispatchOn])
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
      }
    }
    expires(nextChatExpiry(monitor.sessions, timeNow))
    for (const task of monitor.resumeTasks ?? []) if (task.endedAt) expires(task.endedAt + sessionDecisionLifetime + 1)
    if (!Number.isFinite(next)) return
    const timer = setTimeout(() => setDeadline(Date.now()), Math.min(2_147_483_647, next - timeNow))
    return () => clearTimeout(timer)
  }, [monitor, foreground, timeNow])
  const catalog = useMemo(() => monitor?.sessions.filter(session => agents.includes(session.agent)) ?? [], [monitor?.sessions, agents])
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
  const here = (): TrayOrigin => ({ page, filter, query, monitorId, selectedPath, ioPage })
  const goBack = (origin: TrayOrigin) => {
    setPage(origin.page); setFilter(origin.filter)
    setQuery(origin.query); setMonitorId(origin.monitorId); setSelectedPath(origin.selectedPath); setIoPage(origin.ioPage)
  }
  const shellRef = useRef<HTMLDivElement | null>(null)
  const openWhole = (item: MonitorSession) => {
    // 从项目用量或调度页点进来的，返回时回到那一页。
    const origin = page === 'usage' || page === 'dispatch' ? { page, filter: chosenFilter, ioPage, query, monitorId, selectedPath } : undefined
    setQuery(''); setPage('overview')
    setFilter(value => value === item.agent ? value : 'all')
    focusOn(item, undefined, undefined, 0, undefined, origin)
    setFocus(value => value && { ...value, whole: true })
  }
  const focusOn = (item: MonitorSession, step?: MonitorStep, messageId?: string, messageAt?: number, native?: NativeCardFocus, trayOrigin?: TrayOrigin, sequence = ++focusSequence.current) => {
    setTrayFocus(undefined)
    // 正开着某个会话的详情页时，先离开它，对话栏才看得见。
    setMonitorId(undefined); setSelectedPath(undefined)
    const log = shellRef.current?.querySelector<HTMLElement>('[data-monitor-region="conversation"] [role="log"]')
    const previous = log ? focus : undefined
    const originId = previous ? previous.originId : conversationId
    const originPosition = previous ? previous.originPosition : originId && log ? { id: originId, ...readingPosition(log) } : undefined
    const returnView = previous?.trayOrigin ?? trayOrigin
    setFocus({
      sequence, sessionId: item.id, originId,
      ...native,
      ...(originPosition ? { originPosition } : {}),
      ...(returnView ? { trayOrigin: returnView } : {}),
      ...(step ? { stepId: step.id } : {}),
      ...(messageId ? { messageId } : {}),
      at: step?.atRecorded === false || item.attention?.timeRecorded === false ? 0 : messageAt ?? step?.at ?? item.attention?.at ?? 0,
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
        const native = issue?.native ? { decisionId: issue.id, ...(detail.openFailed && { openFailed: true as const }) } : undefined
        focusOn(issue ? { ...item, attention: issue } : item, item.steps.find(step => step.id === detail.stepId) ?? issue?.step,
          undefined, detail.at, native, origin, trayFocus.sequence)
        if (detail.whole) setFocus(value => value && { ...value, whole: true })
      }
    }
    appliedFocus.current = trayFocus.sequence
  }, [foreground, trayFocus, monitor?.ready, monitor?.pendingQuestionSessionIds, monitor?.failedSessionIds, catalog, conversationId, focus, page, filter, query, monitorId, selectedPath, ioPage])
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
      {useMonitor && <MonitorStreams useMonitor={useMonitor} agents={agents} focusId={focus?.sessionId} shown={shown} />}
      {monitor !== undefined && <div className={css.monitorDragStrip} data-window-drag aria-hidden="true" />}
      <nav className={css.rail} aria-label={t('rail.label')}>
        <div className={css.railGroup}>
          {monitor !== undefined && (
            <>
              <div className={css.railTop}>
                <span className={css.mark} role="img" aria-label={t('monitor.title')}>{t('monitor.mark')}</span>
                <AutoloopCount nativeCount={nativePoints(catalog, {}, timeNow).length} state={autoloop} t={t} onOpen={() => autoloop.reveal()} />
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
              {dispatchOn && <button type="button" className={css.navItem} aria-label={t(dispatchWaiting ? 'dispatch.navWaiting' : 'dispatch.title')} aria-current={page === 'dispatch' ? 'page' : undefined} onClick={() => goTo('dispatch')}>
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
              <span className={css.watching}>
                <SessionPicker sessions={sourceSessions} catalog={catalog} conversations={monitor.conversations} tasks={monitor.resumeTasks} onExpand={() => setQuery('')} running={runningState.ids} current={focus?.sessionId} now={timeNow} t={t} onOpen={openWhole} />
                {lastActivity > 0 && <span className={css.checked}> · <MinuteText now={timeNow} format={at => t('monitor.updated', { time: activityTime(lastActivity, at, t) })} /></span>}
              </span>
              <label className={css.search} data-window-drag-exclude>
                <IconSearchOutlineMedium size={16} />
                <input
                  type="search"
                  aria-label={t('monitor.search')}
                  placeholder={t('monitor.search')}
                  value={query}
                  onChange={event => { stopOpening(); setQuery(event.target.value) }}
                />
              </label>
              {needle !== '' && <div className={css.searchResults} role="region" aria-label={t('monitor.searchResults')} data-window-drag-exclude>
                <p>{t('monitor.searchCoverage')}</p>
                {searchHits.length === 0 ? <p>{t('monitor.noMatches')}</p> : shownHits(searchHits).map(hit => {
                  const [before, match, after] = searchSnippet(hit.text, query)
                  return <button type="button" key={`${hit.session.id}:${hit.kind}:${hit.key}`} data-agent={hit.session.agent} onClick={() => {
                  setQuery(''); setFilter('all'); setPage('overview')
                  if (hit.kind === 'file') { setMonitorId(hit.session.id); setSelectedPath(hit.key); setIoPage('output'); return }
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
            agents={agents}
            widgetUpdatedAt={monitor.usage?.widgetUpdatedAt}
            selected={selectedMonitor}
            filter={filter}
            eventScope={JSON.stringify([filter, needle, agents])}
            page={page}
            file={file}
            now={timeNow}
            night={night}
            preferences={preferences}
            openHarness={installations?.harness === false ? undefined : openHarness}
            renderModelSettings={installations?.harness === false ? undefined : renderModelSettings}
            conversations={monitor.conversations}
            openSession={openSession} chat={chatBridge}
            ioPage={ioPage}
            onIoPage={setIoPage}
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
            autoloop={autoloop.available ? autoloop : undefined}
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
