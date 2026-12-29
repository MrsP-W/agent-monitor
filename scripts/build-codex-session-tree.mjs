import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

function build(output = resolve(import.meta.dirname, '../build/codex-session-tree.node'), source = 'codex-session-tree.cc') {
  const include = [resolve(dirname(process.execPath), '../include/node'), '/usr/include/node'].find(
    dir => existsSync(join(dir, 'node_api.h')))
  if (!include) throw new Error('编译 Codex 日志读取模块需要本机 Node.js 的 Node-API 头文件')
  mkdirSync(dirname(output), { recursive: true })
  // 和 Electron 的最低系统版本一致（成品检查会核对），否则默认跟随编译机的系统。
  const objc = source.endsWith('.mm') ? ['-fobjc-arc', '-framework', 'AppKit'] : []
  const linkage = process.platform === 'darwin' ? ['-bundle', '-undefined', 'dynamic_lookup', '-mmacosx-version-min=13.0'] : ['-shared']
  const stage = mkdtempSync(join(dirname(output), '.codex-tree-'))
  const temporary = join(stage, basename(output))
  try {
    execFileSync('c++', ['-std=c++17', '-O2', '-fPIC', ...linkage, ...objc, '-I', include,
      resolve(import.meta.dirname, '../src/main/native', source), '-o', temporary], { stdio: 'inherit' })
    renameSync(temporary, output)
  } finally { rmSync(stage, { recursive: true, force: true }) }
}

// Vitest builds the same addon once before starting its workers.
export function setup() { build() }
if (process.argv[1] === fileURLToPath(import.meta.url)) build(...process.argv.slice(2))
