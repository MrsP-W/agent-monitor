import { readFileSync } from 'node:fs'

const profile = JSON.parse(readFileSync(process.argv[2], 'utf8'))
const duration = (profile.endTime - profile.startTime) / 1000
const nodes = new Map(profile.nodes.map(node => [node.id, node.callFrame]))
const self = new Map()
let busy = 0
for (const [i, id] of profile.samples.entries()) {
  const frame = nodes.get(id)
  if (['(idle)', '(program)'].includes(frame.functionName)) continue
  const key = `${frame.functionName || '匿名函数'} ${frame.url.split('/').pop()}:${frame.lineNumber + 1}`
  const ms = profile.timeDeltas[i] / 1000
  self.set(key, (self.get(key) ?? 0) + ms)
  busy += ms
}
console.log(`时长 ${duration.toFixed(0)} 毫秒，脚本忙碌 ${busy.toFixed(0)} 毫秒（${(busy / duration * 100).toFixed(2)}%）`)
for (const [key, ms] of [...self].sort((a, b) => b[1] - a[1]).slice(0, Number(process.argv[3] ?? 25))) {
  console.log(ms.toFixed(1).padStart(8), '毫秒', key)
}
