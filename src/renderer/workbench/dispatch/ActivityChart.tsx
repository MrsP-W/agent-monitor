import { useState } from 'react'
import type { DispatchModel } from './model.ts'
import css from './DispatchWave.module.css'

/** 活动图的一格：从 at 起的半分钟里，各家做了几步、出错几次。 */
export interface ActivitySlot {
  readonly at: number
  /** 按各家的编号排。 */
  readonly counts: readonly number[]
  readonly errors: number
}

const p2 = (n: number) => String(n).padStart(2, '0')
const clock = (at: number, seconds: boolean) => { const date = new Date(at); return `${p2(date.getHours())}:${p2(date.getMinutes())}${seconds ? ':' + p2(date.getSeconds()) : ''}` }
const sum = (items: readonly number[]) => items.reduce((total, n) => total + n, 0)

/** 近 30 分钟每半分钟各家做了几步。鼠标移到哪一格，上面一行就换成那一格的数。 */
export function ActivityChart({ slots, sources }: { slots: readonly ActivitySlot[]; sources: DispatchModel['sources'] }) {
  const [over, setOver] = useState<number>()
  const totals = sources.map((_, index) => sum(slots.map(slot => slot.counts[index] ?? 0))), errors = sum(slots.map(slot => slot.errors))
  // 只有零星几步时不把它们拉到顶，免得看着很忙。
  const most = Math.max(3, ...slots.map(slot => sum(slot.counts)))
  const picked = over === undefined ? undefined : slots[over]
  const summary = sum(totals) ? sources.map((source, index) => `${source.name} ${totals[index]} 步`).join('，') + (errors ? `，过程中报错 ${errors} 次` : '') : '没有新的步骤'
  const label = `近 30 分钟的活动：${summary}`
  // 一步都没有时只写一句话，高度让给波形，不留一整块空图。
  if (!sum(totals)) return <section className={css.activity} data-dispatch-activity="" data-empty="" aria-label={label}><p>近 30 分钟没有新的步骤</p></section>
  return <section className={css.activity} data-dispatch-activity="" aria-label={label}>
    <header>
      <h4>{picked ? `${clock(picked.at, true)} 起半分钟` : '近 30 分钟的步数'}</h4>
      {sources.map((source, index) => {
        const count = picked ? picked.counts[index] ?? 0 : totals[index]!
        return <span key={source.agent} data-agent={source.agent} data-off={count ? undefined : ''}><i aria-hidden="true" />{source.name} <b>{count}</b></span>
      })}
      {(picked ? picked.errors : errors) > 0 && <span data-kind="error" title="助手做事时遇到的小错，不等于停下"><i aria-hidden="true" />过程报错 <b>{picked ? picked.errors : errors}</b></span>}
    </header>
    <div className={css.bars} aria-hidden="true" onPointerLeave={() => setOver(undefined)} onPointerMove={(event) => {
      const box = event.currentTarget.getBoundingClientRect()
      if (box.width > 0) setOver(Math.max(0, Math.min(slots.length - 1, Math.floor((event.clientX - box.left) / box.width * slots.length))))
    }}>
      {slots.map((slot, index) => <span key={slot.at} data-over={over === index ? '' : undefined} data-error={slot.errors ? '' : undefined}>
        {sources.map((source, n) => slot.counts[n] ? <i key={source.agent} data-agent={source.agent} style={{ height: `${slot.counts[n]! / most * 100}%` }} /> : null)}
      </span>)}
    </div>
    <footer aria-hidden="true">{[0, 20, 40].map(index => <span key={index}>{slots[index] && clock(slots[index]!.at, false)}</span>)}<span>现在</span></footer>
  </section>
}
