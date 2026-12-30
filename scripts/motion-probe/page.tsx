/** 动效实测页：用编造的数据挂起整个界面，window.probe 逐个触发状态变化。不联网，不读本机记录。 */
import { useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import '../../src/renderer/theme/base.css'
import '../../src/renderer/theme/motion.css'
import '../../src/renderer/theme/design-platform.css'
import '../../src/renderer/theme/focus.css'
import '../../src/renderer/theme/shiki.css'
import '../../src/renderer/theme/workbench-hud.css'
import '../../src/renderer/web/base.css'
import { ICON_SYMBOLS } from '../../src/renderer/primitives/index.ts'
import { WorkbenchShell, type WorkbenchShellProps, type WorkbenchText } from '../../src/renderer/workbench/WorkbenchShell.tsx'
import type { MonitorAgent, MonitorMessage, MonitorSession, MonitorSnapshot, MonitorStep } from '../../src/renderer/workbench/monitor/model.ts'
import { zh } from '../../src/renderer/workbench/start-monitor.ts'
import type { CommitteeBridge, CommitteeCase, CommitteeSnapshot } from '../../src/shared/committee.ts'
import type { DailyPlan } from '../../src/shared/daily-plan.ts'
import type { DispatchBridge, RolesSnapshot } from '../../src/shared/dispatch.ts'
import '../../src/renderer/standalone.css'

const sprite = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
sprite.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden'
for (const [id, markup] of Object.entries(ICON_SYMBOLS)) {
  const root = new DOMParser().parseFromString(markup, 'image/svg+xml').documentElement
  const symbol = document.createElementNS('http://www.w3.org/2000/svg', 'symbol')
  for (const { name, value } of root.attributes) if (!['width', 'height', 'xmlns', 'class'].includes(name)) symbol.setAttribute(name, value)
  symbol.id = id
  symbol.append(...Array.from(root.childNodes).map(node => document.importNode(node, true)))
  sprite.append(symbol)
}
document.body.prepend(sprite)

const minute = 60_000, hour = 60 * minute, start = Date.now()
const t: WorkbenchText = (key, params) => zh[key].replace(/\{(\w+)\}/g, (match, name: string) => params && name in params ? String(params[name]) : match)
const agents = ['codex', 'antigravity', 'claude'] as const
const names = ['整理商品目录', '给订单页加筛选', '修好图片上传', '写一份开店指南', '把报表改成按周看', '清掉重复的客户', '发货单加上备注', '首页换成新排版', '查一下退款为什么慢', '把旧图片压小']
const words = '先看了一遍现在的写法，商品和分类各存一份，改名时只动了其中一处。\n\n- 分类页读的是旧的那份\n- 详情页读的是新的那份\n\n接下来合成一份，再把两处页面都改成读它。`npm test` 已经跑过，全部通过。'
const step = (n: number, at: number, status: MonitorStep['status'] = 'done'): MonitorStep => ({ id: 's' + n, at, action: (['read', 'edit', 'command', 'write'] as const)[n % 4]!, label: n % 4 === 2 ? 'npm test' : `/示例/小店/页面/第${n}页.tsx`,
  ...(n % 4 === 2 && { command: 'npm test -- 第' + n + '页', note: '跑一遍第 ' + n + ' 页的检查' }), status })
const long = new URLSearchParams(location.search).get('long') !== null
function session(n: number): MonitorSession {
  const agent = agents[n % 3]!, live = n < 3, ago = n * 2 * minute + 5_000
  const steps = Array.from({ length: long ? 120 : 14 }, (_, i) => step(i, start - ago - (120 - i) * 20_000))
  return { id: agent === 'antigravity' ? `antigravity:/示例/brain/demo${n}/记录` : 'demo' + n, agent, surface: 'cli', title: names[n % names.length]! + (n >= names.length ? ` ${n}` : ''), cwd: '/示例/' + ['小店', '博客', '账本'][n % 3], startedAt: start - 3 * hour, lastRecordedAt: start - ago, activityAt: start - ago,
    status: live ? 'running' : 'done', prompt: names[n % names.length]!, userStarted: true, files: [{ path: '/示例/小店/页面/第1页.tsx', name: '第1页.tsx', content: Array.from({ length: 60 }, (_, i) => `export const 第${i} = ${i}`).join('\n'), fresh: false, action: 'edit', at: start - ago }], steps,
    ...(live ? { openTurnStart: 0, plan: { steps: ['看现在的写法', '合成一份', '改两处页面', '跑检查'].map((text, i) => ({ text, done: i < 1 })), current: 1, at: start - 4 * minute } } : { completion: { at: start - ago }, recap: '合成了一份，两处页面都读它，检查全过。' }) }
}
const talk = (item: MonitorSession, count: number): MonitorMessage[] => Array.from({ length: count }, (_, i): MonitorMessage[] => {
  const at = item.lastRecordedAt! - (count - i) * (long ? 8_000 : 60_000)
  return i % 6 === 0 ? [{ id: 'u' + i, role: 'user', text: '第 ' + i + ' 轮：把这一处也改了', at }]
    : i % 3 === 2 ? [{ id: 'c' + i, role: 'tool', kind: 'call', callId: 'k' + i, toolName: 'Read', text: '/示例/小店/页面/第' + i + '页.tsx', at }, { id: 'r' + i, role: 'tool', kind: 'result', callId: 'k' + i, text: '读到 120 行\n'.repeat(12), status: 'done', at: at + 500 }]
    : [{ id: 'm' + i, role: 'assistant', text: `${i}. ${words}`, at }]
}).flat()

const sessions = Array.from({ length: long ? 60 : 10 }, (_, n) => session(n))
const key = (at: number) => { const d = new Date(at); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` }
const quota = (used: number, windowMinutes: number, resetsAt: number) => ({ source: 'codexbar' as const, observedAt: start, usedPercent: used, windowMinutes, resetsAt: start + resetsAt })
const daily = [3, 5, 2, 8, 6, 9, 4].map((n, i) => ({ dayKey: key(start - (6 - i) * 24 * hour), tokens: n * 21_000_000, costUSD: n * 3 }))
let snapshot: MonitorSnapshot = {
  ready: true, running: 3, sessions, processes: { codex: [], antigravity: [], claude: [] },
  conversations: Object.fromEntries(sessions.map((item, n) => [item.id, { sessionId: item.id, limited: false, messages: talk(item, long ? n < 8 ? 160 : 4 : 7) }])),
  health: { codex: { status: 'ok' }, antigravity: { status: 'ok' }, claude: { status: 'ok' } },
  usage: { widgetUpdatedAt: start, codex: { daily, quotas: [quota(31, 300, 2 * hour), quota(48, 10080, 60 * hour)] }, claude: { daily, quotas: [quota(57, 300, hour), quota(17, 10080, 90 * hour)] }, antigravity: { daily, quotas: [quota(12, 300, 3 * hour), quota(70, 10080, 30 * hour)] } },
}
const changes = new EventTarget()
const emit = (name: string) => changes.dispatchEvent(new Event(name))
const on = (name: string) => (listener: () => void) => { changes.addEventListener(name, listener); return () => changes.removeEventListener(name, listener) }
const publish = (next: Partial<MonitorSnapshot>) => { snapshot = { ...snapshot, ...next }; emit('monitor') }
const useMonitor: NonNullable<WorkbenchShellProps['useMonitor']> = select => useSyncExternalStore(on('monitor'), () => select(snapshot))

const base = { at: start, answers: [], seats: agents.map(agent => ({ agent, model: '示例模型', state: 'done' as const })), merger: 'claude' as const, replies: {}, files: [], picks: {}, questions: [] }
const view = { verdict: 'do', opinion: '值得做，先做能找到资料的那一步。第二步再加上传。'.repeat(6), scope: words, answers: words, cost: 0, milestones: ['看样稿', '交付'], risks: ['资料太散'], bots: ['总负责', '审查'] }
const cases: CommitteeCase[] = [
  { ...base, id: '甲', picks: { 存: 'a' }, idea: '把散在各处的说明书收到一起，能搜能看。'.repeat(8), stage: 'ready', views: Object.fromEntries(agents.map(agent => [agent, view])), proposal: {
    version: 1, title: '资料整理', verdict: 'do', reason: '现在找一份说明书要翻三个地方。', days: { smooth: 3, steady: 5 }, cost: 0, goal: '一处能搜到', done: [{ text: '能找到资料' }], deliver: ['说明书'], skip: [], risk: '延期',
    disputes: [{ id: '存', question: '资料放在哪？', step: 1, options: [{ by: ['codex'], days: 1, wait: 0, cost: 0, id: 'a', title: '本机', effect: '不花钱', recommended: true }, { by: ['claude'], days: 2, wait: 0, cost: 0, id: 'b', title: '网盘', effect: '手机也能看' }] }], risks: [{ text: '资料太散', plan: '先收最常用的' }],
    bots: [{ kind: 'lead', name: '总负责', duty: '组织验收', agent: 'claude', model: 'opus', effort: 'default', write: true }],
    milestones: [{ id: '一', title: '查看样稿', day: 1, see: '页面', pass: ['页面显示示例资料'] }, { id: '二', title: '交付', day: 3, see: '成品', pass: ['能看到已保存的资料'] }], spares: [], changes: [], absent: [], opinions: [] } },
  { ...base, id: '乙', idea: '给小店做一个记账本', stage: 'asking', views: {}, questions: [{ id: '问', text: '给谁用？', options: ['自己', '团队'] }] },
  { ...base, id: '丙', idea: '把照片按年份排好', stage: 'shelved', views: {} },
]
let committee: CommitteeSnapshot = { home: '/示例', cases, waiting: ['甲', '乙'], members: agents.map(agent => ({ agent, model: '示例模型' })), busy: false, models: { claude: [], codex: [], antigravity: [] } }
const second = Math.floor(start / 1000), part = (left: number) => ({ left, reset: second + 90_000, short: { left: 80, reset: second + 7200 }, hit: false, plan: { start: left, line: 20, advice: 20, renewed: false } })
let plan: DailyPlan = { version: 1, at: second, id: '示例', agreed: false, end: second + 40_000, agents: { claude: part(67), codex: part(90), gemini: part(80), opus: part(95) },
  kinds: ['风险', '审查', '常规', '界面'].map((kind, i) => ({ kind, home: i % 2 ? 'claude' : 'codex', now: i % 2 ? 'claude' : 'codex', after: 'gemini' })),
  modes: { claude: { mode: 'main', until: null, reset: false }, codex: { mode: 'normal', until: null, reset: false }, antigravity: { mode: 'normal', until: null, reset: false } } }
const roles: RolesSnapshot = { roles: [], models: { claude: [], codex: [], antigravity: [] } }
const yes = async () => true
const committeeBridge: CommitteeBridge = {
  read: async () => committee, onChange: on('committee'), attach: async file => ({ id: file.name, name: file.name, kind: 'file', size: file.size }), discard: yes, begin: async () => '甲', meet: yes, lookup: yes, settle: yes, carryOn: yes, note: yes, drop: yes, pick: yes, setBot: yes, revise: yes,
  shelve: yes, tryFirst: yes, checkName: async () => 'ok', approve: yes, resume: yes, back: yes, setProjectBot: async () => 'ok', handoff: async () => 'opened', told: yes, openFolder: yes,
}
const dispatch: DispatchBridge = {
  listen: async () => 'failed', stopListening: async () => ({ text: '' }), onHearing: () => () => {}, roles: async () => roles, setRole: async () => roles, committee: committeeBridge,
  daily: { need: async () => !plan.agreed, read: async () => plan, agree: async () => { plan = { ...plan, agreed: true }; return { ok: true } }, arrange: async (family, choice) => { plan = { ...plan, modes: { ...plan.modes!, [family]: choice } }; return { ok: true } } },
  project: { onChange: () => () => {}, notes: async () => [], saveNote: yes, backupNow: async () => ({ state: 'ok' }), restore: async () => ({ state: 'ok' }), backups: async () => ({ busy: [], items: Array.from({ length: 9 }, (_, i) => ({ id: 'b' + i, at: start - i * 24 * hour, kind: 'day' })) }) },
}
type SettingsBridge = NonNullable<WorkbenchShellProps['settingsBridge']>
let settings: Awaited<ReturnType<SettingsBridge['get']>> = { version: '0.0.0', disabled: [], extraCodexHomes: [], options: { float: true, quota: true, done: false, openAtLogin: 'off' },
  explain: { enabled: true, projects: ['/示例/小店'], sensitiveWords: ['示例词'], monthTokens: 20_000, monthLimit: 2_000_000, month: key(start).slice(0, 7) } }
const settingsBridge: SettingsBridge = { get: async () => settings,
  set: async (name, enabled) => settings = { ...settings, disabled: enabled ? settings.disabled.filter(one => one !== name) : [...settings.disabled, name] },
  setOption: async (name, enabled) => settings = { ...settings, options: { ...settings.options!, [name]: enabled } },
}
const usage = { at: start, partial: false, sessions: sessions.map((item, n) => ({ id: item.agent === 'antigravity' ? 'antigravity:demo' + n : item.id, agent: item.agent, cwd: item.cwd, today: (10 - n % 10) * 900_000, week: (n % 7 + 1) * 8_000_000 })), days: daily.map((_, i) => ({ at: new Date(start - (6 - i) * 24 * hour).setHours(0, 0, 0, 0), codex: (i + 1) * 9_000_000, claude: (7 - i) * 7_000_000 })) }

let serial = 0
/** 一个会话往前走一步：多一条步骤、多一条回复。 */
const grow = (n: number, text = words) => {
  const at = Date.now(), old = snapshot.sessions[n]!, id = 1000 + ++serial
  const next = { ...old, status: 'running' as const, activityAt: at, lastRecordedAt: at, steps: [...old.steps.map(one => one.status === 'running' ? { ...one, status: 'done' as const } : one), step(id, at, 'running')] }
  const said = snapshot.conversations![old.id]!
  publish({ sessions: snapshot.sessions.map(one => one === old ? next : one), conversations: { ...snapshot.conversations, [old.id]: { ...said, messages: [...said.messages, { id: 'n' + id, role: 'assistant', text, at }] } } })
}
const change = (n: number, more: Partial<MonitorSession>) => publish({ sessions: snapshot.sessions.map((one, i) => i === n ? { ...one, ...more } : one) })
const ask = (n: number) => { const at = Date.now(); change(n, { attentions: [{ id: 'a' + ++serial, kind: 'approval', at, native: { kind: 'question', questions: [{ question: '图片存哪一份？', header: '图片', multiSelect: false, options: [{ label: '原图', description: '清楚，占地方' }, { label: '压小的', description: '快一些' }] }] } }] }) }
declare global { interface Window { probe: object } }
window.probe = {
  grow, change, ask, step,
  finish: (n: number) => { const { openTurnStart: _, plan: __, ...rest } = snapshot.sessions[n]!, at = Date.now(); publish({ sessions: snapshot.sessions.map((one, i) => i === n ? { ...rest, status: 'done', completion: { at }, recap: '做完了，检查全过。' } : one) }) },
  usage: (used: number) => publish({ usage: { ...snapshot.usage, codex: { daily, quotas: [quota(used, 300, 2 * hour), quota(48, 10080, 60 * hour)] } } }),
  cases: (next: (now: CommitteeSnapshot) => CommitteeSnapshot) => { committee = next(committee); emit('committee') },
}
createRoot(document.getElementById('root')!).render(<WorkbenchShell t={t} useMonitor={useMonitor} useActivity={select => select({ steps: [], trace: [], files: [], file: null, sending: false, failed: false })}
  sessionOf={() => undefined} SessionProvider={({ children }) => <>{children}</>} renderSlot={() => null} dispatch={dispatch} settingsBridge={settingsBridge} projectUsage={async () => usage}
  explain={async () => { await new Promise(done => setTimeout(done, 600)); return { ok: true, text: '它在把两份商品目录合成一份，正在改分类页。', cached: false } }} openSession={async () => ({ ok: true })} />)
