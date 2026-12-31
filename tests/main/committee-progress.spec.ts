import { execFileSync } from 'node:child_process'
import { link, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { codexSessionBinding } from '../../src/main/codex-session-binding.ts'
import { parseProgress, readProgress } from '../../src/main/committee-progress.ts'
import { currentStage, daysSince, formatText, projectWait, underway } from '../../src/shared/committee.ts'

const doc = (waits = '无', left = '无', second = '等验收') => `# 项目进度

说明一句。

## 在等用户

${waits}

## 还没了结

${left}

## 第 1 阶段：能搜到

- 状态：已验收
- 开始：2026-01-01
- 做完：2026-01-03
- 成果：搜索页
- 检查结果：
  - 已验证：搜名字能搜到。跑过 20 条。
  - 已验证：没有结果时有提示

## 第 2 阶段：能下单

- 状态：${second}
- 开始：2026-01-04
- 做完：${second === '等验收' ? '2026-01-06' : ''}
- 成果：
- 检查结果：
  - 已验证：能付钱
  - 没验证：手机上能付钱，等真机
  - 不做了：积分抵扣，用户说不要

## 第 3 阶段：能发货

- 状态：未开始
- 开始：
- 做完：
- 成果：
- 检查结果：
  - 没验证：能打印面单
`

it('按格式写的进度，阶段、验收标准、两栏都读得出来', () => {
  const progress = parseProgress(doc('- 2026-01-05 起：重新登录后台\n- 选一个收款方式', '- 第 1 阶段：手机上没试过。打算：第 2 阶段一起试\n- 第二阶段：等供应商回信'))
  expect(progress).toEqual({
    stages: [
      { n: 1, title: '能搜到', state: '已验收', done: '2026-01-03', checks: { passed: 2, open: 0, dropped: 0 } },
      { n: 2, title: '能下单', state: '等验收', done: '2026-01-06', checks: { passed: 1, open: 1, dropped: 1 } },
      { n: 3, title: '能发货', state: '未开始', checks: { passed: 0, open: 1, dropped: 0 } },
    ],
    waits: [{ text: '重新登录后台', since: '2026-01-05' }, { text: '选一个收款方式' }],
    left: [{ text: '手机上没试过', from: 1, plan: '第 2 阶段一起试' }, { text: '等供应商回信', from: 2 }],
  })
  expect(currentStage(progress)?.n).toBe(2)
})

it.each(['无', '- 无', '暂无。', '没有', '', '目前没有。', '（无）', '无（后台已于 2026-01-06 登录好）', '无\n\n---', '无\n\n* * *', '> 要用户动手才能接着做的\n\n无', '- [x] 登录好了', '- ✅ 登录好了', '- ~~登录好了~~', '- ~~2026-01-05 起：登录~~（2026-01-06 已登录）', '- [x] 登录好了\n  后来又确认过', '<!-- - 登录 -->', '```\n- 登录\n```'])('两栏里没有要办的事：%j', body => {
  expect(parseProgress(doc(body, body))).toMatchObject({ waits: [], left: [] })
})

it('换行、加粗、链接、日期的不同写法都认，一件事写成几行也只算一件', () => {
  const waits = '* **2026-1-5** 起，看[样子](https://a.example/b)\n  选一版就行\n1. [ ] 2026-02-31 起：交材料\n直接写的一句'
  expect(parseProgress('\uFEFF' + doc(waits, '无', '进行中（等用户登录）').replace(/^## 第 1 阶段：/mu, '### 第一阶段 ').replaceAll('- 状态：', '* **状态**: ').replaceAll('\n', '\r\n'))).toMatchObject({
    stages: [{ n: 1, title: '能搜到', state: '已验收' }, { n: 2, state: '进行中' }, { n: 3 }],
    waits: [{ text: '看样子 选一版就行', since: '2026-01-05' }, { text: '2026-02-31 起：交材料' }, { text: '直接写的一句' }],
  })
  const twelve = Array.from({ length: 12 }, (_, i) => `## 第${['一', '二', '三', '四', '五', '六', '七', '八', '九', '十', '十一', '十二'][i]}阶段 事${i + 1}\n\n- 状态：未开始\n`)
  // 新的写在最上面也行，按编号排好。
  expect(parseProgress(twelve.reverse().join('\n')).stages.map(({ n }) => n)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])
})

it('分小标题、按阶段分组写的，每件各算一件，不丢也不并', () => {
  const left = '### 没测的\n\n- 手机上没试过\n\n### 第 1 阶段留下的\n\n- 等回信。打算：收到当天改\n- 第 2 阶段：说明没写'
  expect(parseProgress(doc('#### 要登录的\n- 登录后台\n- 登录商店', left))).toMatchObject({ stages: [{}, {}, {}], waits: [{ text: '登录后台' }, { text: '登录商店' }],
    left: [{ text: '手机上没试过' }, { text: '等回信', from: 1, plan: '收到当天改' }, { text: '说明没写', from: 2 }] })
  const nested = '- 第 1 阶段：\n  - 手机上没测。打算：第 2 阶段测\n  - 退款没核实。打算：下周问\n- 备份没演练\n下面是等别人的：\n- 等报价\n- 没有收到回执'
  expect(parseProgress(doc('下面两件要你来：\n\n- 登录\n- 选颜色', nested))).toMatchObject({ waits: [{ text: '登录' }, { text: '选颜色' }],
    left: [{ text: '手机上没测', from: 1, plan: '第 2 阶段测' }, { text: '退款没核实', from: 1, plan: '下周问' }, { text: '备份没演练' }, { text: '等报价' }, { text: '没有收到回执' }] })
})

it('日期后面写了「起」或冒号的才是从哪天等起，期限原句留着', () => {
  const waits = ['2026-01-20 前续费域名', '2026-01-31 到期的证书要续', '2026-01-05：选颜色', '从 2026-01-06 起，等签字']
  expect(parseProgress(doc(waits.map(text => '- ' + text).join('\n'))).waits).toEqual([{ text: waits[0] }, { text: waits[1] }, { text: '选颜色', since: '2026-01-05' }, { text: '等签字', since: '2026-01-06' }])
})

it('检查结果只数第一层；有一条开头认不出来就不给条数，免得总数对不上', () => {
  const checks = (lines: string) => parseProgress(doc().replace(/ {2}- 已验证：能付钱[\s\S]*?用户说不要/u, lines)).stages[1]!.checks
  expect(checks('  - 已验证：甲\n    - 没验证手机端，等真机\n  - ✅ 已验证：乙\n  - [ ] 未验证，丙')).toEqual({ passed: 2, open: 1, dropped: 0 })
  for (const odd of ['没通过：手机上付不了款', '部分验证：退款只试了一笔', '✅ 甲', '没做完的：乙', '已验证一半：丙']) expect(checks(`  - 已验证：甲\n  - ${odd}`)).toBeUndefined()
  // 有的行漏了前面的符号，或者没往里缩。
  for (const loose of ['  没验证：乙', '- 没验证：乙', '没验证：乙']) expect(checks(`  - 已验证：甲\n${loose}`)).toBeUndefined()
})

it('前面有阶段还开着，后面先做完的也算在等他验收', () => {
  const progress = parseProgress(doc().replace('状态：已验收', '状态：进行中'))
  expect([currentStage(progress)?.n, projectWait(progress)]).toMatchObject([2, { stage: { n: 2 }, since: '2026-01-06' }])
  expect(currentStage(parseProgress(doc('无', '无', '进行中').replace('状态：已验收', '状态：未开始')))?.n).toBe(2)
})

it('「在等用户」里的话开头像阶段里的字段，也照样算一件；写成表格的那一栏不拿来报数，另一栏照给', () => {
  expect(parseProgress(doc('- 开始：定一个上线日期\n- 成果：看一眼首页')).waits).toEqual([{ text: '开始：定一个上线日期' }, { text: '成果：看一眼首页' }])
  const table = parseProgress(doc('### 先办的\n\n- 交材料\n\n### 其他\n\n从哪天 | 要做什么\n--- | ---\n2026-01-05 | 登录', '- 手机上没试过'))
  expect([table.waits, table.left, table.stages, table.raw !== undefined]).toEqual([undefined, [{ text: '手机上没试过' }], [], true])
})

it('照发给老项目的那段话写，读得出来；没动过的不算开工', () => {
  const sample = formatText.match(/- 2026-01-31 起：[^。]+/u)![0], left = formatText.match(/- 第 1 阶段：手机[^。]+。打算：[^。]+/u)![0]
  expect(parseProgress(doc(sample, left))).toMatchObject({ waits: [{ text: '重新登录后台', since: '2026-01-31' }], left: [{ text: '手机上没试过', from: 1, plan: '第 2 阶段一起试' }] })
  const fresh = parseProgress(doc('无', '无', '未开始').replace('状态：已验收', '状态：未开始'))
  expect([underway(fresh), underway({ stages: [] }), underway(parseProgress(doc())), underway({ ...fresh, waits: [{ text: '登录' }] }), underway(parseProgress('自己写的'))]).toEqual([false, false, true, true, true])
})

it('没有那两栏的旧格式，阶段照样认，不当成没有事', () => {
  const old = '# 项目进度\n\n## 第 1 阶段：打通\n\n- 状态：进行中\n- 开始：2026-01-01\n- 做完：\n- 成果：\n- 检查结果：写了一大段，卡在登录过期。\n'
  const progress = parseProgress(old)
  expect(progress).toEqual({ stages: [{ n: 1, title: '打通', state: '进行中' }] })
  expect(projectWait(progress)).toBeUndefined()
})

it.each([['改了标题', doc().replaceAll('阶段：', '步：')], ['状态写了别的', doc('无', '无', '快好了')], ['状态空着', doc('无', '无', '')], ['少了状态那行', doc().replace('- 状态：等验收\n', '')], ['代码框没收尾', doc().replace('- 成果：搜索页', '```\n- 成果：搜索页')], ['空的', ''], ['拆成 2a', doc().replace('第 2 阶段', '第 2a 阶段')], ['插了 1.5', doc().replace('第 2 阶段', '第 1.5 阶段')], ['换了说法', doc().replace('第 2 阶段', '阶段二')],
  ['里面又分了一段', doc().replace('## 第 3 阶段', '#### 第 2a 阶段：付款\n\n- 状态：等验收\n\n## 第 3 阶段')], ['写了两次状态', doc().replace('- 成果：搜索页', '- 状态：等验收')], ['编号跳了', doc().replace('第 3 阶段', '第 4 阶段')], ['编号重了', doc().replace('第 3 阶段', '第 2 阶段')], ['只验收了一部分', doc().replace('状态：已验收', '状态：已验收一部分，剩下的等用户确认')], ['两栏写成表格', doc('| 从哪天 | 要做什么 |\n| --- | --- |\n| 2026-01-05 | 登录 |')]])('%s，认不出来时不猜，给原文', (_, text) => {
  const progress = parseProgress(text)
  expect(progress.stages).toEqual([])
  expect(progress.raw).toBe(text.trim())
  expect(currentStage(progress)).toBeUndefined()
})

it('原文和条目里的密码、密钥都遮住，整块私钥一行不留；再长也不悄悄截掉', () => {
  const secret = 'sk-' + 'a1B2'.repeat(10), text = `- 用密码：Abc12345678 登录\n- 换掉 ${secret}`
  for (const source of [doc(text, text), `没按格式写\n${text}`]) expect(JSON.stringify(parseProgress(source))).not.toMatch(/Abc12345678|a1B2a1B2/u)
  const long = parseProgress(doc(`- ${'长'.repeat(1000)}`, Array.from({ length: 80 }, (_, i) => `- 第 ${i} 件`).join('\n')))
  expect([long.waits![0]!.text.length, long.left!.length]).toEqual([1000, 80])
  expect(parseProgress('字'.repeat(9000)).raw).toHaveLength(9000)
  const body = Array.from({ length: 12 }, (_, i) => String.fromCharCode(65 + i).repeat(4) + 'q9Zx'.repeat(15)), end = '-----END RSA PRIVATE KEY-----'
  for (const lines of [[...body, end], body, body.map(line => '  ' + line)]) for (const wrap of [(key: string) => `没按格式写\n${key}\n\n后面的话还在`, (key: string) => doc(`- 换掉这把：\n${key}`)]) {
    const shown = JSON.stringify(parseProgress(wrap(['-----BEGIN RSA PRIVATE KEY-----', ...lines].join('\n'))))
    expect(shown).not.toContain('q9Zx')
    if (wrap('').startsWith('没')) expect(shown).toContain('后面的话还在')
  }
})

it('等验收排在最前，要他动手的按最早那天算', () => {
  const now = new Date(2026, 0, 10, 9).getTime()
  expect(projectWait(parseProgress(doc('- 登录')))).toMatchObject({ stage: { n: 2 }, since: '2026-01-06' })
  expect(projectWait(parseProgress(doc('- 2026-01-08 起：甲\n- 2026-01-07 起：乙\n- 丙', '无', '进行中')))).toMatchObject({ items: [{ text: '甲' }, { text: '乙' }, { text: '丙' }], since: '2026-01-07' })
  expect([daysSince('2026-01-07', now), daysSince('2026-01-10', now), daysSince('2026-02-01', now), daysSince(undefined, now)]).toEqual([3, 0, 0, 0])
})

it('只读这个项目自己文件夹里的那份，快捷方式、和别处共用内容的、太大的、不是文件的都不读', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'progress-')))
  onTestFinished(() => rm(home, { recursive: true, force: true }))
  const dir = join(home, '网店'), file = join(dir, '项目进度.md')
  await mkdir(dir)
  await writeFile(file, doc())
  expect(await readProgress(dir, '编号')).toBeUndefined()
  execFileSync('git', ['init', '-q', dir])
  await writeFile(join(dir, '.git', 'monitor-case'), '编号')
  expect(await readProgress(dir, '编号')).toMatchObject({ at: expect.any(Number), progress: { stages: [{}, {}, {}] } })
  expect(await readProgress(dir, '别的')).toBeUndefined()
  // 核对过归属以后整个文件夹被换掉，读到的仍是原来那个里面的。
  const binding = codexSessionBinding(), lookup = binding.lookup
  await mkdir(join(home, '换上来的'))
  await writeFile(join(home, '换上来的', '项目进度.md'), '别处的内容')
  binding.lookup = (async (root: number, name: string, list: false) => {
    const fd = await lookup(root, name, list)
    if (name.endsWith('monitor-case')) { await rename(dir, join(home, '原来的')); await rename(join(home, '换上来的'), dir) }
    return fd
  }) as typeof lookup
  try { expect(await readProgress(dir, '编号')).toMatchObject({ progress: { stages: [{}, {}, {}] } }) } finally { binding.lookup = lookup }
  expect(await readProgress(dir, '编号')).toBeUndefined()
  await rename(dir, join(home, '换下去的'))
  await rename(join(home, '原来的'), dir)
  await rename(file, join(home, '别处.md'))
  expect(await readProgress(dir, '编号')).toEqual({ progress: { stages: [] } })
  for (const make of [symlink, link]) {
    await make(join(home, '别处.md'), file)
    expect(await readProgress(dir, '编号')).toEqual({ progress: { stages: [] } })
    await rm(file)
  }
  await writeFile(file, 'x'.repeat(256 * 1024 + 1))
  expect(await readProgress(dir, '编号')).toEqual({ progress: { stages: [] } })
  await rm(file)
  await mkdir(file)
  expect(await readProgress(dir, '编号')).toEqual({ progress: { stages: [] } })
  await rm(file, { recursive: true })
  execFileSync('mkfifo', [file])
  expect(await readProgress(dir, '编号')).toEqual({ progress: { stages: [] } })
})
