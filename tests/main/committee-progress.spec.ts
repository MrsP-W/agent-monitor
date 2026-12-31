import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { parseProgress, readProgress } from '../../src/main/committee-progress.ts'
import { currentStage, daysSince, projectWait } from '../../src/shared/committee.ts'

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

it.each(['无', '- 无', '暂无。', '没有', '', '- [x] 登录好了', '- ~~登录好了~~', '- [x] 登录好了\n  后来又确认过', '<!-- - 登录 -->', '```\n- 登录\n```'])('两栏里没有要办的事：%j', body => {
  expect(parseProgress(doc(body, body))).toMatchObject({ waits: [], left: [] })
})

it('换行、加粗、链接、日期的不同写法都认，一件事写成几行也只算一件', () => {
  const waits = '* **2026-1-5** 起，看[样子](https://a.example/b)\n  选一版就行\n1. [ ] 2026-02-31 起：交材料\n直接写的一句'
  expect(parseProgress('\uFEFF' + doc(waits, '无', '进行中（等用户登录）').replace(/^## 第 1 阶段：/mu, '### 第一阶段 ').replaceAll('- 状态：', '* **状态**: ').replaceAll('\n', '\r\n'))).toMatchObject({
    stages: [{ n: 1, title: '能搜到', state: '已验收' }, { n: 2, state: '进行中' }, { n: 3 }],
    waits: [{ text: '看样子 选一版就行', since: '2026-01-05' }, { text: '2026-02-31 起：交材料' }, { text: '直接写的一句' }],
  })
  expect(parseProgress(doc().replace('第 2 阶段', '第十二阶段')).stages.map(({ n }) => n)).toEqual([1, 12, 3])
})

it('没有那两栏的旧格式，阶段照样认，不当成没有事', () => {
  const old = '# 项目进度\n\n## 第 1 阶段：打通\n\n- 状态：进行中\n- 开始：2026-01-01\n- 做完：\n- 成果：\n- 检查结果：写了一大段，卡在登录过期。\n'
  const progress = parseProgress(old)
  expect(progress).toEqual({ stages: [{ n: 1, title: '打通', state: '进行中' }] })
  expect(projectWait(progress)).toBeUndefined()
})

it.each([['改了标题', doc().replaceAll('阶段：', '步：')], ['状态写了别的', doc('无', '无', '快好了')], ['状态空着', doc('无', '无', '')], ['少了状态那行', doc().replace('- 状态：等验收\n', '')], ['代码框没收尾', doc().replace('- 成果：搜索页', '```\n- 成果：搜索页')], ['空的', '']])('%s，认不出来时不猜，给原文', (_, text) => {
  const progress = parseProgress(text)
  expect(progress.stages).toEqual([])
  expect(progress.raw).toBe(text.trim())
  expect(currentStage(progress)).toBeUndefined()
})

it('原文和条目里的密码、密钥都遮住，太长的截断', () => {
  const secret = 'sk-' + 'a1B2'.repeat(10), text = `- 用密码：Abc12345678 登录\n- 换掉 ${secret}`
  for (const source of [doc(text, text), `没按格式写\n${text}`]) expect(JSON.stringify(parseProgress(source))).not.toMatch(/Abc12345678|a1B2a1B2/u)
  const long = parseProgress(doc(`- ${'长'.repeat(1000)}`, Array.from({ length: 80 }, (_, i) => `- 第 ${i} 件`).join('\n')))
  expect([long.waits![0]!.text.length, long.left!.length]).toEqual([300, 50])
  expect(parseProgress('字'.repeat(9000)).raw).toHaveLength(4000)
})

it('等验收排在最前，要他动手的按最早那天算', () => {
  const now = new Date(2026, 0, 10, 9).getTime()
  expect(projectWait(parseProgress(doc('- 登录')))).toMatchObject({ stage: { n: 2 }, since: '2026-01-06' })
  expect(projectWait(parseProgress(doc('- 2026-01-08 起：甲\n- 2026-01-07 起：乙\n- 丙', '无', '进行中')))).toMatchObject({ items: [{ text: '甲' }, { text: '乙' }, { text: '丙' }], since: '2026-01-07' })
  expect([daysSince('2026-01-07', now), daysSince('2026-01-10', now), daysSince('2026-02-01', now), daysSince(undefined, now)]).toEqual([3, 0, 0, 0])
})

it('只读这个项目自己文件夹里的那份，快捷方式、太大的、不是文件的都不读', async () => {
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
  await rename(file, join(home, '别处.md'))
  expect(await readProgress(dir, '编号')).toBeUndefined()
  await symlink(join(home, '别处.md'), file)
  expect(await readProgress(dir, '编号')).toBeUndefined()
  await rm(file)
  await writeFile(file, 'x'.repeat(256 * 1024 + 1))
  expect(await readProgress(dir, '编号')).toBeUndefined()
  await rm(file)
  await mkdir(file)
  expect(await readProgress(dir, '编号')).toBeUndefined()
  await rm(file, { recursive: true })
  execFileSync('mkfifo', [file])
  expect(await readProgress(dir, '编号')).toBeUndefined()
})
