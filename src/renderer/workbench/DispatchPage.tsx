import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react'
import type { CommitteeBridge, CommitteeSnapshot } from '../../shared/committee.ts'
import type { DispatchBridge } from '../../shared/dispatch.ts'
import { IconPanelLeftOutlineMedium, IconPlusOutlineMedium } from '../primitives/icons/index.tsx'
import { DailyPlan } from './DailyPlan.tsx'
import { caseLine, DispatchCommittee, listCases, openCase, titleOf, useOpenCase } from './DispatchCommittee.tsx'
import { isEscape } from './monitor/keys.ts'
import { fitPane } from './monitor/layout.ts'
import { PaneSplit } from './PaneSplit.tsx'
import type { WorkbenchText } from './WorkbenchShell.tsx'
import { Glide, useAppear, useSlide } from '../motion.ts'
import page from './DispatchPage.module.css'
import css from './DispatchShell.module.css'

const WIDTH = 'dsh-dispatch-list'
/** 收起了清单，重开监控台还是那样。 */
const FOLDED = 'dsh-dispatch-folded'
/** 上次停在立项还是今日分工。 */
const TAB = 'dsh-dispatch-tab'
type DispatchTab = 'cases' | 'daily'
/** 放得下两栏，和样式表里的分界一致；再窄清单就是抽屉，不算收起。 */
const LIST_FITS = 700
const stored = (key: string) => { try { return localStorage.getItem(key) } catch { return null } }
const store = (key: string, value: string | undefined) => { try { if (value === undefined) localStorage.removeItem(key); else localStorage.setItem(key, value) } catch { /* 这次窗口里仍然有效。 */ } }

/** 调度页：左边是立项清单，右边是选中的那一份；一份也没有时，整页就是写想法。有今日分工时顶部显示页签切换，仅今日分工可用时直接显示今日分工。 */
export function DispatchPage({
  bridge,
  voice,
  snapshot,
  t,
  dailyNeed = null,
  openOnce,
  onOpened,
}: {
  bridge?: CommitteeBridge | undefined
  /** 说话输入和今日分工用的那一份。 */
  voice: DispatchBridge
  snapshot: CommitteeSnapshot | undefined
  t: WorkbenchText
  dailyNeed?: boolean | null
  /** 点进来时指定停在哪一边，只管这一次。 */
  openOnce?: DispatchTab | undefined
  onOpened?: () => void
}) {
  const hasCases = bridge !== undefined
  const hasDaily = voice.daily !== undefined && dailyNeed !== null
  const showTabs = hasCases && hasDaily
  const [tab, setTab] = useState<DispatchTab>(() => {
    // 打开时只有一边能用，就停在那一边：另一边晚一步查到，只多出页签，不把他正在看、正在说的切走。
    if (hasCases !== hasDaily) return hasDaily ? 'daily' : 'cases'
    return openOnce ?? (stored(TAB) === 'daily' ? 'daily' : 'cases')
  })
  useEffect(() => {
    if (!openOnce) return
    // 要去的那一边还没查到时先记着，查到了再过去。
    if (!(openOnce === 'cases' ? hasCases : hasDaily)) return
    setTab(openOnce)
    onOpened?.()
  }, [openOnce, hasCases, hasDaily, onOpened])
  const activeTab: DispatchTab = showTabs ? tab : hasDaily ? 'daily' : 'cases'
  const tabRefs = useRef<Record<DispatchTab, HTMLButtonElement | null>>({ cases: null, daily: null })
  const switchTab = (next: DispatchTab) => { onOpened?.(); setTab(next); store(TAB, next) }
  const onTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const order: readonly DispatchTab[] = ['cases', 'daily']
    const index = order.indexOf(activeTab)
    let next: DispatchTab | undefined
    if (event.key === 'ArrowRight') next = order[(index + 1) % order.length]
    else if (event.key === 'ArrowLeft') next = order[(index + order.length - 1) % order.length]
    else if (event.key === 'Home') next = order[0]
    else if (event.key === 'End') next = order[order.length - 1]
    if (!next) return
    event.preventDefault()
    switchTab(next)
    tabRefs.current[next]?.focus()
  }

  const tabs = useSlide<HTMLDivElement>('[aria-selected="true"]'), rows = useRef<HTMLDivElement>(null), shade = useAppear<HTMLButtonElement>('veil')
  const open = useOpenCase(snapshot), [now, setNow] = useState(Date.now)
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 30_000); return () => clearInterval(timer) }, [])
  const box = useRef<HTMLDivElement>(null), [width, setWidth] = useState(0), [wanted, setWanted] = useState(() => Number(stored(WIDTH)) || undefined)
  const [folded, setFolded] = useState(() => stored(FOLDED) === '1'), [drawer, setDrawer] = useState(false)
  useEffect(() => { if (typeof ResizeObserver === 'undefined' || !box.current) return; const watch = new ResizeObserver(([entry]) => setWidth(entry!.contentRect.width)); watch.observe(box.current); return () => watch.disconnect() }, [])
  // 换了一份就收起抽屉：清单里点的、点系统提醒过来的都一样。
  useEffect(() => setDrawer(false), [open])
  const fit = fitPane(wanted ?? Math.min(320, Math.max(240, width * .18)), width, 190, 460, 400)
  const resize = (next?: number) => { setWanted(next); store(WIDTH, next === undefined ? undefined : String(Math.round(next))) }
  const narrow = width > 0 && width < LIST_FITS
  const fold = (to: boolean) => { setFolded(to); store(FOLDED, to ? '1' : undefined) }
  const show = () => { if (narrow) setDrawer(true); else fold(false) }
  const hide = () => { if (narrow) setDrawer(false); else fold(true) }

  const groups = snapshot ? listCases(snapshot) : [], empty = snapshot !== undefined && groups.length === 0 && !snapshot.lost
  const others = snapshot?.waiting.filter(id => id !== open).length ?? 0
  const label = others > 0 ? t('dispatch.list.showWaiting', { n: others }) : t('dispatch.list.show')
  const pick = (id: string | null) => { openCase(id); setDrawer(false) }
  return <div ref={box} className={`${page.dispatch} ${css.shell}`} data-cases="" onKeyDown={event => { if (isEscape(event) && drawer) { event.preventDefault(); setDrawer(false) } }}>
    {showTabs && <header className={css.tabsBar}>
      <div ref={tabs} className={css.tabs} role="tablist" aria-label={t('dispatch.tabs')}>
        <button ref={node => { tabRefs.current.cases = node }} type="button" role="tab" className={css.tab} aria-selected={activeTab === 'cases'} tabIndex={activeTab === 'cases' ? 0 : -1} onClick={() => switchTab('cases')} onKeyDown={onTabKeyDown}>{t('dispatch.tab.cases')}</button>
        <button ref={node => { tabRefs.current.daily = node }} type="button" role="tab" className={css.tab} aria-selected={activeTab === 'daily'} tabIndex={activeTab === 'daily' ? 0 : -1} onClick={() => switchTab('daily')} onKeyDown={onTabKeyDown}>{t('dispatch.tab.daily')}{dailyNeed && <i className={css.tabMark} data-appear="" aria-hidden="true" />}</button>
      </div>
    </header>}
    {activeTab === 'daily' && voice.daily ? (
      <DailyPlan daily={voice.daily} t={t} />
    ) : bridge ? (
      <div className={css.page} data-page="" data-drawer={drawer ? '' : undefined} data-no-list={folded ? '' : undefined} data-empty={empty ? '' : undefined} style={width > 0 ? { '--list': `${fit.value}px` } as CSSProperties : undefined}>
        {!empty && <nav className={css.list} aria-label={t('dispatch.list')}>
          <header><h2>{t('dispatch.list')}</h2><button type="button" className={css.icon} aria-label={t('dispatch.list.hide')} title={t('dispatch.list.hide')} onClick={hide}><IconPanelLeftOutlineMedium size={16} /></button></header>
          <button type="button" className={css.new} aria-current={open === null ? 'true' : undefined} onClick={() => pick(null)}><IconPlusOutlineMedium size={16} />{t('dispatch.list.new')}</button>
          {!!snapshot?.lost && <p className={css.lost} role="note">{t('dispatch.committee.lost', { n: snapshot.lost })}</p>}
          <Glide within={rows} ready={snapshot !== undefined} order={groups.map(({ kind, items }) => kind + items.map(item => item.id).join('\n')).join('\n')}><div ref={rows} className={css.rows}>{snapshot && groups.map(({ kind, items }) => <section key={kind} aria-label={t(`dispatch.list.${kind}`)}>
            <h3>{t(`dispatch.list.${kind}`)}</h3>
            <ul>{items.map(item => <li key={item.id} data-glide={item.id}><button type="button" className={css.row} aria-current={item.id === open ? 'true' : undefined} onClick={() => pick(item.id)}>
              <b>{titleOf(item)}</b><small data-need={kind === 'waiting' ? '' : undefined}>{caseLine(item, snapshot, t, now)}</small></button></li>)}</ul>
          </section>)}</div></Glide>
        </nav>}
        {!empty && width > 0 && <div className={css.split}><PaneSplit pane="cases" axis="x" label={t('dispatch.list.resize')} fit={fit} onResize={resize} onReset={() => resize()} /></div>}
        {drawer && <button ref={shade} type="button" className={css.shade} data-window-drag-exclude="" aria-label={t('dispatch.list.close')} onClick={() => setDrawer(false)} />}
        <div className={css.case}><DispatchCommittee bridge={bridge} voice={voice} snapshot={snapshot} t={t} now={now} open={open}
          list={!empty && <button type="button" className={css.icon} data-list="" aria-label={label} title={label} onClick={show}><IconPanelLeftOutlineMedium size={16} />{others > 0 && <em aria-hidden="true">{others}</em>}</button>} /></div>
      </div>
    ) : null}
  </div>
}
