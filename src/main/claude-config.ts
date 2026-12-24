import { createHash } from 'node:crypto'
import { readdir, readFile, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'

const inFolder = ['CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', '.mcp.json']
const inClaude = ['CLAUDE.md', 'settings.json', 'settings.local.json']

const record = (value: unknown): Record<string, unknown> => value && typeof value === 'object' ? value as Record<string, unknown> : {}

/** 链接按它指向的文件算。没有这个文件也算一种状态，新建和删掉都看得出来。 */
async function mark(path: string) {
  const info = await stat(path).catch(() => undefined)
  return info && [path, info.ino, info.size, info.mtimeMs]
}

/** 个人的连接器写在 .claude.json 里，Claude 每次运行都会改这个文件的别的内容，所以只取连接器那几项。第一次在某个文件夹里运行会补一份空的登记，空的和没有算一样。 */
async function connectors(home: string, dir: string) {
  const raw = await readFile(join(home, '.claude.json'), 'utf8').catch(() => '{}')
  let config: Record<string, unknown> = {}
  try { config = record(JSON.parse(raw)) } catch { /* 写坏了的当成没有。 */ }
  const project = record(record(config.projects)[dir])
  return [config.mcpServers ?? {}, project.mcpServers ?? {}, ...['disabledMcpServers', 'enabledMcpjsonServers', 'disabledMcpjsonServers'].map(name => project[name] ?? [])]
}

/** Claude 只在启动时读规则、设置和连接器。这里算出它们现在的样子，和启动时不同就要重开。返回的是摘要，不含内容。 */
export async function configMark(home: string, root: string, dir: string): Promise<string> {
  const folders = [dir]
  while (dirname(folders.at(-1)!) !== folders.at(-1)) folders.push(dirname(folders.at(-1)!))
  const claude = new Set([root, ...folders.map(folder => join(folder, '.claude'))])
  const rules = await Promise.all([...claude].map(async folder => {
    const names = await readdir(join(folder, 'rules'), { recursive: true }).catch(() => [])
    return names.filter(name => name.endsWith('.md')).sort().map(name => join(folder, 'rules', name))
  }))
  const files = [...folders.flatMap(folder => inFolder.map(name => join(folder, name))), ...[...claude].flatMap(folder => inClaude.map(name => join(folder, name))), ...rules.flat()]
  return createHash('sha256').update(JSON.stringify([dir, await Promise.all(files.map(mark)), await connectors(home, dir)])).digest('hex')
}
