import { useMarkdownDelegate } from '../primitives/markdown/MarkdownDelegate.tsx'
import css from './WorkbenchShell.module.css'

export function InstallLink({ href, children }: { href: string; children: string }) {
  const { openExternalLink } = useMarkdownDelegate()
  return <a className={css.installLink} href={href} onClick={event => {
    event.preventDefault()
    openExternalLink?.(href)
  }}>{children}</a>
}
