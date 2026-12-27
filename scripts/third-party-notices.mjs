// 从发布入口读取实际参与构建的模块，以及生成离线模型目录所用的数据包。
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { build } from 'vite'
import { parse } from 'yaml'

const root = resolve(import.meta.dirname, '..')
const command = 'node scripts/third-party-notices.mjs'
const read = path => readFileSync(path, 'utf8')
const readJson = path => JSON.parse(read(path))
const packageDirs = new Set()

function addModule(id, direct) {
  if (id.startsWith('\0')) return
  const file = resolve(root, id)
  const marker = '/node_modules/'
  const index = file.lastIndexOf(marker)
  if (index < 0) return
  const name = file.slice(index + marker.length).match(/^(?:@[^/]+\/)?[^/?]+/)[0]
  const dir = file.slice(0, index + marker.length) + name
  if (!direct || direct.has(dir)) packageDirs.add(dir)
}

async function collect(stage) {
  execFileSync('bash', ['scripts/bundle-main.sh', stage, stage], { cwd: root, stdio: 'pipe' })
  for (const file of readdirSync(stage).filter(file => file.endsWith('.meta.json'))) {
    for (const output of Object.values(readJson(join(stage, file)).outputs)) {
      for (const [id, input] of Object.entries(output.inputs)) {
        if (input.bytesInOutput > 0) addModule(id)
      }
    }
  }
  addModule(fileURLToPath(import.meta.resolve('@earendil-works/pi-ai/providers/all')))
  const direct = new Set(Object.keys(readJson(join(root, 'package.json')).dependencies)
    .map(name => realpathSync(join(root, 'node_modules', name))))
  await build({
    root: join(root, 'src/renderer'), configFile: join(root, 'vite.config.mts'), configLoader: 'native',
    logLevel: 'silent', build: { write: false },
    plugins: [{
      name: '收集成品依赖',
      generateBundle(_, bundle) {
        for (const chunk of Object.values(bundle)) {
          if (chunk.type === 'chunk') chunk.moduleIds.forEach(id => addModule(id))
        }
        // 直接导入的纯转出入口（如 shiki/core）在优化后可能只剩其传递依赖。
        for (const id of this.getModuleIds()) addModule(id, direct)
      },
    }],
  })
}

const orca = `Orca

群聊后台改写了以下调度逻辑。

- src/main/rooms/store.ts 和 scheduler.ts 按话题保存岗位会话、登记送达和恢复排队，参考 bot-group-member-sessions.ts、bot-group-delivery.ts 和 bot-group-recovery.ts。
- src/main/rooms/content.ts 和 scheduler.ts 过滤代码与引用、按回答去重接力、停下后阻断接力，参考 bot-group-mentions.ts 和 bot-group-mention-handoffs.ts。
- src/main/rooms/scheduler.ts 记录插话承接关系，参考 bot-group-continued-turns.ts。

MIT License

Copyright (c) 2026 Lovecast Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`

async function main() {
  const check = process.argv[2] === '--check'
  if (process.argv.length !== (check ? 3 : 2)) throw new Error('用法：' + command + ' [--check]')
  const lock = parse(read(join(root, 'pnpm-lock.yaml')))
  const installed = join(root, 'node_modules/.pnpm/lock.yaml')
  if (!existsSync(installed) || !isDeepStrictEqual(lock, parse(read(installed))))
    throw new Error('已安装依赖与锁文件不符，请按锁文件同步依赖后运行 ' + command)
  const stage = mkdtempSync(join(tmpdir(), 'monitor-notices-'))
  try {
    await collect(stage)
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }

  const sections = new Map()
  const missing = []
  for (const dir of packageDirs) {
    const { name, version, license } = readJson(join(dir, 'package.json'))
    const key = name + '@' + version
    if (!Object.hasOwn(lock.packages, key)) throw new Error('构建使用了锁文件以外的包：' + key)
    if (sections.has(key)) continue
    const extra = join(root, 'licenses', key)
    const files = [dir, ...(existsSync(extra) ? [extra] : [])].flatMap(folder =>
      readdirSync(folder, { withFileTypes: true })
        .filter(entry => entry.isFile() && /^(?:licen[cs]e|copying|notice|ofl)(?:[.-].*)?$/i.test(entry.name))
        .map(entry => entry.name).sort().map(name => ({ name, text: read(join(folder, name)) })))
    if (name === 'katex' && !files.some(file => /^ofl(?:[.-]|$)/i.test(file.name))) {
      missing.push(key + '（缺少内联字体的 OFL 许可）')
      continue
    }
    const empty = files.filter(file => !file.text.trim()).map(file => file.name)
    if (!license || !files.some(file => !/^notice/i.test(file.name)) || empty.length) {
      missing.push(empty.length ? key + '（空文件：' + empty.join('、') + '）' : key)
      continue
    }
    sections.set(key, { name, version, text: '包名：' + name + '\n版本：' + version +
      '\n许可证：' + license + '\n\n' + files.map(file => file.text).join('\n') })
  }
  if (missing.length)
    throw new Error(`已核对 ${sections.size} 个包，以下包缺少许可证类型或完整原文：\n` + missing.sort().join('\n') +
      '\n请在 licenses/<包名>@<版本>/ 补齐上游许可原文后运行 ' + command)
  const sorted = [...sections.values()].sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : a.version.localeCompare(b.version, 'en'))
  const content = '第三方运行时依赖许可\n\n' + [...sorted.map(entry => entry.text), orca].join('\n\n') + '\n'
  const output = join(root, 'THIRD_PARTY_NOTICES')
  if (check) {
    if (!existsSync(output) || read(output) !== content)
      throw new Error('THIRD_PARTY_NOTICES 缺失或与锁定依赖的原文不符，请运行 ' + command + ' 重新生成。')
  } else {
    writeFileSync(output, content)
  }
  console.log(`THIRD_PARTY_NOTICES 已${check ? '核对' : '生成'}，共 ${sections.size} 个包。`)
}

main().catch(error => {
  console.error('第三方许可汇总失败：' + error.message)
  process.exitCode = 1
})
