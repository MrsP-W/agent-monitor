// 用 node --import tsx scripts/perf-probe/events.mjs 对照两版。
import assert from 'node:assert/strict'
import { createEventActivity, createEventList } from '../../src/renderer/workbench/monitor/event-view.ts'
import { execFileSync } from 'node:child_process'
import { build } from 'esbuild'

// 对照代码直接从原提交读，防止同时改到两边。
const original = execFileSync('git', ['show', '266c5b7b:src/renderer/workbench/monitor/events.ts'], { encoding: 'utf8' })
const bundle = await build({ stdin: { contents: original, loader: 'ts', resolveDir: 'src/renderer/workbench/monitor' },
  bundle: true, write: false, format: 'esm', platform: 'node' })
const events = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64'))

const order = ['codex', 'antigravity', 'claude']
const now = 1_800_000_000_000
const sessions = Array.from({ length: 1301 }, (_, i) => ({
  id: String(i), agent: order[i % 3], cwd: '/demo/' + (i % 100),
  steps: Array.from({ length: 80 }, (_, j) => ({
    id: String(j), label: 'file' + (j % 20), action: j % 3 ? 'edit' : 'read',
    at: now - ((80 - j) * 21111 + i % 8), status: j % 23 ? 'done' : 'error',
  })),
}))
function reference(catalog, at) {
  const expand = () => catalog.flatMap(session => session.steps.map(step => ({ session, step })))
    .filter(({ step }) => Number.isFinite(step.at) && step.at > 0)
  const all = expand().filter(({ step }) => step.atRecorded !== false).sort((a, b) => b.step.at - a.step.at)
  const chart = all.filter(({ step }) => step.at <= at && at - step.at < events.RECENT_MS)
  const recorded = expand().filter(({ step }) => step.at <= at)
  return { groups: events.groupRecentEvents(recorded, 40), totals: events.recentTotals(recorded, at),
    activity: events.recentActivity(chart, order, at), count: chart.length, recent: chart.slice(0, 30),
    fresh: chart.filter(({ step }) => at - step.at < 60_000) }
}
function run(name, measure) {
  const catalog = [...sessions], times = []
  for (let i = 0; i <= 11; i++) {
    const session = catalog.pop()
    catalog.unshift({ ...session, steps: [...session.steps.slice(1), { ...session.steps[0], id: '增量', at: now }] })
    const start = performance.now()
    const result = measure(catalog, now + i)
    const ms = performance.now() - start
    if (i) times.push(ms)
    if (i === 11) assert.deepEqual(result, reference(catalog, now + i))
  }
  console.log(name, '104080 步，单文件更新耗时（毫秒），中位数', times.sort((a, b) => a - b)[5].toFixed(3), '最大值', times.at(-1).toFixed(3))
}
run('改前', reference)
const list = createEventList(), eventActivity = createEventActivity()
run('改后', (catalog, at) => {
  const { activity, count, recent, fresh } = eventActivity(catalog, new Set(catalog.map(s => s.id)), 'all', order, at)
  const { groups, totals } = list(catalog, at)
  return { groups, totals, activity, count, recent, fresh }
})
