import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import type { RoomMember } from '../../../shared/rooms.ts'
import { isEscape } from '../monitor/keys.ts'
import css from './Rooms.module.css'

/** 岗位头像：名字第一个字，底色是负责它的那一家。 */
export function Face({ name, agent, small }: { name: string; agent: string; small?: boolean }) {
  return <span className={css.face} data-agent={agent} data-small={small ? '' : undefined} aria-hidden="true">{[...name][0]}</span>
}
export function Faces({ members, max = 4 }: { members: readonly RoomMember[]; max?: number }) {
  return <span className={css.faces} data-n={Math.min(max, members.length)} aria-hidden="true">{members.slice(0, max).map(member => <Face key={member.name} name={member.name} agent={member.agent} small />)}</span>
}

export interface Choice { id: string; label: string; hint?: string; face?: RoomMember; danger?: true }
/** 按钮和它弹出的清单。清单画在最外层，不会被哪一栏切掉，也不会伸出窗口。 */
export function Menu({ label, title, choices, value, onPick, className, disabled, children }: {
  label: string; title?: string; choices: readonly Choice[]; value?: string | undefined; onPick: (id: string) => void; className?: string | undefined; disabled?: boolean; children: ReactNode
}) {
  const button = useRef<HTMLButtonElement>(null), list = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false), [spot, setSpot] = useState<{ left: number; top: number }>()
  useLayoutEffect(() => {
    if (!open) { setSpot(undefined); return }
    const from = button.current!.getBoundingClientRect(), box = list.current!.getBoundingClientRect(), gap = 4, edge = 8
    const below = from.bottom + gap + box.height <= innerHeight - edge
    setSpot({ left: Math.max(edge, Math.min(from.left, innerWidth - box.width - edge)), top: Math.max(edge, below ? from.bottom + gap : from.top - gap - box.height) })
    list.current!.querySelector<HTMLElement>('[aria-checked="true"], button')?.focus({ preventScroll: true })
  }, [open])
  useEffect(() => {
    if (!open) return
    const away = (event: PointerEvent) => { if (!list.current?.contains(event.target as Node) && !button.current?.contains(event.target as Node)) setOpen(false) }
    const shut = () => setOpen(false)
    document.addEventListener('pointerdown', away, true); addEventListener('resize', shut); addEventListener('blur', shut)
    return () => { document.removeEventListener('pointerdown', away, true); removeEventListener('resize', shut); removeEventListener('blur', shut) }
  }, [open])
  const close = () => { setOpen(false); button.current?.focus({ preventScroll: true }) }
  const root = button.current?.closest<HTMLElement>('[data-rooms]')
  return <>
    <button ref={button} type="button" className={className} disabled={disabled} aria-haspopup="menu" aria-expanded={open} aria-label={label} title={title ?? label} onClick={() => setOpen(!open)}>{children}</button>
    {open && root && createPortal(<div ref={list} className={css.menu} role="menu" aria-label={label} style={spot ?? { visibility: 'hidden', left: 0, top: 0 }} onKeyDown={event => {
      const all = [...list.current!.querySelectorAll('button')], at = all.indexOf(document.activeElement as HTMLButtonElement)
      if (isEscape(event)) { event.preventDefault(); event.stopPropagation(); close() }
      else if (event.key === 'Tab') setOpen(false)
      else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); all[(at + (event.key === 'ArrowDown' ? 1 : -1) + all.length) % all.length]?.focus() }
    }}>
      {title && <p>{title}</p>}
      {choices.map(choice => <button key={choice.id} type="button" role={value === undefined ? 'menuitem' : 'menuitemradio'} aria-checked={value === undefined ? undefined : value === choice.id} data-danger={choice.danger ? '' : undefined}
        onClick={() => { close(); onPick(choice.id) }}>{choice.face && <Face name={choice.face.name} agent={choice.face.agent} small />}<span>{choice.label}</span>{choice.hint && <small>{choice.hint}</small>}</button>)}
    </div>, root)}
  </>
}
