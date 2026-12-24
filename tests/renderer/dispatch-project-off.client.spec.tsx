// @vitest-environment jsdom
/** 后台还不会管立项以后的事时，阶段、上线、巡检、检查、备份、用量上限的入口一个都不能露出来。 */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { CommitteeCase } from '../../src/shared/committee.ts'
import type { DispatchBridge, GroupChat, GroupInfo, GroupMessage, GroupSay } from '../../src/shared/dispatch.ts'
import type { ProjectBridge, ProjectSnapshot } from '../../src/shared/project.ts'
import { resetDispatchMemory } from '../../src/renderer/workbench/DispatchPage.tsx'
import { projectZh } from '../../src/renderer/workbench/locales/project.ts'
import { zh } from '../../src/renderer/workbench/locales/workbench.ts'
import { EMPTY_MONITOR } from '../../src/renderer/workbench/monitor/model.ts'
import { WorkbenchShell, type WorkbenchText } from '../../src/renderer/workbench/WorkbenchShell.tsx'

const now = new Date(2026, 11, 23, 15).getTime(), min = 60_000, ROOT = '换书站', THING = '换书站#1'
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(0) })
beforeEach(() => { vi.useFakeTimers({ now }); resetDispatchMemory() })
afterEach(() => { cleanup(); localStorage.clear(); vi.useRealTimers() })

const founding = { id: 'c', at: now, idea: '换书', questions: [], answers: [], seats: [], merger: 'claude', stage: 'started', picks: {},
  approved: { at: now - 60 * min, name: ROOT, dir: '/示例/换书站', key: ROOT, step: 0 },
  proposal: { version: 1, title: ROOT, verdict: 'do', reason: '', days: { smooth: 3, steady: 5 }, cost: 0, goal: '', done: [], deliver: [], disputes: [], skip: [], risk: '', risks: [], spares: [], changes: [], absent: [], opinions: [],
    bots: [{ kind: 'lead', name: '总负责', duty: '', agent: 'claude', model: 'opus', effort: 'default', write: true }], milestones: [{ id: 'a', title: '样子', see: '', pass: [], day: 1 }, { id: 'b', title: '找书', see: '', pass: [], day: 3 }] } } as unknown as CommitteeCase
const root: GroupInfo = { key: ROOT, name: ROOT, dir: '/示例/换书站', busy: false, waiting: false }
const thing: GroupInfo = { ...root, key: THING, dir: '/示例/副本', thing: { parent: ROOT, title: '查一下慢在哪', state: 'open', openedAt: now - 20 * min } }
const chat = (key: string, messages: GroupMessage[]): GroupChat => ({ key, messages, runs: [], outside: [], repo: true, tasks: messages.length === 0 ? [] : [{ id: 't1', goal: '查一下慢在哪', state: 'done', steps: [], results: [], startedAt: now - 20 * min, lastAt: now - min }] })
const snapshot: ProjectSnapshot = { stage: { state: 'review', step: 0, passed: [] }, release: { pending: 1, history: [] }, patrol: { on: false, gaps: [] }, limits: { used: 3, hit: { kind: 'day', used: 3, max: 2, digest: '卡' } }, broken: [], letters: [{ id: 'l', key: ROOT, text: '上次没送到的话' }] }
const projects = { onChange: () => () => {}, read: async (key: string) => key === ROOT ? snapshot : null, drafts: async () => [], saveDraft: async () => true, backups: async () => ({ items: [], busy: [] }) } as unknown as ProjectBridge

/** 照使用者的走法过一遍：进群、开「更多」、发一句没送到的、看改动、合回、开设置。asked 是界面取过的每一条文案，shots 是每一步的页面。 */
async function walk(project?: ProjectBridge) {
  const asked = new Set<string>(), shots: string[] = [], shot = () => shots.push(document.body.innerHTML)
  const t: WorkbenchText = (key, params) => { asked.add(key); return zh[key].replace(/\{(\w+)\}/gu, (_, name) => String(params?.[name])) }
  const chats = new Map([[ROOT, chat(ROOT, [])], [THING, chat(THING, [{ id: 'm1', at: now - 20 * min, from: 'me', kind: 'say', text: '查一下慢在哪', look: true, task: 't1' }, { id: 'm2', at: now - min, from: 'claude', kind: 'summary', text: '慢在封面图', task: 't1' }])]])
  let answer!: (state: GroupSay) => void
  const bridge = {
    ...(project && { project }), committee: { onChange: () => () => {}, setProjectBot: async () => true, read: async () => ({ home: '/示例', cases: [founding], waiting: [], members: [], busy: false, models: { claude: [], codex: [], antigravity: [] } }) },
    groups: async () => ({ at: now, groups: [root, thing] }), chat: async (key: string) => chats.get(key) ?? null, board: async () => ({ at: now, items: [] }), rules: async () => [], roles: async () => null, onHearing: () => () => {}, preview: async () => null,
    say: () => new Promise<GroupSay>(done => { answer = done }), openThing: () => new Promise<{ state: GroupSay }>(done => { answer = state => done({ state }) }),
    changes: async () => ({ at: now, places: [{ id: '/示例/副本', branch: 'x', stamp: 's', commits: [], files: [{ path: '找书.tsx', kind: 'edited', added: 1, removed: 0 }] }] }), changeText: async () => null, mergeThing: async () => ({ state: 'ok', sha: 'a' }),
  } as unknown as DispatchBridge
  render(<WorkbenchShell t={t} dispatch={bridge} useActivity={select => select({ steps: [], trace: [], files: [], file: null, sending: false, failed: false })} useMonitor={select => select(EMPTY_MONITOR)}
    projectUsage={async () => null} sessionOf={() => undefined} SessionProvider={({ children }) => <>{children}</>} renderSlot={() => null} />)
  await settle()
  const rail = (key: 'dispatch.title' | 'rail.settings') => fireEvent.click(within(screen.getByRole('navigation', { name: zh['rail.label'] })).getByRole('button', { name: zh[key] }))
  rail('dispatch.title'); await settle(); await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
  fireEvent.click(within(screen.getByRole('navigation', { name: zh['dispatch.groups'] })).getAllByRole('button').find(button => button.querySelector('strong')?.textContent === ROOT)!); await settle(); shot()
  fireEvent.click(screen.getByRole('button', { name: zh['dispatch.group.more'] })); await settle(); shot()
  fireEvent.click(screen.getByRole('button', { name: zh['dispatch.group.more'] }))
  const box = () => screen.getByRole('textbox', { name: zh['dispatch.say.label'] }) as HTMLTextAreaElement
  fireEvent.change(box(), { target: { value: '第一句' } }); fireEvent.submit(box().form!); await settle()
  fireEvent.change(box(), { target: { value: '第二句' } }); await act(async () => answer('failed')); await settle(); shot()
  const look = within(screen.getByRole('region', { name: '查一下慢在哪' })).queryByRole('button', { name: /^看改动/u }), merges = look !== null
  if (look) {
    fireEvent.click(look); await settle(); shot()
    fireEvent.click(screen.getByRole('button', { name: zh['dispatch.thing.merge.go'] })); await settle(); shot()
  }
  rail('rail.settings'); await settle(); shot()
  return { asked, shots, merges, all: shots.join('\n') }
}

it('后台没有这项能力：群页面、更多、没送到的话、看改动、合回、设置里都没有新入口', async () => {
  const { asked, all, merges, shots } = await walk()
  expect(shots).toHaveLength(6)
  expect(all).toContain('第一句')
  expect([...asked].filter(key => key in projectZh), '后台没有 project 时，界面不能用到这些文案：入口要跟着 bridge.project 走').toEqual([])
  // 只有新页面才用的几处标记，和只在有这项能力时才换的排法。
  for (const mark of ['data-projects', 'data-extras', 'data-project-strip', 'data-limit-card', 'data-backups', 'data-commands', 'data-unmerged']) expect(all).not.toContain(mark)
  // 只看不改的事，原来就能进「看改动」。
  expect(merges).toBe(true)
})

it('后台有了就都出来：上面那条不是因为走不到才过', async () => {
  const { asked, all, merges } = await walk(projects)
  for (const key of ['project.head.review', 'project.limit.day', 'project.limits', 'project.letter.why', 'project.letter.drop', 'project.backup', 'project.remind.error']) expect([...asked]).toContain(key)
  for (const mark of ['data-projects', 'data-extras', 'data-project-strip', 'data-limit-card', 'data-backups']) expect(all).toContain(mark)
  expect(merges).toBe(false)
})
