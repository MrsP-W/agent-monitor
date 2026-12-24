/** 设置里开着哪几家助手。按它算出来的数、列出来的清单都连着它一起记：开关变了，之前的就不再拿出来显示。 */
let enabled = ''
const views = new Set<() => void>()
export const sourcesNow = () => enabled
export const watchSources = (view: () => void) => { views.add(view); return () => { views.delete(view) } }
export function setSources(agents: readonly string[]) {
  const next = agents.join()
  if (next === enabled) return
  enabled = next
  for (const view of views) view()
}
