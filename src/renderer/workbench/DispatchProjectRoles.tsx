import { useEffect, useMemo, useRef } from 'react'
import type { Bot, BotChoice, BotKind, CommitteeAgent, CommitteeSnapshot } from '../../shared/committee.ts'
import { IconChevronLeftOutlineMedium } from '../primitives/icons/index.tsx'
import { Bots, type ChangeBot } from './DispatchCommittee.tsx'
import type { WorkbenchText } from './WorkbenchShell.tsx'
import css from './DispatchPage.module.css'

/**
 * 一个项目自己的岗位分工：每个岗位负责什么、由哪家助手、用哪个模型，可以换助手和模型，总负责还能改本项目的上限。存没存上写在刚改的那一行。
 * 只吃数据和回调，不知道群和聊天；岗位那几行和立项书里的是同一个部件。
 */
export function DispatchProjectRoles({ name, bots, models, off, t, onChange, onBack }: {
  /** 项目名。 */
  name: string
  bots: readonly Bot[]
  models: CommitteeSnapshot['models']
  /** 设置里关掉的几家，不能选。 */
  off: readonly CommitteeAgent[]
  t: WorkbenchText
  /** 换一个岗位的助手、模型、深度或上限；返回有没有存上。 */
  onChange: (kind: BotKind, choice: BotChoice) => Promise<boolean>
  onBack: () => void
}) {
  const back = useRef<HTMLButtonElement>(null)
  useEffect(() => { back.current?.focus({ preventScroll: true }) }, [])
  // 岗位那几行按这份东西有没有换来判断「存好的读回来了」，所以分工没变时不能换新的。
  const sheet = useMemo(() => ({ bots: [...bots], spares: [], version: 0 }), [bots])
  const change: ChangeBot = (kind, choice) => typeof choice === 'string' ? Promise.resolve(false) : onChange(kind, choice).catch(() => false)
  return <section className={css.chat} data-project-roles="" aria-label={t('dispatch.projectRoles.label', { name })}>
    <header className={css.cHead}>
      <button ref={back} type="button" className={css.back} data-always="" aria-label={t('dispatch.projectRoles.back')} onClick={onBack}><IconChevronLeftOutlineMedium size={14} /></button>
      <h2>{t('dispatch.committee.bots')}</h2><span className={css.cDir}>{name}</span>
    </header>
    <div className={css.roles}>
      <p className={css.rIntro}>{t('dispatch.projectRoles.intro')}</p>
      <Bots proposal={sheet} models={models} off={off} t={t} readOnly={false} locked={false} fixed onBot={change} />
    </div>
  </section>
}
