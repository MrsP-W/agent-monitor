import { describe, expect, it } from 'vitest'
import type { GroupMessage } from '../src/shared/dispatch.ts'
import { groupTasks } from '../src/shared/group-tasks.ts'
import { askView, leadView, taskMessages } from '../src/shared/group-view.ts'

let at = 0
const m = (from: GroupMessage['from'], kind: GroupMessage['kind'], text: string, more: Partial<GroupMessage> = {}): GroupMessage => ({ id: `m${++at}`, at, from, kind, text, ...more })

describe('taskMessages', () => {
  it('空群返回空列表；未开工前与群级消息进入 group', () => {
    expect(taskMessages([])).toEqual({ tasks: [], group: [] })
    const q = m('claude', 'status', 'Codex 额度快用完了', { quota: 'codex:5h:low:100' })
    const day = m('claude', 'status', '今天用了 5100 万 token', { over: 'day:2026-12-22' })
    const early = m('claude', 'note', '项目长期约定：只改中文文案')
    expect(taskMessages([early, q, day])).toEqual({ tasks: [], group: [q, day, early] })
  })

  it('顺序和 id 与 groupTasks 一致，略过的消息归到当时那件事，群级提醒单列且每条消息不丢不重', () => {
    const a = m('me', 'say', '改首页')
    const planA = m('claude', 'plan', '', { goal: '改首页' })
    const noteA = m('claude', 'note', '首页配色用深蓝')
    const queryA = m('me', 'say', '进度怎么样', { query: true })
    const statusA = m('claude', 'status', '首页还在改')
    const dayOver = m('claude', 'status', '今天总用量偏高', { over: 'day:2026-12-22' })
    const quota = m('claude', 'status', 'Claude 额度快用完了', { quota: 'claude:5h:low:200' })

    const b = m('me', 'say', '做登录', { task: 'new' })
    const planB = m('claude', 'plan', '', { goal: '做登录' })
    const beganB = planB.at + 0.5
    const queryB = m('me', 'say', '登录进展？', { query: true })
    const statusB = m('claude', 'status', '登录刚开工')

    const resumeA = m('me', 'say', '接着改首页', { task: a.id })
    const queryA2 = m('me', 'say', '现在呢', { query: true })
    const statusA2 = m('claude', 'status', '首页快好了')
    const taskOverA = m('claude', 'status', '「改首页」用量偏高', { over: `task:${a.id}` })
    const lateB = m('codex', 'report', '登录接口交回了', { began: beganB })

    const list = [a, planA, noteA, queryA, statusA, dayOver, b, planB, queryB, statusB, quota, resumeA, queryA2, statusA2, taskOverA, lateB]
    const view = taskMessages(list, 20)
    const tasks = groupTasks(list, [], false, 20)

    expect(view.tasks.map(item => item.id)).toEqual(tasks.map(item => item.id))
    expect(view.tasks.map(item => item.id)).toEqual([a.id, b.id])
    expect(view.group).toEqual([dayOver, quota])
    expect(view.tasks[0]!.messages).toEqual([a, planA, noteA, queryA, statusA, resumeA, queryA2, statusA2, taskOverA])
    expect(view.tasks[1]!.messages).toEqual([b, planB, queryB, statusB, lateB])

    // 每条消息恰好出现一次，且每件事内按时间升序。
    const all = [...view.tasks.flatMap(item => item.messages), ...view.group]
    expect(all).toHaveLength(list.length)
    expect(new Set(all.map(item => item.id)).size).toBe(list.length)
    for (const bucket of view.tasks) {
      const times = bucket.messages.map(item => item.at)
      expect(times).toEqual([...times].sort((x, y) => x - y))
    }

    // limit 截断最近几件，和 groupTasks 保持一致。
    expect(taskMessages(list, 1).tasks.map(item => item.id)).toEqual(groupTasks(list, [], false, 1).map(item => item.id))
    expect(taskMessages(list, 0).tasks).toEqual([])
  })

  it('反例：over 以 task: 开头和带 expired 的消息不单列、也不跳回旧事，一律归当时正在做的那件', () => {
    const a = m('me', 'say', '改首页')
    const planA = m('claude', 'plan', '', { goal: '改首页' })
    const askA = m('claude', 'ask', '允许跑构建吗？', { permit: { tool: 'Bash', summary: 'pnpm build', detail: 'pnpm build' } })
    const b = m('me', 'say', '做登录', { task: 'new' })
    const planB = m('claude', 'plan', '', { goal: '做登录' })
    const taskOverOld = m('claude', 'status', '「改首页」用量偏高', { over: `task:${a.id}` })
    const expiredOld = m('claude', 'status', '上次权限询问已失效', { expired: askA.id })
    const dayOver = m('claude', 'status', '今天总用量偏高', { over: 'day:2026-12-22' })
    const quota = m('claude', 'status', 'Codex 额度偏低', { quota: 'codex:5h:low:300' })

    const view = taskMessages([a, planA, askA, b, planB, taskOverOld, expiredOld, dayOver, quota], 20)
    expect(view.group).toEqual([dayOver, quota])
    expect(view.tasks.map(item => item.id)).toEqual([b.id, a.id])
    // 当时正在做的是乙，这两条被略过的消息都归乙，不进 group 也不跳回甲。
    expect(view.tasks[0]!.messages).toEqual([b, planB, taskOverOld, expiredOld])
    expect(view.tasks[1]!.messages).toEqual([a, planA, askA])
  })

  it('同毫秒内切换时，被略过的消息也按原先后归到当时正在做的那件', () => {
    const t = ++at + 500
    const a = m('me', 'say', '做甲', { at: t })
    const statusA = m('claude', 'status', '甲刚开始', { at: t })
    const b = m('me', 'say', '做乙', { at: t, task: 'new' })
    const statusB = m('claude', 'status', '乙刚开始', { at: t })
    const backA = m('me', 'say', '切回甲', { at: t + 100, task: a.id })
    const view = taskMessages([a, statusA, b, statusB, backA], 20)
    expect(view.tasks.map(item => item.id)).toEqual([a.id, b.id])
    expect(view.tasks[0]!.messages).toEqual([a, statusA, backA])
    expect(view.tasks[1]!.messages).toEqual([b, statusB])
  })
})

describe('askView', () => {
  it('解析约定写法：支持 -、**、中英文冒号与背景提取', () => {
    const text = [
      '要不要保留兼容层？',
      '- **保留**：改动小，旧脚本不用动',
      '- 删掉: 代码更干净，需要同步改三处调用方',
      '',
      '目前还有两处脚本在读旧字段。',
    ].join('\n')
    expect(askView(text, ['保留', '删掉'])).toEqual({
      question: '要不要保留兼容层？',
      choices: [
        { option: '保留', effect: '改动小，旧脚本不用动' },
        { option: '删掉', effect: '代码更干净，需要同步改三处调用方' },
      ],
      background: '目前还有两处脚本在读旧字段。',
    })

    // 冒号写在加粗里面、没有前导 -、没有背景时也能认出。
    const compact = '今天发还是周一发？\n**今天发：**赶在周末前上线，支持 **灰度**\n周一发: 留足两天测试'
    expect(askView(compact, ['今天发', '周一发'])).toEqual({
      question: '今天发还是周一发？',
      choices: [
        { option: '今天发', effect: '赶在周末前上线，支持 **灰度**' },
        { option: '周一发', effect: '留足两天测试' },
      ],
    })
  })

  it('选项名必须和 options 完全对上才算后果，不猜且不丢字', () => {
    const text = [
      '选哪个方案？',
      '- 方案甲：两天做完',
      '- 方案乙（推荐）：彻底重构',
      '两者都不影响线上数据。',
    ].join('\n')
    const view = askView(text, ['方案甲', '方案乙'])
    expect(view).toEqual({
      question: '选哪个方案？',
      choices: [
        { option: '方案甲', effect: '两天做完' },
        { option: '方案乙' },
      ],
      background: '- 方案乙（推荐）：彻底重构\n两者都不影响线上数据。',
    })
  })

  it('没写成约定格式的 900 字拍板：取第一非空段第一句，其余全进背景，一字不丢', () => {
    const first = '这次要不要把历史会话的旧索引格式一起迁移掉？'
    const restOfPara1 = '目前库里有超过五千条历史记录，如果在线迁移大概需要三到五分钟，期间启动界面会看到一次进度条，但后续查询速度可以稳定提升三倍以上。'.repeat(6)
    const para2 = '如果不迁移而保留双格式读取，本次改动范围会缩小到三个文件，不过以后每次调整字段都要维护两套解析逻辑，测试矩阵也会翻倍，长期维护成本明显更高。'.repeat(6)
    const para3 = '另外要注意 1.23 版本和 src/main/groups.ts 里已经有一部分逻辑假设字段齐全，建议尽快定下来。'.repeat(3)
    const text = `\n\n${first}${restOfPara1}\n\n${para2}\n\n${para3}\n`
    expect(text.length).toBeGreaterThan(900)

    const view = askView(text, ['一起迁移', '保留双格式'])
    expect(view.question).toBe(first)
    expect(view.choices).toEqual([{ option: '一起迁移' }, { option: '保留双格式' }])
    expect(view.background).toBe(`${restOfPara1}\n\n${para2}\n\n${para3}`)
    const strip = (s: string) => s.replace(/\s+/gu, '')
    expect(strip(view.question + (view.background ?? ''))).toBe(strip(text))
  })

  it('旧记录里不误断版本号和空串边界', () => {
    const view = askView('发布 1.23 还是 12.3？先确认版本号。', ['1.23', '12.3'])
    expect(view).toEqual({
      question: '发布 1.23 还是 12.3？',
      choices: [{ option: '1.23' }, { option: '12.3' }],
      background: '先确认版本号。',
    })
    expect(askView('   ', ['好'])).toEqual({ question: '', choices: [{ option: '好' }] })
  })

  it('整行加粗也算选项后果；反例：代码块里的选项行不算后果，原样留在背景里', () => {
    const text = [
      '要不要保留兼容层？',
      '- **保留：旧接口可用**',
      '**删掉: 同步清理三处旧调用**',
      '',
      '调用示例：',
      '```md',
      '- 保留：这是代码块里的假后果',
      '- 删掉：这也是代码块里的示例',
      '```',
    ].join('\n')
    expect(askView(text, ['保留', '删掉'])).toEqual({
      question: '要不要保留兼容层？',
      choices: [
        { option: '保留', effect: '旧接口可用' },
        { option: '删掉', effect: '同步清理三处旧调用' },
      ],
      background: [
        '调用示例：',
        '```md',
        '- 保留：这是代码块里的假后果',
        '- 删掉：这也是代码块里的示例',
        '```',
      ].join('\n'),
    })

    // 反例：仅代码块里有选项格式，不算选项后果，整段按旧记录规则保留在背景里。
    const onlyInCode = [
      '请先看下面这段旧配置示例再决定？',
      '```md',
      '- 保留：旧接口可用',
      '```',
      '',
      '    - 删掉：四格缩进代码块也不算选项',
    ].join('\n')
    const fallback = askView(onlyInCode, ['保留', '删掉'])
    expect(fallback.choices).toEqual([{ option: '保留' }, { option: '删掉' }])
    expect(fallback.question).toBe('请先看下面这段旧配置示例再决定？')
    expect(fallback.background).toContain('- 保留：旧接口可用')
    expect(fallback.background).toContain('- 删掉：四格缩进代码块也不算选项')
  })

  it('旧记录断句不切进链接、图片、网址、行内代码或加粗斜体里', () => {
    const text = '请先看 [详细说明。](https://a.com/x.y) 和 ![截图。](shot.png) 以及 https://example.com/a.b?x=1!y=2 与 `a. b!` 还有 **加粗句。** 和 *斜体句！* 再拍板？后续说明。'
    const view = askView(text, ['同意', '拒绝'])
    expect(view).toEqual({
      question: '请先看 [详细说明。](https://a.com/x.y) 和 ![截图。](shot.png) 以及 https://example.com/a.b?x=1!y=2 与 `a. b!` 还有 **加粗句。** 和 *斜体句！* 再拍板？',
      choices: [{ option: '同意' }, { option: '拒绝' }],
      background: '后续说明。',
    })
  })

  it.each([
    ['加粗后紧跟中文', '是否**保留？**后续说明', '是否**保留？**后续说明'],
    ['网址里的问号', '请看 http://[::1]:8080/a?q=1 再确认', '请看 http://[::1]:8080/a?q=1 再确认'],
    ['不带 http 的地址', '请看 localhost:8080/a?q=1 再确认', '请看 localhost:8080/a?q=1 再确认'],
    ['不等于号', '要不要把 a!=b 改掉？改了更清楚。', '要不要把 a!=b 改掉？', '改了更清楚。'],
    ['问号后跟点', '是否保留 foo?.bar 和 a ??= b 这种写法？别处也有。', '是否保留 foo?.bar 和 a ??= b 这种写法？', '别处也有。'],
    ['引号里的问号', '要「保留？」还是删？都行。', '要「保留？」还是删？', '都行。'],
    ['引号里的叹号和句号', '把“完成！”改成“好了。”可以吗？都行。', '把“完成！”改成“好了。”可以吗？', '都行。'],
    ['括号里的问号', '要不要删(旧版?)这一页？没人用了。', '要不要删(旧版?)这一页？', '没人用了。'],
    ['半角问号后接中文', '要继续吗?我建议继续。', '要继续吗?', '我建议继续。'],
    ['引号收在句末', '要改成「保留？」\n背景在这里。', '要改成「保留？」', '背景在这里。'],
  ] as const)('标题不断在半截：%s', (_, text, question, background?: string) => {
    expect(askView(text, ['好'])).toEqual({ question, choices: [{ option: '好' }], ...(background && { background }) })
  })

  it('背景开头的缩进代码保留缩进，同一段里接着写的话不变成代码', () => {
    expect(askView('要继续？\n\n    - 保留：示例').background).toBe('    - 保留：示例')
    expect(askView('要继续？\n\n    npm run a\n      --x\n\n选一个').background).toBe('    npm run a\n      --x\n\n选一个')
    expect(askView('要继续？\n\n    npm run a\n\n- 好：接着跑', ['好'])).toEqual({ question: '要继续？', choices: [{ option: '好', effect: '接着跑' }], background: '    npm run a' })
    expect(askView('要继续？ 说明\n    接着说').background).toBe('说明\n    接着说')
    expect(askView('要继续？\n    接着说').background).toBe('接着说')
    expect(askView('要继续？\n    接着说\n- 好：接着跑', ['好']).background).toBe('接着说')
  })
})

describe('leadView', () => {
  it('剩下的那段给人看时：一开头是缩进代码就留着缩进，是同一段话的下半句就不带', () => {
    const code = '    const a = 1\n    const b = 2'
    for (const head of ['改好了。\n\n', '# 改好了\n']) expect(leadView(`${head}${code}\n`).tail).toBe(code)
    // 同一段里换行缩进的下半句不是代码。
    const first = `${'这一句写得很长'.repeat(16)}。`
    expect(leadView(`${first}\n    后半句接着说，这里再多写一些字让它超过上限。`).tail).toBe('后半句接着说，这里再多写一些字让它超过上限。')
    expect(leadView('只有一句。').tail).toBeUndefined()
  })
  const keepIndent = (text: string) => text.replace(/^(?:[ \t]*\r?\n)+/u, '').replace(/[ \t\r\n]+$/u, '')
  const assertRestore = (text: string) => {
    const view = leadView(text)
    expect(view.lead + (view.rest ?? '')).toBe(keepIndent(text))
    return view
  }

  it('空串和不超过 120 字的单段不拆，多段按第一段拆，且保留开头缩进', () => {
    expect(leadView('')).toEqual({ lead: '' })
    expect(leadView('   \n\t ')).toEqual({ lead: '' })
    expect(assertRestore('\n\n改好了，全部测试通过。\n\n')).toEqual({ lead: '改好了，全部测试通过。' })
    expect(assertRestore('  改好了，全部测试通过。  ')).toEqual({ lead: '  改好了，全部测试通过。' })
    const multi = assertRestore('第一段总结完了。\n\n第二段是详细改动清单。')
    expect(multi.lead).toBe('第一段总结完了。')
    expect(multi.rest?.trim()).toBe('第二段是详细改动清单。')
  })

  it('超过 120 字的普通段取不超过 120 字的最后一个句末标点，找不到就整段不拆', () => {
    const s1 = '第一句先交代核心改动，已经把所有旧逻辑理顺了。'
    const s2 = '第二句补上影响范围，顺带验证了版本号 1.23 和 `foo. bar` 不会被误切断。'
    const s3 = '第三句写出后续计划和回归测试结果，这一句加上前面就已经明显超过一百二十个字的上限，需要被放进展开后的正文里。'
    const text = s1 + s2 + s3
    expect(Array.from(s1 + s2).length).toBeLessThanOrEqual(120)
    expect(Array.from(text).length).toBeGreaterThan(120)
    const view = assertRestore(text)
    expect(view.lead).toBe(s1 + s2)
    expect(view.rest).toBe(s3)

    // 超过 120 字但前 120 字内没有任何句末标点时，整段不拆。
    const noPunct = '这是一整段没有任何句末标点的超长说明文字'.repeat(8)
    expect(Array.from(noPunct).length).toBeGreaterThan(120)
    expect(assertRestore(noPunct)).toEqual({ lead: noPunct })
    const withSecond = `${noPunct}\n\n第二段说明。`
    expect(assertRestore(withSecond).lead).toBe(noPunct)
  })

  it('标题、列表、表格和带代码块的回报按完整 Markdown 块切，不硬切断', () => {
    // 标题
    const heading = assertRestore('## 排查结论：已经定位到两个导致重复刷新的根因\n\n详细说明见下。')
    expect(heading.lead).toBe('## 排查结论：已经定位到两个导致重复刷新的根因')

    // 列表（超过 120 字且包含嵌套代码块）
    const listText = [
      '- 第一项改动：把群消息归拢拆成了纯计算模块，方便后续接入按事看界面。',
      '  ```ts',
      '  export const ok = true',
      '  ```',
      '- 第二项改动：补齐了任务切换、旧拍板回溯和晚交回汇报的离线测试。',
      '',
      '以上改动已全部通过类型检查。',
    ].join('\n')
    const listView = assertRestore(listText)
    expect(listView.lead).toContain('- 第二项改动')
    expect(listView.lead).not.toContain('以上改动')

    // 表格（超过 120 字）
    const tableText = [
      '| 模块名称 | 改动说明 | 回归检查状态 |',
      '| --- | --- | --- |',
      '| src/shared/group-tasks.ts | 支持总指挥显式指定任务归属，并记录旧事切换时间供派活匹配 | 已通过 |',
      '| src/shared/group-view.ts | 新增按事分桶、拍板结构化拆分与长回报导语截取 | 已通过 |',
      '',
      '后续只需要接前端展示。',
    ].join('\n')
    const tableView = assertRestore(tableText)
    expect(tableView.lead).toContain('src/shared/group-view.ts')
    expect(tableView.lead).not.toContain('后续只需要')

    // 带代码块的回报：开头就是超 120 字且含句号的代码块
    const codeFirst = [
      '```ts',
      '// 这里是一段超过一百二十字的示例代码。里面有句号！也有问号？',
      'export function example(items: readonly string[]): string {',
      '  return items.filter(Boolean).join("，") + "。完成！"',
      '}',
      '```',
      '',
      '上面是修改后的核心实现。',
    ].join('\n')
    const codeFirstView = assertRestore(codeFirst)
    expect(codeFirstView.lead.startsWith('```ts')).toBe(true)
    expect(codeFirstView.lead.endsWith('```')).toBe(true)
    expect(codeFirstView.rest?.trim()).toBe('上面是修改后的核心实现。')

    // 带代码块的回报：正文紧跟无空行代码块，不能把代码块吸进第一段或腰斩
    const textThenCode = '核心改法如下：\n```ts\nconst answer = 42\n```'
    const textThenCodeView = assertRestore(textThenCode)
    expect(textThenCodeView.lead).toBe('核心改法如下：')
    expect(textThenCodeView.rest).toBe('\n```ts\nconst answer = 42\n```')

    // 四格缩进代码块：保留开头缩进并按完整代码块切，不当普通段落截断
    const indentedCode = [
      '    // 这里是四格缩进代码块，超过一百二十字并且包含句号。感叹号！问号？',
      '    const alpha = "第一行示例代码，用来验证保留开头四格缩进后仍被识别成代码块。";',
      '    const beta = "第二行示例代码，不应被按句末标点腰斩。";',
      '',
      '后面是正文说明。',
    ].join('\n')
    const indentedCodeView = assertRestore(indentedCode)
    expect(indentedCodeView.lead).toBe(indentedCode.split('\n\n')[0])
    expect(indentedCodeView.rest).toBe('\n\n后面是正文说明。')

    // 带前导空行和缩进的列表：保留开头缩进
    const indentedList = '\n\n  - 第一项\n  - 第二项\n\n后面说明。'
    const indentedListView = assertRestore(indentedList)
    expect(indentedListView.lead).toBe('  - 第一项\n  - 第二项')
    expect(indentedListView.rest).toBe('\n\n后面说明。')
  })

  it('断句正反例：只在普通文字节点里找句末，不切进链接、图片、网址、行内代码或加粗斜体标记前', () => {
    // 反例：前 120 字内的句末标点全在链接、图片、网址、行内代码、加粗和斜体里面，不能切断。
    const onlyInsideInline = '  这里先给一个 [链接句。](https://a.com/x.y) 和 ![图片句。](a.png) 再放 https://example.com/a.b?x=1!y=2 与 `code. end!` 以及 **加粗句。** 和 *斜体句！* 然后紧跟很长一段没有任何标点的补充说明文字确保超过一百二十字上限'
    expect(Array.from(onlyInsideInline).length).toBeGreaterThan(120)
    expect(assertRestore(onlyInsideInline)).toEqual({ lead: onlyInsideInline })

    // 正例：普通文字节点里的句末可切，后面跟着的加粗和链接放进 rest，且保留开头缩进。
    const leadPart = '  第一句先总结结论，参考 [说明。](https://a.com/x.y) 和 **重点。** 后已经确认无误。'
    const restPart = '第二句给出后续步骤和 [链接](https://example.com) 以及 **详细核对清单**，这一段拼在一起肯定超过一百二十个字的截断阈值。'
    const mixed = leadPart + restPart
    expect(Array.from(leadPart).length).toBeLessThanOrEqual(120)
    expect(Array.from(mixed).length).toBeGreaterThan(120)
    const view = assertRestore(mixed)
    expect(view.lead).toBe(leadPart)
    expect(view.rest).toBe(restPart)
  })

  it('长回报的开头不断在加粗、网址、代码写法和引号中间', () => {
    const tail = '后面是很长的补充说明文字'.repeat(12)
    for (const head of ['是否**保留？**后续', '请看 http://[::1]:8080/a?q=1 再', '把 a!=b 和 foo?.bar 都', '要「保留？」还是删，'])
      expect(assertRestore(head + tail)).toEqual({ lead: head + tail })
    expect(assertRestore('先说「保留？」这一处。' + tail).lead).toBe('先说「保留？」这一处。')
  })
})

it('给了 owners 就只查表，截掉原话也能归拢，问进度和交回不切换当前事', () => {
  const b = m('me', 'say', '做乙')
  const q = m('me', 'say', '进度？', { query: true, task: '甲' })
  const reply = m('claude', 'status', '还在做')
  const late = m('codex', 'report', '查完了')
  const unknown = m('claude', 'status', '群提醒')
  const owners = { [b.id]: '乙', [q.id]: '甲', [reply.id]: '甲', [late.id]: '甲' }
  expect(taskMessages([b, q, reply, late, unknown], 20, owners)).toEqual({
    tasks: [{ id: '乙', messages: [b] }, { id: '甲', messages: [q, reply, late] }], group: [unknown],
  })
})
