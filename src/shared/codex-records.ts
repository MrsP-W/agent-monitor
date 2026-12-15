/** Host and renderer identify Codex logs by their listed CODEX_HOME/sessions path. */
export function codexSessionHome(id: string): string | undefined {
  if (!id.startsWith('codex:')) return
  const boundary = id.lastIndexOf('/sessions/')
  return boundary >= 6 ? id.slice(6, boundary) : undefined
}

export function revokedCodexSession(id: string, homes: readonly string[]): boolean {
  const home = codexSessionHome(id)
  return home !== undefined && homes.includes(home)
}
