// 在工作树内运行 node --import tsx scripts/perf-probe/project-history.mjs
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes, createHash } from 'node:crypto'
import { closeSync, mkdirSync, mkdtempSync, openSync, readSync, realpathSync, rmSync, symlinkSync, writeFileSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { ProjectHistory } from '../../src/main/rooms/project-history.ts'

const unit = 1024 * 1024
const root = realpathSync(mkdtempSync(join(import.meta.dirname, '.临时项目-')))
const usage = path => (Number(execFileSync('/usr/bin/du', ['-sk', path], { encoding: 'utf8' }).split(/\s/)[0]) / 1024).toFixed(2)
const git = path => execFileSync('/usr/bin/git', ['init', '--template=', '-q', path], {
  env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
})
function digest(file) {
  const descriptor = openSync(file, 'r'), block = Buffer.alloc(unit), hash = createHash('sha256')
  let n
  while ((n = readSync(descriptor, block))) hash.update(block.subarray(0, n))
  closeSync(descriptor)
  return hash.digest('hex')
}
async function measure(label, count, total, large, size, nested) {
  const dir = join(root, label), storage = join(root, label + '备份')
  git(dir)
  for (let i = 0; i < nested; i++) git(join(dir, '独立' + i))
  // 分目录生成不可压缩、内容各异的文件，不使用稀疏文件。
  const files = []
  for (const [number, bytes] of [[large, size * unit], [count - large, (total - size) * unit]]) {
    let left = bytes
    for (let i = 0; i < number; i++) {
      const folder = join(dir, '目录' + Math.floor(files.length / 80))
      if (files.length % 80 === 0) mkdirSync(folder)
      const path = join(folder, '文件' + files.length)
      files.push(path)
      const fd = openSync(path, 'w')
      let length = Math.floor(left / (number - i))
      left -= length
      while (length) length -= writeSync(fd, randomBytes(Math.min(unit, length)))
      closeSync(fd)
    }
  }
  const alias = dir + '快捷路径'
  symlinkSync(dir, alias)
  const history = new ProjectHistory(storage, Date.now)
  const before = files.slice(0, 2).map(digest)
  const start = performance.now()
  const work = await history.begin(alias)
  const elapsed = Math.round(performance.now() - start)
  assert.equal(work.before?.files.length, count, work.reason)
  const repo = join(storage, work.id)
  const first = usage(repo)
  writeFileSync(files[0], '替换')
  rmSync(files[1])
  const summary = await history.finish(work)
  assert.equal(summary?.count, 2, summary?.reason)
  assert.equal(summary.nested ?? 0, nested)
  const both = usage(repo)
  const plan = await history.preview(dir, summary)
  assert.equal(plan.files.length, 2, plan.reason)
  const result = await history.undo(dir, summary.id, plan.token)
  assert.equal(result.count, 2, result.reason)
  assert.deepEqual(files.slice(0, 2).map(digest), before)
  console.log(label, count, '个文件', total, 'MiB，开工', elapsed, '毫秒，首份', first, 'MiB，前后两份', both, 'MiB，退回核对通过')
}
try {
  await measure('双子项目', 931, 228, 2, 30, 2)
  await measure('作品集', 245, 546, 16, 443, 0)
  await measure('笔记库', 10410, 68, 0, 0, 0)
} finally { rmSync(root, { recursive: true }) }
