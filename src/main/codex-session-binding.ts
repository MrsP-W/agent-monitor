import { createRequire } from 'node:module'
import { join } from 'node:path'

export interface CodexSessionBinding {
  lookup(root: number, subpath: string, list: true): Promise<string[]>
  lookup(root: number, subpath: string, list: false): Promise<number>
  volumeUuid(target: string | number, dev: bigint): Promise<string | undefined>
  volumeUuidSync(target: string | number, dev: bigint): string | undefined
}

let binding: CodexSessionBinding | undefined
export function codexSessionBinding(): CodexSessionBinding {
  // 源码测试读取本地构建，打包后的主进程读取同目录的原生模块。
  return binding ??= import.meta.url
    ? createRequire(import.meta.url)('../../build/codex-session-tree.node')
    : createRequire(join(__dirname, 'main.cjs'))('./codex-session-tree.node')
}
