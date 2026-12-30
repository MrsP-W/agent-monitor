import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { takeBack, type Held } from './monitor/held.ts'
import { justDismissed, restoreDismissed, subscribeDismissed } from './monitor/dismissed.ts'
import { Appear } from '../motion.ts'
import type { WorkbenchText } from './WorkbenchShell.tsx'
import css from './Undo.module.css'

/** 点了还没发出去的那几秒：写着要发什么，能撤回。撤回后焦点交给 onBack。 */
export function HeldLine({ held, id, t, onBack }: { held: Held; id: string; t: WorkbenchText; onBack?: () => void }) {
  const left = () => Math.max(1, Math.ceil((held.at - Date.now()) / 1000))
  const [seconds, setSeconds] = useState(left), button = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    const timer = setInterval(() => setSeconds(left()), 250)
    return () => clearInterval(timer)
  }, [held])
  // 选项多、补充长时，撤回可能在看不见的地方。
  useEffect(() => { button.current?.scrollIntoView?.({ block: 'nearest' }) }, [])
  // 刚按过的按钮收走了，焦点接到「撤回」上；他已经在别处操作的不抢。
  useEffect(() => {
    const now = document.activeElement
    if (!now || now === document.body || now.matches(':disabled')) button.current?.focus({ preventScroll: true })
  }, [])
  return <p className={css.held} data-held="">
    <span role="status">{t('undo.held', { label: held.label })}</span>
    <span aria-hidden="true">{t('undo.seconds', { n: seconds })}</span>
    <button ref={button} type="button" onClick={() => { takeBack(id); onBack?.() }}>{t('undo.takeBack')}</button>
  </p>
}

/** 点过「不用处理」后，底下留几秒「撤销」。连着点的几件一起撤。 */
export function DismissedBar({ t }: { t: WorkbenchText }) {
  const count = useSyncExternalStore(subscribeDismissed, justDismissed)
  return <Appear on={count > 0} look="menu" className={css.bar} role="status" data-undo-dismiss="">
    <span>{t('undo.dismissed', { n: count })}</span>
    <button type="button" onClick={restoreDismissed}>{t('undo.restore')}</button>
  </Appear>
}
