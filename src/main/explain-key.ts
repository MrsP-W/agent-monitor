import { lstatSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { writeFileAtomic } from '../shared/atomic-write/index.ts'
import { normalizeApiKey } from '../shared/credentials/api-key.ts'
import type { ExplainKeyResult, ExplainKeySource } from './ipc.ts'
import { localFile, readCredentialRef } from './model-settings.ts'

const maxKeyLength = 4096

type Selection = { readonly keySource: ExplainKeySource | undefined; setKeySource(source: ExplainKeySource): void }

export function createExplainKeys(userData: string, installed: () => Promise<boolean>, selection: Selection) {
  const path = join(userData, 'openai-key')
  let revision = 0

  const hasOwnFile = () => lstatSync(path, { throwIfNoEntry: false }) !== undefined
  function source(harnessInstalled: boolean) {
    return selection.keySource ?? (harnessInstalled && !hasOwnFile() ? 'harness' : 'own')
  }

  async function read(selected: ExplainKeySource) {
    // 只打开所选来源。自己的密钥只接受当前账户所有、权限不宽于 0600 的普通文件。
    const raw = await (selected === 'own' ? localFile(path, 0o7177, maxKeyLength) : readCredentialRef('OPENAI_API_KEY')).catch(() => undefined)
    if (!raw || raw.length > maxKeyLength) return undefined
    const key = normalizeApiKey(raw)
    return key.ok ? key.value : undefined
  }

  async function readSelected() {
    const before = revision
    const selected = selection.keySource ?? source(await installed())
    // 首次解读就记住所选来源，即使这次没有读到密钥，重启后也不会改用另一份。
    if (selection.keySource === undefined) selection.setKeySource(selected)
    const value = await read(selected)
    return { source: selected, value, current: () => before === revision && selected === selection.keySource }
  }

  async function manage(args: unknown[]): Promise<ExplainKeyResult> {
    const [action, value] = args
    const failed = { ok: false, reason: 'keySettings' } as const
    try {
      const harnessInstalled = await installed()
      if (action === 'select' && args.length === 2 && (value === 'own' || (value === 'harness' && harnessInstalled))) {
        selection.setKeySource(value)
        revision++
      } else if (action === 'save' && args.length === 2 && typeof value === 'string' && source(harnessInstalled) === 'own') {
        if (value.length > maxKeyLength) return { ok: false, reason: 'invalidKey' }
        const key = normalizeApiKey(value)
        if (!key.ok) return { ok: false, reason: 'invalidKey' }
        if (selection.keySource !== 'own') selection.setKeySource('own')
        await writeFileAtomic(path, key.value, { mode: 0o600, dirMode: 0o700 })
        revision++
      } else if (action === 'delete' && args.length === 1 && source(harnessInstalled) === 'own') {
        // 删除默认选中的自填文件后，仍须保留自己的来源。
        if (selection.keySource === undefined) selection.setKeySource('own')
        await rm(path, { force: true })
        revision++
      } else if (args.length) return failed

      const selected = source(harnessInstalled)
      const readable = (await read(selected)) !== undefined
      const ownSaved = selected === 'own' && (readable || hasOwnFile())
      return { ok: true, status: { source: selected, readable, ownSaved, harnessInstalled } }
    } catch { return failed }
  }
  return { readSelected, manage }
}
