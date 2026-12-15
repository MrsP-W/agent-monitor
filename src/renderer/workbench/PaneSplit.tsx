import { useEffect, useRef } from 'react'
import type { CSSProperties, KeyboardEvent, PointerEvent } from 'react'
import { PANE_STEP, type PaneFit } from './monitor/layout.ts'
import css from './WorkbenchShell.module.css'

/** 拖动期间在根节点上做记号：样式据此把光标固定成调整形状，并且不选中文字。 */
function markDrag(axis: 'x' | 'y' | undefined) {
  if (axis) document.documentElement.dataset.paneDrag = axis
  else delete document.documentElement.dataset.paneDrag
}

/**
 * 两个模块之间的分隔条：按住拖动、方向键微调、双击恢复默认。
 * `axis` 为 x 时左右拖（竖条），为 y 时上下拖（横条）。
 */
export function PaneSplit({ axis, label, fit, pane, style, onResize, onReset }: {
  axis: 'x' | 'y'
  label: string
  fit: PaneFit
  pane: string
  style?: CSSProperties
  onResize: (px: number) => void
  onReset: () => void
}) {
  const drag = useRef<{ id: number; origin: number; base: number; stop: () => void } | null>(null)
  const point = (event: PointerEvent<HTMLDivElement>) => axis === 'x' ? event.clientX : event.clientY
  useEffect(() => () => drag.current?.stop(), [])
  const end = (event: PointerEvent<HTMLDivElement>) => {
    if (drag.current?.id === event.pointerId) drag.current.stop()
  }
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const [back, forward] = axis === 'x' ? ['ArrowLeft', 'ArrowRight'] : ['ArrowUp', 'ArrowDown']
    const next = event.key === back ? fit.value - PANE_STEP : event.key === forward ? fit.value + PANE_STEP
      : event.key === 'Home' ? fit.min : event.key === 'End' ? fit.max : undefined
    if (next === undefined) return
    event.preventDefault()
    onResize(next)
  }
  return <div className={css.paneSplit} data-pane-split={pane} data-axis={axis} data-window-drag-exclude="" style={style}
    role="separator" aria-orientation={axis === 'x' ? 'vertical' : 'horizontal'} aria-label={label}
    aria-valuemin={fit.min} aria-valuemax={fit.max} aria-valuenow={fit.value} tabIndex={0}
    onPointerDown={(event) => {
      if (event.button !== 0 || drag.current) return
      event.preventDefault()
      const el = event.currentTarget
      const id = event.pointerId
      const wide = window.matchMedia?.('(min-width: 761px)')
      const visibilityChanged = () => { if (!wide?.matches) stop() }
      const stop = () => {
        drag.current = null
        markDrag(undefined)
        window.removeEventListener('blur', stop)
        wide?.removeEventListener('change', visibilityChanged)
        if (el.hasPointerCapture?.(id)) el.releasePointerCapture(id)
      }
      el.setPointerCapture?.(id)
      drag.current = { id, origin: point(event), base: fit.value, stop }
      window.addEventListener('blur', stop)
      wide?.addEventListener('change', visibilityChanged)
      markDrag(axis)
    }}
    onPointerMove={(event) => {
      const active = drag.current
      if (active?.id === event.pointerId) onResize(active.base + point(event) - active.origin)
    }}
    onPointerUp={end} onPointerCancel={end} onLostPointerCapture={end}
    onDoubleClick={onReset} onKeyDown={onKeyDown} />
}
