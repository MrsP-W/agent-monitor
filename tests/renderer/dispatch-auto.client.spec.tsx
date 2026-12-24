// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { maxFixes, maxRules, maxThings, type AutoDraft, type AutoResult, type AutoRule, type DispatchBridge, type GroupChat, type GroupInfo, type GroupThing } from '../../src/shared/dispatch.ts'
import { DISPATCH_REFRESH_MS, DispatchPage, resetDispatchMemory } from '../../src/renderer/workbench/DispatchPage.tsx'
import { zh } from '../../src/renderer/workbench/locales/workbench.ts'
import { firstRun, resultTagText, resultText, whenText } from '../../src/renderer/workbench/monitor/auto-view.ts'
import type { WorkbenchText } from '../../src/renderer/workbench/WorkbenchShell.tsx'
import { notesDisk, quits } from './notes-disk.ts'

const t: WorkbenchText = (key, params) => zh[key].replace(/\{(\w+)\}/gu, (_, name) => String(params?.[name]))
const now = new Date(2026, 11, 20, 15).getTime()
const min = 60_000, hour = 60 * min
const group = (key: string, more: Partial<GroupInfo> = {}): GroupInfo => ({ key, name: key, dir: `/Users/me/${key}`, busy: false, waiting: false, ...more })
const thing = (key: string, title: string, more: Partial<GroupThing> = {}): GroupInfo =>
  group(key, { name: '网店', dir: `/Users/me/.things/${key}`, thing: { parent: '网店', title, state: 'open', openedAt: now - 30 * min, ...more } })
const say = (id: string, time: string, text: string, more: Partial<AutoRule> = {}): AutoRule => ({ id, time, kind: 'say', text, paused: false, createdAt: now - 24 * hour, next: now + 18 * hour, ...more })
const check = (id: string, time: string, command: string, more: Partial<AutoRule> = {}): AutoRule => ({ id, time, kind: 'check', command, paused: false, createdAt: now - 24 * hour, next: now + 3 * hour, ...more })

/** 假的后台：每个群各有各的规则；读和存的结果都能在测试里换。 */
function bridge(groups: GroupInfo[] = [group('网店'), group('知识库')], rules: Record<string, AutoRule[]> = {}) {
  let made = 0
  const sorted = (list: AutoRule[]) => [...list].sort((a, b) => a.time.localeCompare(b.time))
  const api = {
    list: groups, store: new Map<string, AutoRule[]>(groups.filter(item => !item.thing).map(item => [item.key, rules[item.key] ?? []])),
    /** 设成 true：读不出来、动作都做不成。 */
    broken: false,
    change: (key: string, turn: (list: AutoRule[]) => AutoRule[]) => { if (api.broken) return null; api.store.set(key, sorted(turn(api.store.get(key)!))); return [...api.store.get(key)!] },
    groups: vi.fn<DispatchBridge['groups']>(async () => ({ at: Date.now(), groups: [...api.list] })),
    board: vi.fn<DispatchBridge['board']>(async () => ({ at: Date.now(), items: [] })),
    decisions: vi.fn<DispatchBridge['decisions']>(async () => ({ at: Date.now(), items: [] })),
    recap: vi.fn<DispatchBridge['recap']>(async () => null),
    effect: vi.fn<DispatchBridge['effect']>(async () => null),
    chat: vi.fn<DispatchBridge['chat']>(async (key): Promise<GroupChat> => ({ key, messages: [], runs: [], outside: [], tasks: [] })),
    say: vi.fn<DispatchBridge['say']>(async () => 'ok'), roles: vi.fn<DispatchBridge['roles']>(async () => null), onHearing: vi.fn<DispatchBridge['onHearing']>(() => () => {}),
    changes: vi.fn<DispatchBridge['changes']>(async () => null),
    rules: vi.fn<DispatchBridge['rules']>(async key => api.broken ? null : [...api.store.get(key) ?? []]),
    saveRule: vi.fn<DispatchBridge['saveRule']>(async (key, draft: AutoDraft, id) => api.change(key, list => id === undefined
      ? [...list, { ...draft, id: `r${++made}`, paused: false, createdAt: Date.now(), next: now + hour }] : list.map(rule => rule.id === id ? { ...draft, id, paused: rule.paused, createdAt: rule.createdAt, next: now + hour, ...rule.last && { last: rule.last } } : rule))),
    pauseRule: vi.fn<DispatchBridge['pauseRule']>(async (key, id, paused) => api.change(key, list => list.map(rule => { if (rule.id !== id) return rule; const { next: _next, ...rest } = rule; return paused ? { ...rest, paused } : { ...rest, paused, next: now + hour } }))),
    removeRule: vi.fn<DispatchBridge['removeRule']>(async (key, id) => api.change(key, list => list.filter(rule => rule.id !== id))),
    runRule: vi.fn<DispatchBridge['runRule']>(async (key, id) => api.change(key, list => list.map(rule => rule.id === id ? { ...rule, last: { at: Date.now(), state: rule.kind === 'check' ? 'checking' : 'working' } } : rule))),
  }
  return api
}
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(0) })
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const nav = () => within(screen.getByRole('navigation', { name: t('dispatch.groups') }))
const groupButton = (name: string) => nav().getAllByRole('listitem').slice(1).map(item => within(item).getByRole('button')).find(button => button.querySelector('strong')?.textContent === name)!
/** 群页面里的一件事。 */
const block = (title: string) => within(screen.getByRole('region', { name: title }))
/** 整个项目的入口收在「更多」里：先点开再找。 */
const menu = () => { const more = screen.queryByRole('button', { name: t('dispatch.group.more') }); if (more?.getAttribute('aria-expanded') === 'false') fireEvent.click(more); return more && document.getElementById(more.getAttribute('aria-controls')!) }
const autoButton = () => { const box = menu(); return box && within(box).queryByRole('button', { name: t('dispatch.auto') }) }
const view = (name = '网店') => within(screen.getByRole('region', { name: t('dispatch.auto.of', { name }) }))
const rows = () => view().queryAllByRole('listitem').filter(item => item.parentElement?.getAttribute('aria-label') === t('dispatch.auto.list'))
const row = (index = 0) => within(rows()[index]!)
const form = () => screen.queryByRole('form')
const field = (key: 'time' | 'text' | 'command') => within(form()!).getByLabelText(t(`dispatch.auto.form.${key}`)) as HTMLInputElement
const fill = (key: 'time' | 'text' | 'command', value: string) => fireEvent.change(field(key), { target: { value } })
const saveButton = () => within(form()!).getByRole('button', { name: t('dispatch.auto.form.save') }) as HTMLButtonElement
const why = () => document.getElementById(saveButton().getAttribute('aria-describedby')!)!.textContent
const click = async (node: HTMLElement) => { fireEvent.click(node); await settle() }
async function open(api: ReturnType<typeof bridge>, into = '网店', auto = true) {
  const page = render(<DispatchPage bridge={api as unknown as DispatchBridge} initial={{ at: now, groups: api.list }} t={t} />)
  await settle()
  await click(groupButton(into))
  if (auto) await click(autoButton()!)
  return page
}

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(now); resetDispatchMemory() })
afterEach(() => { cleanup(); delete document.documentElement.dataset.foreground; vi.useRealTimers() })

it('入口只有群有，另开的事没有；空的时候说清能拿它做什么，直接给两种加法；左上角和 Esc 回群聊', async () => {
  const api = bridge([group('网店'), thing('网店#1', '改结算页')])
  await open(api, '网店', false)
  expect(autoButton()).toBeTruthy()
  expect(block('改结算页').queryByRole('button', { name: t('dispatch.auto') })).toBeNull()
  await click(autoButton()!)
  expect(api.rules).toHaveBeenLastCalledWith('网店')
  expect(view().getByText(t('dispatch.auto.empty'))).toBeTruthy()
  expect(view().getAllByRole('button').slice(1).map(button => button.textContent)).toEqual(['每天到点做件事', '每天检查，没过就修'])
  await click(view().getByRole('button', { name: t('dispatch.auto.back') }))
  expect(screen.getByRole('textbox', { name: t('dispatch.say.label') })).toBeTruthy()
  await click(autoButton()!)
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(screen.queryByRole('region', { name: t('dispatch.auto.of', { name: '网店' }) })).toBeNull()
})

it('加一条「每天到点做件事」：存之前看得见那几件放心的事，没填全不能存；存上后列出几点、做什么、下次什么时候', async () => {
  const api = bridge()
  await open(api)
  await click(view().getByRole('button', { name: '每天到点做件事' }))
  expect(within(form()!).getByRole('list', { name: t('dispatch.auto.promise') }).textContent).toBe('只改副本，不会自己合回项目、发布或往外发消息。要你授权的时候就停下等你。到点时电脑关机、休眠或监控台没开就不跑，也不补跑。')
  expect(saveButton().disabled).toBe(true)
  expect(why()).toBe(t('dispatch.auto.form.noText'))
  fill('time', '08:30'); fill('text', '  看一遍昨天的反馈  ')
  expect(why()).toBe('')
  await click(saveButton())
  expect(api.saveRule).toHaveBeenLastCalledWith('网店', { time: '08:30', kind: 'say', text: '看一遍昨天的反馈' })
  expect(form()).toBeNull()
  expect(rows().map(item => item.textContent)).toEqual([`08:30到点做看一遍昨天的反馈下次 今天 16:00上次还没跑过暂停现在跑一次改这一条删掉这一条`])
})

it('加一条「每天检查，没过就修」：命令自己填，例子点了就填上；多说一件检查时的事', async () => {
  const api = bridge()
  await open(api)
  await click(view().getByRole('button', { name: '每天检查，没过就修' }))
  expect(within(form()!).getByRole('list', { name: t('dispatch.auto.promise') }).textContent).toContain(`检查时不能联网，10 分钟没跑完就停，通过不花额度；没过最多自动修 ${maxFixes} 次，还不过就停下找你。`)
  expect(field('command').value).toBe('')
  expect(why()).toBe(t('dispatch.auto.form.noCommand'))
  expect(within(within(form()!).getByRole('group', { name: t('dispatch.auto.form.examples') })).getAllByRole('button').map(button => button.textContent)).toEqual(['pnpm test', 'pnpm check', 'npm test'])
  fireEvent.click(within(form()!).getByRole('button', { name: '填上 pnpm check' }))
  expect(field('command').value).toBe('pnpm check')
  // 两种换来换去，各自填的不丢。
  fireEvent.click(within(form()!).getByRole('radio', { name: '每天到点做件事' }))
  fill('text', '先放着')
  fireEvent.click(within(form()!).getByRole('radio', { name: '每天检查，没过就修' }))
  expect(field('command').value).toBe('pnpm check')
  fill('time', '07:00')
  await click(saveButton())
  expect(api.saveRule).toHaveBeenLastCalledWith('网店', { time: '07:00', kind: 'check', command: 'pnpm check' })
  expect(rows()[0]!.textContent).toContain('07:00到点检查pnpm check')
})

it('改一条：带着原来的内容，存的时候带上是哪一条；上次结果还在', async () => {
  const api = bridge(undefined, { 网店: [check('c1', '07:00', 'pnpm test', { last: { at: now - 8 * hour, state: 'passed' } })] })
  await open(api)
  await click(row().getByRole('button', { name: t('dispatch.auto.edit') }))
  expect(within(form()!).getByRole('heading', { name: t('dispatch.auto.form.edit') })).toBeTruthy()
  expect([field('time').value, field('command').value]).toEqual(['07:00', 'pnpm test'])
  fill('command', 'pnpm check')
  await click(saveButton())
  expect(api.saveRule).toHaveBeenLastCalledWith('网店', { time: '07:00', kind: 'check', command: 'pnpm check' }, 'c1')
  expect(rows()[0]!.textContent).toContain('pnpm check')
  expect(rows()[0]!.textContent).toContain(t('dispatch.auto.result.passed'))
})

it('没存上：填的内容留着并说明；再存一次能存上', async () => {
  const api = bridge()
  await open(api)
  await click(view().getByRole('button', { name: '每天到点做件事' }))
  fill('time', '21:15'); fill('text', '整理今天的反馈')
  api.saveRule.mockResolvedValueOnce(null)
  await click(saveButton())
  expect([field('time').value, field('text').value]).toEqual(['21:15', '整理今天的反馈'])
  expect(within(form()!).getByRole('alert').textContent).toBe(t('dispatch.auto.form.failed', { n: maxRules }))
  expect(rows()).toEqual([])
  // 接口出错（抛出来）也一样留着。
  api.saveRule.mockRejectedValueOnce(new Error('boom'))
  await click(saveButton())
  expect(field('text').value).toBe('整理今天的反馈')
  await click(saveButton())
  expect(form()).toBeNull()
  expect(rows()).toHaveLength(1)
})

it('删要确认一次：点「先留着」不删，确认了才删；已经开的事不受影响这句话看得见', async () => {
  const api = bridge(undefined, { 网店: [say('s1', '09:00', '看反馈'), check('c1', '10:00', 'pnpm test')] })
  await open(api)
  await click(row(0).getByRole('button', { name: t('dispatch.auto.remove') }))
  expect(api.removeRule).not.toHaveBeenCalled()
  const ask = row(0).getByRole('alertdialog')
  expect(ask.textContent).toContain('删掉这一条？以后到点不再做。已经开的事不受影响。')
  await click(within(ask).getByRole('button', { name: t('dispatch.auto.removeNo') }))
  expect(rows()).toHaveLength(2)
  await click(row(0).getByRole('button', { name: t('dispatch.auto.remove') }))
  await click(row(0).getByRole('button', { name: t('dispatch.auto.removeYes') }))
  expect(api.removeRule).toHaveBeenCalledWith('网店', 's1')
  expect(rows().map(item => item.textContent)).toEqual([expect.stringContaining('pnpm test')])
})

it('删的确认框：焦点落在「先留着」上，连按回车不会删掉；Esc 只收起确认，还在自动开工这一页，键盘的位置回到原来的按钮', async () => {
  const api = bridge(undefined, { 网店: [say('s1', '09:00', '看反馈')] })
  await open(api)
  const remove = () => row().getByRole('button', { name: t('dispatch.auto.remove') })
  await click(remove())
  expect(document.activeElement).toBe(row().getByRole('button', { name: t('dispatch.auto.removeNo') }))
  // 输入法选词时的 Esc 不算。
  fireEvent.keyDown(document.activeElement!, { key: 'Escape', isComposing: true }); await settle()
  expect(row().queryByRole('alertdialog')).toBeTruthy()
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' }); await settle()
  expect(row().queryByRole('alertdialog')).toBeNull()
  expect(document.activeElement).toBe(remove())
  await click(remove()); await click(document.activeElement as HTMLElement)
  expect([rows().length, api.removeRule.mock.calls.length]).toEqual([1, 0])
  expect(document.activeElement).toBe(remove())
})
it('填要做的事时，输入法选词按 Esc 只取消候选，不退回群聊', async () => {
  await open(bridge())
  await click(view().getByRole('button', { name: new RegExp(t('dispatch.auto.add.say'), 'u') }))
  fill('text', '整理反')
  fireEvent.keyDown(field('text'), { key: 'Escape', isComposing: true }); await settle()
  expect(field('text').value).toBe('整理反')
})

it('暂停和恢复；现在跑一次，结果跟着平时的刷新变，不另外加快；还在跑时不能再点', async () => {
  const api = bridge(undefined, { 网店: [check('c1', '10:00', 'pnpm test')] })
  await open(api)
  await click(row().getByRole('button', { name: t('dispatch.auto.pause') }))
  expect(api.pauseRule).toHaveBeenLastCalledWith('网店', 'c1', true)
  expect(rows()[0]!.textContent).toContain(t('dispatch.auto.paused'))
  // 暂停着也能跑一次。
  await click(row().getByRole('button', { name: t('dispatch.auto.run') }))
  expect(api.runRule).toHaveBeenLastCalledWith('网店', 'c1')
  expect(rows()[0]!.textContent).toContain(t('dispatch.auto.result.checking'))
  expect((row().getByRole('button', { name: t('dispatch.auto.run') }) as HTMLButtonElement).disabled).toBe(true)
  await click(row().getByRole('button', { name: t('dispatch.auto.resume') }))
  expect(api.pauseRule).toHaveBeenLastCalledWith('网店', 'c1', false)
  // 后台跑完了：下一次平时的刷新就变过来，中间没有多读。
  const reads = api.rules.mock.calls.length
  api.store.set('网店', [check('c1', '10:00', 'pnpm test', { last: { at: Date.now(), state: 'passed' } })])
  await tick(DISPATCH_REFRESH_MS - 1)
  expect(api.rules.mock.calls.length).toBe(reads)
  await tick(1)
  expect(api.rules.mock.calls.length).toBe(reads + 1)
  expect(rows()[0]!.textContent).toContain(t('dispatch.auto.result.passed'))
  expect((row().getByRole('button', { name: t('dispatch.auto.run') }) as HTMLButtonElement).disabled).toBe(false)
  // 没做成的说一句。
  api.runRule.mockResolvedValueOnce(null)
  await click(row().getByRole('button', { name: t('dispatch.auto.run') }))
  expect(row().getByRole('status').textContent).toBe(t('dispatch.auto.failed'))
})

it('用量到线没开工也记成 quota：有说明就写说明；带的是检查输出时不写在这一行', () => {
  const skipped = (text: string) => resultText({ at: now, state: 'skipped', why: 'quota', text }, t)
  expect(skipped('用量到线，没开工。')).toBe('用量到线，没开工。')
  expect(skipped('用量到线，没去修。\n2 failed')).toBe('用量到线，没去修。')
  expect(skipped('被用量上限挡住了，没开工。')).toBe('被用量上限挡住了，没开工。')
  expect(skipped('2 failed\nprice.test.ts')).toBe('Claude 的额度快用完或已用完，这次没让它动手。')
})

it('动过手才停下的：标签写停在半路，那句说改了的还在副本里，再接原因；一下都没动手的照旧', () => {
  const at = (more: Partial<AutoResult>): AutoResult => ({ at: now, state: 'skipped', thing: 'thing:1', ...more }), half = '做到一半停下了，改了的还在副本里。'
  for (const [result, text] of [
    [at({ why: 'quota', text: '2 failed' }), half + 'Claude 的额度快用完或已用完。'], [at({ why: 'unread' }), half + '读不到 Claude 的额度。'],
    [at({ why: 'quota', text: half + '被用量上限挡住了。\n2 failed' }), half + '被用量上限挡住了。'], [at({ why: 'quota', text: '用量到线，停在半路，没接着做。' }), half + '被用量上限挡住了。'],
  ] as const) expect([resultTagText(result, t), resultText(result, t)]).toEqual(['停在半路', text])
  expect(resultTagText(at({ why: 'active' }), t)).toBe('没开工')
  expect(resultTagText({ at: now, state: 'skipped', why: 'quota' }, t)).toBe('没开工')
})

it('没跑成的写明原因；以前记下的英文报错不写出来', () => {
  const failed = (text: string) => resultText({ at: now, state: 'failed', text }, t)
  expect(failed('Claude Code 还没登录，这次没跑成。登录好以后再点「现在跑一次」。')).toBe('Claude Code 还没登录，这次没跑成。登录好以后再点「现在跑一次」。')
  expect(failed('Error: 未能在受限权限下把话送给 Claude Code。')).toBe('出了问题，这次没跑成。')
  expect(failed('spawn ENOENT')).toBe('出了问题，这次没跑成。')
})

it('用量到线只有一句说明时，不再给「看运行记录」；后面还有检查输出才给', async () => {
  const last = (text: string, thing?: string): AutoResult => ({ at: now, state: 'skipped', why: 'quota', text, ...(thing && { thing }) }), half = '做到一半停下了，改了的还在副本里。被用量上限挡住了。'
  await open(bridge([group('网店')], { 网店: [say('a', '09:00', '甲', { last: last('用量到线，没开工。') }), say('b', '10:00', '乙', { last: last('用量到线，没去修。\n2 failed') }),
    say('c', '11:00', '丙', { last: last(half, 'thing:丙') }), say('d', '12:00', '丁', { last: last(half + '\n2 failed', 'thing:丁') })] }))
  expect([0, 1, 2, 3].map(index => row(index).queryByRole('button', { name: t('dispatch.auto.textShow') }) !== null)).toEqual([false, true, false, true])
})

it('上次结果：每种状态和原因都写成人话、带时间', async () => {
  const results: [AutoResult, string, string][] = [
    [{ at: now - min, state: 'checking' }, '在检查', '正在跑检查。'],
    [{ at: now - min, state: 'working' }, '在干活', 'Claude 正在做。'],
    [{ at: now - min, state: 'working', fixes: 1 }, '在干活', `检查没过，Claude 正在修（第 1 次，最多 ${maxFixes} 次）。`],
    [{ at: now - min, state: 'waiting' }, '等你', '停下了：要你授权，或有问题等你定。'],
    [{ at: now - min, state: 'passed' }, '通过', '检查通过，不用修，没花额度。'],
    [{ at: now - min, state: 'review' }, '等你看', '做完了，有改动等你看过再点「合回项目」。'],
    [{ at: now - min, state: 'done' }, '做完', '做完了，没有改动。'],
    [{ at: now - min, state: 'stuck', fixes: 2 }, '没修好', '修了 2 次，检查还是没过，已停下等你看。'],
    [{ at: now - min, state: 'stopped' }, '已结束', '这次自动跑已结束：你叫停或接手了，或这件事已合回、不要了。'],
    [{ at: now - min, state: 'missed' }, '错过了', '到点时电脑关机、休眠或监控台没开，这次没跑，也不补跑。'],
    [{ at: now - min, state: 'skipped', why: 'quota' }, '没开工', 'Claude 的额度快用完或已用完，这次没让它动手。'],
    [{ at: now - min, state: 'skipped', why: 'unread' }, '没开工', '读不到 Claude 的额度，这次没让它动手。可以稍后点「现在跑一次」。'],
    [{ at: now - min, state: 'skipped', why: 'full' }, '没开工', `这个群已经有 ${maxThings} 件事在同时做，这次没开工。`],
    [{ at: now - min, state: 'skipped', why: 'active' }, '没开工', '上次自动开的那件事还没收尾（合回项目或不要了），这次没再开。'],
    [{ at: now - min, state: 'skipped' }, '没开工', '到点了，这次没开工。'],
    [{ at: now - min, state: 'failed' }, '没跑成', '出了问题，这次没跑成。'],
  ]
  for (const [result, , text] of results) expect(resultText(result, t)).toBe(text)
  const api = bridge(undefined, { 网店: results.slice(0, maxRules).map(([last], index) => check(`c${index}`, `0${index}:00`, 'pnpm test', { last })) })
  await open(api)
  expect(rows().map(item => item.querySelector('[data-state]')!.textContent)).toEqual(results.slice(0, maxRules).map(([, tag, text]) => `上次${tag}${text}今天 14:59`))
  api.store.set('网店', results.slice(maxRules).map(([last], index) => check(`d${index}`, `1${index}:00`, 'pnpm test', { last })))
  await tick(DISPATCH_REFRESH_MS)
  expect(rows().map(item => item.querySelector('[data-state]')!.textContent)).toEqual(results.slice(maxRules).map(([, tag, text]) => `上次${tag}${text}今天 14:59`))
  // 时间：昨天、明天和更远的日子。
  expect([whenText(now - 20 * hour, now, t), whenText(now + 18 * hour, now, t), whenText(now - 72 * hour, now, t)]).toEqual(['昨天 19:00', '明天 09:00', '12/17 15:00'])
})

it('结果里有那件事的能点过去；详情默认收起、能展开；那件事不在了就不给点', async () => {
  const api = bridge([group('网店'), thing('网店#1', '修检查', { auto: 'c1' })], { 网店: [
    check('c1', '07:00', 'pnpm test', { last: { at: now - hour, state: 'stuck', fixes: 2, thing: '网店#1', text: 'FAIL tests/cart.spec.ts\n1 failed' } }),
    say('s1', '09:00', '看反馈', { last: { at: now - 2 * hour, state: 'stopped', thing: '网店#9' } })] })
  await open(api)
  expect(row(1).queryByRole('button', { name: /去看/u })).toBeNull()
  expect(rows()[0]!.querySelector('pre')).toBeNull()
  const more = row(0).getByRole('button', { name: t('dispatch.auto.textShow') })
  expect(more.getAttribute('aria-expanded')).toBe('false')
  fireEvent.click(more)
  expect(rows()[0]!.querySelector('pre')!.textContent).toBe('FAIL tests/cart.spec.ts\n1 failed')
  // 刷新以后还展开着。
  await tick(DISPATCH_REFRESH_MS)
  expect(row(0).getByRole('button', { name: t('dispatch.auto.textHide') }).getAttribute('aria-expanded')).toBe('true')
  await click(row(0).getByRole('button', { name: '去看「修检查」' }))
  expect(document.activeElement).toBe(screen.getByRole('region', { name: '修检查' }))
})

it('自动开工的事：那一块标「自动」，说话前提示说了以后会怎样；普通的事没有', async () => {
  const api = bridge([group('网店'), thing('网店#1', '修检查', { auto: 'c1' }), thing('网店#2', '改结算页')])
  await open(api, '网店', false)
  const say = screen.getByRole('textbox', { name: t('dispatch.say.label') }), told = () => say.getAttribute('aria-describedby') && document.getElementById(say.getAttribute('aria-describedby')!)!.textContent
  expect(screen.getByRole('region', { name: '修检查' }).querySelector('header')!.textContent).toContain('自动')
  await click(block('修检查').getByRole('button', { name: t('dispatch.block.talk') }))
  expect(told()).toBe('这件事是自动开工的，要授权会停下等你。你在这里说话就算接手，后面和普通的事一样，权限也按你平时的设置。')
  expect(screen.getByRole('region', { name: '改结算页' }).querySelector('header')!.textContent).not.toContain('自动')
  await click(block('改结算页').getByRole('button', { name: t('dispatch.block.talk') }))
  expect(told()).toBeNull()
})

it('满了说明，两种都不能再加；读不出来时说一句，上次读到的还留着', async () => {
  const api = bridge(undefined, { 网店: Array.from({ length: maxRules }, (_, index) => say(`s${index}`, `0${index}:30`, `第 ${index} 件`)) })
  await open(api)
  expect(view().getByText(t('dispatch.auto.full', { n: maxRules }))).toBeTruthy()
  expect(['每天到点做件事', '每天检查，没过就修'].map(name => (view().getByRole('button', { name }) as HTMLButtonElement).disabled)).toEqual([true, true])
  api.broken = true
  await tick(DISPATCH_REFRESH_MS)
  expect(view().getByText(t('dispatch.auto.unreadKept'))).toBeTruthy()
  expect(rows()).toHaveLength(maxRules)
  api.broken = false
  await tick(DISPATCH_REFRESH_MS)
  expect(view().queryByText(t('dispatch.auto.unreadKept'))).toBeNull()
})

it('一进来就读不出来：说明白，不当成空的，也不给加', async () => {
  const api = bridge()
  api.broken = true
  await open(api)
  expect(view().getByText(t('dispatch.auto.unread'))).toBeTruthy()
  expect(view().queryByText(t('dispatch.auto.empty'))).toBeNull()
  expect(view().queryByRole('button', { name: '每天到点做件事' })).toBeNull()
})

it('切群不串：填到一半换群，另一个群看不到；回来还在。慢返回的规则只落在它自己的群里', async () => {
  const api = bridge(undefined, { 网店: [say('s1', '09:00', '网店的事')], 知识库: [say('k1', '10:00', '知识库的事')] })
  await open(api)
  await click(view().getByRole('button', { name: '每天到点做件事' }))
  fill('time', '06:45'); fill('text', '只给网店写的')
  // 网店的下一次读取很慢。
  let late!: (list: AutoRule[]) => void
  api.rules.mockImplementationOnce(() => new Promise(resolve => { late = resolve }))
  await tick(DISPATCH_REFRESH_MS)
  await click(groupButton('知识库'))
  await click(autoButton()!)
  expect(form()).toBeNull()
  expect(view('知识库').getAllByRole('listitem').map(item => item.textContent).join()).toContain('知识库的事')
  await act(async () => { late([say('s1', '09:00', '网店的事'), say('s2', '11:00', '网店迟到的')]) })
  expect(screen.getByRole('region', { name: t('dispatch.auto.of', { name: '知识库' }) }).textContent).not.toContain('网店')
  // 在知识库存一条，带的是知识库的 key。
  await click(view('知识库').getByRole('button', { name: '每天检查，没过就修' }))
  fill('command', 'pnpm test')
  // 存得慢，存的时候切回网店：结果不落到网店。
  let saved!: (list: AutoRule[] | null) => void
  api.saveRule.mockImplementationOnce((key, draft) => new Promise(resolve => { saved = () => resolve(api.change(key, list => [...list, { ...draft, id: 'k2', paused: false, createdAt: now }])) }))
  fireEvent.click(saveButton())
  expect(api.saveRule).toHaveBeenLastCalledWith('知识库', { time: '09:00', kind: 'check', command: 'pnpm test' })
  await click(groupButton('网店'))
  await click(autoButton()!)
  await act(async () => { saved(null) })
  expect(rows().map(item => item.textContent).join()).not.toContain('pnpm test')
  expect([field('time').value, field('text').value]).toEqual(['06:45', '只给网店写的'])
})

it('正在填的时候列表刷新、别的动作返回，填的内容都不丢；改的那一条被删了，存不上并说明', async () => {
  const api = bridge(undefined, { 网店: [say('s1', '09:00', '看反馈'), check('c1', '10:00', 'pnpm test')] })
  await open(api)
  await click(row(0).getByRole('button', { name: t('dispatch.auto.edit') }))
  fill('text', '看反馈，再把能改的改了')
  await tick(DISPATCH_REFRESH_MS * 2)
  await click(row(1).getByRole('button', { name: t('dispatch.auto.pause') }))
  expect(field('text').value).toBe('看反馈，再把能改的改了')
  // 这一条在别处被删了。
  api.store.set('网店', [check('c1', '10:00', 'pnpm test')])
  await tick(DISPATCH_REFRESH_MS)
  expect(field('text').value).toBe('看反馈，再把能改的改了')
  api.saveRule.mockResolvedValueOnce(null)
  await click(saveButton())
  expect(within(form()!).getByRole('alert').textContent).toBe(t('dispatch.auto.form.gone'))
  expect(field('text').value).toBe('看反馈，再把能改的改了')
})

const dot = () => autoButton()!.hasAttribute('aria-describedby')

it('群头入口的提醒点：有需要看、还没看过的结果才有；进过自动开工页就消掉，同一次不再提醒，有了新的一次才又出现', async () => {
  const api = bridge(undefined, { 网店: [check('c1', '07:00', 'pnpm test', { last: { at: now - hour, state: 'passed' } }), say('s1', '09:00', '看反馈', { last: { at: now - 2 * hour, state: 'working' } })] })
  await open(api, '网店', false)
  // 通过了的、还在干的不用提醒。
  expect(dot()).toBe(false)
  for (const state of ['waiting', 'review', 'stuck', 'failed', 'skipped', 'missed'] as const) {
    api.store.set('网店', [check('c1', '07:00', 'pnpm test', { last: { at: now - hour, state } })])
    await tick(DISPATCH_REFRESH_MS)
    expect([state, dot()]).toEqual([state, true])
    api.store.set('网店', [check('c1', '07:00', 'pnpm test', { last: { at: now - hour, state: 'done' } })])
    await tick(DISPATCH_REFRESH_MS)
    expect([state, dot()]).toEqual([state, false])
  }
  api.store.set('网店', [check('c1', '07:00', 'pnpm test', { last: { at: now - hour, state: 'stuck', fixes: 2 } })])
  await tick(DISPATCH_REFRESH_MS)
  expect(dot()).toBe(true)
  expect(document.getElementById(autoButton()!.getAttribute('aria-describedby')!)!.textContent).toBe(t('dispatch.auto.alert'))
  // 只有按钮名，不带条数。
  expect(autoButton()!.textContent).toBe(`自动开工${t('dispatch.auto.alert')}`)
  await click(autoButton()!)
  await click(view().getByRole('button', { name: t('dispatch.auto.back') }))
  await tick(DISPATCH_REFRESH_MS)
  expect(dot()).toBe(false)
  // 记在本机：重新打开页面也不再提醒这一次。
  cleanup()
  render(<DispatchPage bridge={api as unknown as DispatchBridge} initial={{ at: now, groups: api.list }} t={t} />)
  await settle()
  await click(groupButton('网店'))
  expect(dot()).toBe(false)
  // 又跑了一次、还是没修好：是新的一次，再提醒。
  api.store.set('网店', [check('c1', '07:00', 'pnpm test', { last: { at: now, state: 'stuck', fixes: 2 } })])
  await tick(DISPATCH_REFRESH_MS)
  expect(dot()).toBe(true)
  // 别的群不受影响。
  await click(groupButton('知识库'))
  expect(dot()).toBe(false)
})

it('要他动手的结果「去看」是醒目按钮；有改动等他看的直接进那件事的「看改动」，其余进它的对话', async () => {
  const api = bridge([group('网店'), thing('网店#1', '修检查'), thing('网店#2', '看反馈'), thing('网店#3', '写说明'), thing('网店#4', '备份')], { 网店: [
    check('c1', '07:00', 'pnpm test', { last: { at: now - hour, state: 'stuck', fixes: 2, thing: '网店#1' } }),
    say('s1', '08:00', '看反馈', { last: { at: now - hour, state: 'review', thing: '网店#2' } }),
    say('s2', '09:00', '写说明', { last: { at: now - hour, state: 'waiting', thing: '网店#3' } }),
    say('s3', '10:00', '备份', { last: { at: now - hour, state: 'done', thing: '网店#4' } })] })
  api.changes.mockImplementation(async () => ({ at: now, places: [] }))
  await open(api)
  const go = (index: number) => row(index).getByRole('button', { name: /^去看/u })
  expect([0, 1, 2, 3].map(index => [go(index).textContent, go(index).hasAttribute('data-solid')])).toEqual([['去看「修检查」', true], ['去看「看反馈」的改动', true], ['去看「写说明」', true], ['去看「备份」', false]])
  await click(go(1))
  // 直接是那件事的看改动页。
  expect(api.changes).toHaveBeenLastCalledWith('网店#2')
  expect(screen.queryByRole('textbox', { name: t('dispatch.say.label') })).toBeNull()
  // 沿用看改动的返回：回到那件事的对话。
  fireEvent.keyDown(document, { key: 'Escape' })
  await settle()
  expect(screen.getByRole('region', { name: '看反馈' })).toBeTruthy()
  await click(autoButton()!)
  await click(go(0))
  expect(document.activeElement).toBe(screen.getByRole('region', { name: '修检查' }))
  expect(screen.getByRole('textbox', { name: t('dispatch.say.label') })).toBeTruthy()
})

it('改这一条时表单在那一条原位展开，新加的在列表下面', async () => {
  const api = bridge(undefined, { 网店: [say('s1', '09:00', '看反馈'), check('c1', '10:00', 'pnpm test'), say('s2', '11:00', '写说明')] })
  await open(api)
  await click(row(1).getByRole('button', { name: t('dispatch.auto.edit') }))
  expect(rows()).toHaveLength(3)
  expect(rows()[1]!.contains(form())).toBe(true)
  expect(field('command').value).toBe('pnpm test')
  // 换着改另一条：表单跟过去，上一条恢复原样。
  await click(row(2).getByRole('button', { name: t('dispatch.auto.edit') }))
  expect(rows()[2]!.contains(form())).toBe(true)
  expect(rows()[1]!.textContent).toContain('pnpm test')
  await click(within(form()!).getByRole('button', { name: t('dispatch.auto.form.cancel') }))
  await click(view().getByRole('button', { name: '每天到点做件事' }))
  expect(rows().some(item => item.contains(form()))).toBe(false)
  expect(rows()[2]!.compareDocumentPosition(form()!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
})

it('已结束的按那件事现在的样子分开说：已合回、不要了、你已接手；查不到才用通用说法', async () => {
  const api = bridge([group('网店'), thing('网店#1', '甲', { state: 'merged', closedAt: now - min }), thing('网店#2', '乙', { state: 'dropped', closedAt: now - min }), thing('网店#3', '丙')], { 网店: [
    say('s1', '06:00', '甲', { last: { at: now - hour, state: 'stopped', thing: '网店#1' } }), say('s2', '07:00', '乙', { last: { at: now - hour, state: 'stopped', thing: '网店#2' } }),
    say('s3', '08:00', '丙', { last: { at: now - hour, state: 'stopped', thing: '网店#3' } }), say('s4', '09:00', '丁', { last: { at: now - hour, state: 'stopped', thing: '网店#9' } }),
    say('s5', '10:00', '戊', { last: { at: now - hour, state: 'stopped' } })] })
  await open(api)
  expect(rows().map(item => item.querySelector('[data-state]')!.textContent)).toEqual([
    '上次已合回这件事已经合回项目。今天 14:00去看「甲」', '上次不要了这件事你已经不要了，改动没进项目。今天 14:00去看「乙」', '上次你已接手你在这件事里说过话，已经接手，这次自动跑到这里结束。今天 14:00去看「丙」',
    '上次已结束这次自动跑已结束：你叫停或接手了，或这件事已合回、不要了。今天 14:00', '上次已结束这次自动跑已结束：你叫停或接手了，或这件事已合回、不要了。今天 14:00'])
})

it('时间框旁写出存好后第一次什么时候跑，随填写更新：今天这个时刻过了就是明天', async () => {
  const api = bridge()
  await open(api)
  await click(view().getByRole('button', { name: '每天到点做件事' }))
  const first = () => document.getElementById(field('time').getAttribute('aria-describedby') ?? '')?.textContent
  // 现在是 15:00。
  expect(first()).toBe('存好后第一次：明天 09:00')
  fill('time', '18:30')
  expect(first()).toBe('存好后第一次：今天 18:30')
  fill('time', '15:00')
  expect(first()).toBe('存好后第一次：明天 15:00')
  fill('time', '15:01')
  expect(first()).toBe('存好后第一次：今天 15:01')
  fill('time', '')
  expect(first()).toBeUndefined()
  expect([firstRun('23:59', now), firstRun('00:00', now), firstRun('25:00', now)]).toEqual([new Date(2026, 11, 20, 23, 59).getTime(), new Date(2026, 11, 21).getTime(), undefined])
})

const foreground = (on: boolean) => act(() => { document.documentElement.dataset.foreground = String(on); window.dispatchEvent(new Event('monitor-foreground')) })
const editButton = (index: number) => row(index).getByRole('button', { name: /^(改这一条|接着改)/u })
const addButton = (name: string) => view().getByRole('button', { name })
const back = () => click(view().getByRole('button', { name: t('dispatch.auto.back') }))

it('草稿各留各的：填到一半去改另一条或去加一条，原来填的不丢，切回来还在；存好或点「不存了」才清', async () => {
  const api = bridge(undefined, { 网店: [say('s1', '09:00', '看反馈'), check('c1', '10:00', 'pnpm test')] })
  await open(api)
  await click(editButton(0))
  fill('text', '看反馈，改到一半')
  // 去改另一条：第一条的草稿留着，按钮上说得出来。
  await click(editButton(1))
  expect(field('command').value).toBe('pnpm test')
  expect(editButton(0).textContent).toBe('接着改（还没存）')
  fill('command', 'pnpm check')
  // 去加一条：两条改到一半的都还在。
  await click(addButton('每天到点做件事'))
  expect([editButton(0).textContent, editButton(1).textContent]).toEqual(['接着改（还没存）', '接着改（还没存）'])
  fill('time', '06:10'); fill('text', '新加的写到一半')
  await click(editButton(1))
  expect(field('command').value).toBe('pnpm check')
  await click(editButton(0))
  expect(field('text').value).toBe('看反馈，改到一半')
  // 新加的那条也在；从另一种加法进来只换种类，填的还在。
  await click(addButton('每天检查，没过就修'))
  expect(field('time').value).toBe('06:10')
  fill('command', 'npm test')
  await click(editButton(0))
  await click(addButton('每天到点做件事'))
  expect([field('time').value, field('text').value]).toEqual(['06:10', '新加的写到一半'])
  // 没存上的也留着，切走再回来说明还在。
  api.broken = true
  await click(saveButton())
  expect(why()).toBe(t('dispatch.auto.form.failed', { n: maxRules }))
  await click(editButton(0))
  await click(addButton('每天到点做件事'))
  expect([field('text').value, why()]).toEqual(['新加的写到一半', t('dispatch.auto.form.failed', { n: maxRules })])
  api.broken = false
  // 存好了清掉这一份，别的草稿不受影响。
  await click(saveButton())
  expect(api.saveRule).toHaveBeenLastCalledWith('网店', { time: '06:10', kind: 'say', text: '新加的写到一半' })
  expect(form()).toBeNull()
  expect(rows()).toHaveLength(3)
  await click(addButton('每天到点做件事'))
  expect([field('time').value, field('text').value]).toEqual(['09:00', ''])
  // 点「不存了」只清这一份。
  await click(editButton(2))
  expect(field('command').value).toBe('pnpm check')
  await click(within(form()!).getByRole('button', { name: t('dispatch.auto.form.cancel') }))
  expect([editButton(1).textContent, editButton(2).textContent]).toEqual(['接着改（还没存）', '改这一条'])
  await click(editButton(2))
  expect(field('command').value).toBe('pnpm test')
  // 打开没动过的不算草稿。
  await click(editButton(1))
  expect(editButton(2).textContent).toBe('改这一条')
  expect(field('text').value).toBe('看反馈，改到一半')
  // 换群、离开页面回来也都在。
  await back()
  await click(autoButton()!)
  expect(field('text').value).toBe('看反馈，改到一半')
})

it('正在存的时候离开再回来：按钮仍点不了，不会再存一次；请求回来后才收起', async () => {
  const api = bridge()
  await open(api)
  await click(addButton('每天到点做件事'))
  fill('text', '备份')
  let done!: () => void
  api.saveRule.mockImplementationOnce((key, draft) => new Promise(resolve => { done = () => resolve(api.change(key, list => [...list, { ...draft, id: 'n1', paused: false, createdAt: now }])) }))
  fireEvent.click(saveButton())
  await settle()
  await back()
  await click(autoButton()!)
  const saving = () => within(form()!).getByRole('button', { name: t('dispatch.auto.form.saving') }) as HTMLButtonElement
  expect([saving().disabled, field('text').disabled]).toEqual([true, true])
  fireEvent.submit(form()!)
  await settle()
  expect(api.saveRule).toHaveBeenCalledTimes(1)
  // 存的这会儿另开一份也存不了。
  await click(groupButton('知识库'))
  await click(groupButton('网店'))
  await click(autoButton()!)
  await act(async () => { done() })
  expect(form()).toBeNull()
  expect(rows().map(item => item.getAttribute('aria-label'))).toEqual([t('dispatch.auto.rule', { time: '09:00', what: '备份' })])
  expect(api.saveRule).toHaveBeenCalledTimes(1)
})

it('提醒点记的是哪一次的哪个状态：同一次从在干变成等你看，时间没变也要提醒', async () => {
  const at = now - hour
  const api = bridge(undefined, { 网店: [say('s1', '09:00', '看反馈', { last: { at, state: 'working' } })] })
  await open(api)
  await back()
  expect(dot()).toBe(false)
  for (const state of ['waiting', 'review', 'stuck'] as const) {
    api.store.set('网店', [say('s1', '09:00', '看反馈', { last: { at, state } })])
    await tick(DISPATCH_REFRESH_MS)
    expect([state, dot()]).toEqual([state, true])
    await click(autoButton()!)
    await back()
    await tick(DISPATCH_REFRESH_MS)
    expect([state, dot()]).toEqual([state, false])
  }
})

it('真的显示出来才算看过：离开后才回来的结果、被表单盖住的结果、页面不在前台时的结果都不算', async () => {
  const stuck = [check('c1', '07:00', 'pnpm test', { last: { at: now, state: 'stuck', fixes: 2 } })]
  const api = bridge(undefined, { 网店: [check('c1', '07:00', 'pnpm test', { last: { at: now - hour, state: 'passed' } })] })
  await open(api)
  // 这一次读得慢，他先回了群聊，结果后到。
  let late!: (list: AutoRule[]) => void
  api.rules.mockImplementationOnce(() => new Promise(resolve => { late = resolve }))
  await tick(DISPATCH_REFRESH_MS)
  await back()
  api.store.set('网店', stuck)
  await act(async () => { late(stuck) })
  await tick(DISPATCH_REFRESH_MS)
  expect(dot()).toBe(true)
  await click(autoButton()!)
  await back()
  expect(dot()).toBe(false)
  // 正在改这一条，结果被表单盖住。
  await click(autoButton()!)
  await click(editButton(0))
  api.store.set('网店', [check('c1', '07:00', 'pnpm test', { last: { at: now + min, state: 'failed' } })])
  await tick(DISPATCH_REFRESH_MS)
  await back()
  expect(dot()).toBe(true)
  // 收起表单、看到了才消。
  await click(autoButton()!)
  await click(within(form()!).getByRole('button', { name: t('dispatch.auto.form.cancel') }))
  expect(row(0).getByText('没跑成')).toBeTruthy()
  // 页面退到后台时不记；回到前台看到了才记。
  await foreground(false)
  api.store.set('网店', [check('c1', '07:00', 'pnpm test', { last: { at: now + 2 * min, state: 'missed' } })])
  await tick(DISPATCH_REFRESH_MS)
  expect(JSON.parse(localStorage.getItem('dsh-dispatch-auto-seen')!)).toEqual({ 网店: { c1: `${now + min}:failed` } })
  await foreground(true)
  await settle()
  expect(JSON.parse(localStorage.getItem('dsh-dispatch-auto-seen')!)).toEqual({ 网店: { c1: `${now + 2 * min}:missed` } })
})

it('改暂停着的那一条：不写第一次几点，说明恢复后才会到点做', async () => {
  const api = bridge(undefined, { 网店: [say('s1', '09:00', '看反馈', { paused: true }), say('s2', '10:00', '写说明')] })
  await open(api)
  const first = () => document.getElementById(field('time').getAttribute('aria-describedby') ?? '')?.textContent
  await click(editButton(0))
  expect(first()).toBe('这一条暂停着，点「恢复」后才会到点做。')
  fill('time', '18:30')
  expect(first()).toBe('这一条暂停着，点「恢复」后才会到点做。')
  await click(editButton(1))
  expect(first()).toBe('存好后第一次：明天 10:00')
})

it('已结束、那件事还开着：还算自动开工的是已叫停，不算了的是你已接手', async () => {
  const api = bridge([group('网店'), thing('网店#1', '甲', { auto: 's1' }), thing('网店#2', '乙')], { 网店: [
    say('s1', '06:00', '甲', { last: { at: now - hour, state: 'stopped', thing: '网店#1' } }), say('s2', '07:00', '乙', { last: { at: now - hour, state: 'stopped', thing: '网店#2' } })] })
  await open(api)
  expect(rows().map(item => item.querySelector('[data-state]')!.textContent)).toEqual([
    '上次已叫停你叫停了这次自动跑。这件事还开着，你在里面说话就算接手。今天 14:00去看「甲」', '上次你已接手你在这件事里说过话，已经接手，这次自动跑到这里结束。今天 14:00去看「乙」'])
})

/** 关掉再打开监控台：记在页面里的全没了，只剩存着的那些。 */
async function reopen(api: ReturnType<typeof bridge>, disk: ReturnType<typeof notesDisk>) {
  const next = disk.reopened()
  cleanup(); resetDispatchMemory()
  await open(Object.assign(api, { project: next.project }))
  return next
}

it.each(quits)('新加的填了一半、改的那条也改了一半，%s后重开都在：不抢焦点，不自己存成规则', async (_, quit) => {
  const api = bridge(undefined, { 网店: [say('r1', '09:00', '看反馈')] }), disk = notesDisk()
  await open(Object.assign(api, { project: disk.project }))
  await click(row().getByRole('button', { name: t('dispatch.auto.edit') }))
  fill('text', '看昨天的反馈')
  await click(view().getByRole('button', { name: '每天检查，没过就修' }))
  fill('time', '07:10'); fill('command', 'pnpm te')
  await act(async () => { await quit() })
  await reopen(api, disk)
  expect([field('time').value, field('command').value]).toEqual(['07:10', 'pnpm te'])
  expect(form()!.contains(document.activeElement)).toBe(false)
  await click(row().getByRole('button', { name: t('dispatch.auto.editDraft') }))
  expect(field('text').value).toBe('看昨天的反馈')
  expect(document.activeElement).toBe(field('time'))
  expect(api.saveRule).not.toHaveBeenCalled()
})

it('存成规则、点了「不存了」以后，存着的马上删掉，重开不会再出现', async () => {
  const api = bridge(), disk = notesDisk()
  await open(Object.assign(api, { project: disk.project }))
  await click(view().getByRole('button', { name: '每天到点做件事' }))
  fill('text', '看反馈'); await tick(500)
  expect([...disk.saved.keys()]).toEqual(['auto:网店'])
  await click(saveButton())
  expect(disk.saved.size).toBe(0)
  await click(view().getByRole('button', { name: '每天到点做件事' }))
  fill('text', '再来一条'); await tick(500)
  await click(within(form()!).getByRole('button', { name: t('dispatch.auto.form.cancel') }))
  expect(disk.saved.size).toBe(0)
  await reopen(api, disk)
  expect(form()).toBeNull()
  expect(rows()).toHaveLength(1)
})

it.each([
  ['整份不对', { drafts: {}, open: 3 }], ['每一项都不对', { drafts: [null, { slot: '', form: { kind: '别的', time: '09:00', text: '', command: '' } }, { slot: 'r1', form: { kind: 'say', time: 9 } }], open: '' }],
])('存着的自动开工坏了（%s），页面照常打开、照常填', async (_, value) => {
  const api = bridge()
  await open(Object.assign(api, { project: notesDisk({ 'auto:网店': value }).project }))
  expect(form()).toBeNull()
  await click(view().getByRole('button', { name: '每天到点做件事' }))
  fill('text', '看反馈')
  await click(saveButton())
  expect(rows()).toHaveLength(1)
})

it('填的内容没存上，就在表单里写明；存上了收起', async () => {
  const api = bridge(), disk = notesDisk()
  disk.broken = true
  await open(Object.assign(api, { project: disk.project }))
  await click(view().getByRole('button', { name: '每天到点做件事' }))
  fill('text', '看反'); await tick(500)
  expect(within(form()!).getByRole('alert').textContent).toBe(t('dispatch.notes.lost'))
  disk.broken = false
  fill('text', '看反馈'); await tick(500)
  expect(within(form()!).queryByRole('alert')).toBeNull()
})
