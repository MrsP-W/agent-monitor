import { describe, expect, it } from 'vitest'
import { MONITOR_READ_MAX, type MonitorBridge, type MonitorLog } from '../../src/renderer/workbench/monitor/model.ts'
import { createDraft, ingestLines, publishDrafts } from '../../src/renderer/workbench/monitor/parse.ts'
import { pollMonitor, type LogCursor } from '../../src/renderer/workbench/monitor/poll.ts'

const NOW = 1_790_000_000_000

function line(value: object): string {
  return JSON.stringify(value) + '\n'
}

function userLine(text: string, at = NOW): string {
  return line({ type: 'user', timestamp: at, message: { role: 'user', content: text } })
}

function updatePlanLine(id: string, input: unknown, at = NOW, extra: Record<string, unknown> = {}): string {
  return line({
    type: 'assistant',
    timestamp: at,
    ...extra,
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', id, name: 'mcp__ccd_turn__update_plan', input }],
    },
  })
}

function wrapUpLine(id: string, input: object = {}, at = NOW, extra: Record<string, unknown> = {}): string {
  return line({
    type: 'assistant',
    timestamp: at,
    ...extra,
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', id, name: 'mcp__ccd_turn__wrap_up', input }],
    },
  })
}

function toolResultLine(id: string, isError = false, at = NOW): string {
  return line({
    type: 'user',
    timestamp: at,
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: id, is_error: isError, content: isError ? 'failed' : 'ok' }],
    },
  })
}

function paddingLine(bytes: number): string {
  return line({ type: 'progress', data: 'x'.repeat(bytes) })
}

function parseClaude(text: string, path = '/workspace/project/11111111-1111-4111-8111-111111111111.jsonl') {
  const draft = createDraft({ path, product: 'claude', identity: path })
  ingestLines(draft, text, NOW + 60_000)
  return publishDrafts([draft], NOW + 60_000).sessions[0]
}

function createLogSource(initial: string, path = '/workspace/project/11111111-1111-4111-8111-111111111111.jsonl') {
  let body = Buffer.from(initial)
  let revision = 1
  let identity = 'log-v1'
  let failRead = false

  const log = (): MonitorLog => ({
    path,
    product: 'claude',
    identity,
    size: body.length,
    stamp: `${revision}:${body.length}`,
  })

  const bridge: Pick<MonitorBridge, 'files' | 'read' | 'readText'> = {
    files: async () => [log()],
    read: async (_path, offset, max) => {
      if (failRead) return null
      const part = body.subarray(offset, offset + max)
      return { data: part, bytes: part.length, size: body.length, version: `${revision}:${body.length}` }
    },
    readText: async () => null,
  }

  return {
    bridge,
    log,
    append(text: string) {
      body = Buffer.concat([body, Buffer.from(text)])
      revision++
    },
    rewrite(text: string, nextIdentity?: string) {
      body = Buffer.from(text)
      revision++
      if (nextIdentity) identity = nextIdentity
    },
    setFail(value: boolean) {
      failRead = value
    },
  }
}

describe('Claude 拆活清单解析', () => {
  it('每一步记下第一次做完的时间，后面再更新清单不变；超过 500 次更新后合并旧操作', () => {
    const items = (status: string) => [{ content: '甲', status }, { content: '乙', status: 'pending' }]
    let log = userLine('开工', NOW) + updatePlanLine('p1', { items: items('in_progress') }, NOW + 100)
      + updatePlanLine('p2', { done: [1] }, NOW + 200) + updatePlanLine('p3', { items: items('completed') }, NOW + 300)
    for (let i = 0; i < 700; i++) log += updatePlanLine(`s${i}`, { start: 2 }, NOW + 400 + i)
    const plan = parseClaude(log + updatePlanLine('p4', { advance: true }, NOW + 5000))?.plan
    expect(plan).toEqual([
      { text: '甲', owner: 'claude', status: 'completed', doneAt: NOW + 200 },
      { text: '乙', owner: 'claude', status: 'completed', doneAt: NOW + 5000 },
    ])
  })

  it('没有清单时不输出 plan 和 planAt 字段', () => {
    const plain = parseClaude(userLine('先看看目录', NOW) + wrapUpLine('w1', { summary: '看完了' }, NOW + 1000))
    expect(plain).toBeDefined()
    expect(Object.hasOwn(plain!, 'plan')).toBe(false)
    expect(Object.hasOwn(plain!, 'planAt')).toBe(false)
  })

  it('整份替换并识别负责人前缀与默认负责人，支持再次替换', () => {
    const first = [
      { content: 'Codex：修复权限校验', status: 'in_progress' },
      { content: 'codex: 补充边界测试', status: 'pending' },
      { content: 'Antigravity：整理交互文案', status: 'pending' },
      { content: 'GEMINI: 对比两套方案', status: 'pending' },
      { content: 'Claude Code：合并代码并验收', status: 'pending' },
      { content: 'claude code: 写发布说明', status: 'completed' },
      { content: '先核对配置项', status: 'pending' },
      { content: '请 Codex 协助复查', status: 'pending' },
    ]
    const session = parseClaude(
      userLine('拆分任务', NOW)
      + updatePlanLine('p1', { items: first, scope: 'turn' }, NOW + 1000),
    )
    expect(session?.planAt).toBe(NOW + 1000)
    expect(session?.plan).toEqual([
      { text: '修复权限校验', owner: 'codex', status: 'in_progress' },
      { text: '补充边界测试', owner: 'codex', status: 'pending' },
      { text: '整理交互文案', owner: 'antigravity', status: 'pending' },
      { text: '对比两套方案', owner: 'antigravity', status: 'pending' },
      { text: '合并代码并验收', owner: 'claude', status: 'pending' },
      { text: '写发布说明', owner: 'claude', status: 'completed', doneAt: expect.any(Number) },
      { text: '先核对配置项', owner: 'claude', status: 'pending' },
      { text: '请 Codex 协助复查', owner: 'claude', status: 'pending' },
    ])

    const replaced = parseClaude(
      userLine('拆分任务', NOW)
      + updatePlanLine('p1', { items: first, scope: 'turn' }, NOW + 1000)
      + updatePlanLine('p2', { items: [{ content: 'Gemini：重做调研', status: 'in_progress' }], scope: 'session' }, NOW + 2000),
    )
    expect(replaced?.planAt).toBe(NOW + 2000)
    expect(replaced?.plan).toEqual([
      { text: '重做调研', owner: 'antigravity', status: 'in_progress' },
    ])
  })

  it('advance 推进进行中步骤，在最后一步之后全部完成', () => {
    const items = [
      { content: '第一步', status: 'pending' },
      { content: 'Codex：第二步', status: 'pending' },
    ]
    const draft = createDraft({ path: '/workspace/a.jsonl', product: 'claude', identity: 'a' })
    const feed = (chunk: string) => {
      ingestLines(draft, chunk, NOW + 10_000)
      return publishDrafts([draft], NOW + 10_000).sessions[0]!
    }

    expect(feed(userLine('开工', NOW) + updatePlanLine('p1', { items }, NOW + 100)).plan?.map(i => i.status))
      .toEqual(['pending', 'pending'])

    // 全 pending 时 advance 把第一步变为进行中。
    const s1 = feed(updatePlanLine('p2', { advance: true }, NOW + 200))
    expect(s1.plan?.map(i => i.status)).toEqual(['in_progress', 'pending'])
    expect(s1.planAt).toBe(NOW + 200)

    // 同 id 重放不重复推进。
    const dup = feed(updatePlanLine('p2', { advance: true }, NOW + 250))
    expect(dup.plan?.map(i => i.status)).toEqual(['in_progress', 'pending'])
    expect(dup.planAt).toBe(NOW + 200)

    const s2 = feed(updatePlanLine('p3', { advance: true }, NOW + 300))
    expect(s2.plan?.map(i => i.status)).toEqual(['completed', 'in_progress'])
    expect(s2.planAt).toBe(NOW + 300)

    const s3 = feed(updatePlanLine('p4', { advance: true }, NOW + 400))
    expect(s3.plan?.map(i => i.status)).toEqual(['completed', 'completed'])
    expect(s3.planAt).toBe(NOW + 400)

    // 已全部完成后再次 advance 仍保持全部完成。
    const s4 = feed(updatePlanLine('p5', { advance: true }, NOW + 500))
    expect(s4.plan?.map(i => i.status)).toEqual(['completed', 'completed'])
    expect(s4.planAt).toBe(NOW + 500)
  })

  it('按序号 done/start 修改状态，并支持与 advance 混用', () => {
    const items = [
      { content: '步骤一', status: 'in_progress' },
      { content: 'Codex：步骤二', status: 'pending' },
      { content: 'Antigravity：步骤三', status: 'pending' },
      { content: '步骤四', status: 'pending' },
    ]
    const draft = createDraft({ path: '/workspace/b.jsonl', product: 'claude', identity: 'b' })
    const feed = (chunk: string) => {
      ingestLines(draft, chunk, NOW + 10_000)
      return publishDrafts([draft], NOW + 10_000).sessions[0]!
    }

    feed(userLine('开工', NOW) + updatePlanLine('p1', { items }, NOW + 100))

    // 只 start 不强行结束其他进行中的并行步骤。
    expect(feed(updatePlanLine('p2', { start: 2 }, NOW + 200)).plan?.map(i => i.status))
      .toEqual(['in_progress', 'in_progress', 'pending', 'pending'])

    // done 和 start 混用，同时忽略越界序号 99。
    expect(feed(updatePlanLine('p3', { done: [1, 99], start: 3 }, NOW + 300)).plan?.map(i => i.status))
      .toEqual(['completed', 'in_progress', 'in_progress', 'pending'])

    // advance 与 done 混用：进行中的与 done 都标完成，跳过已完成项。
    expect(feed(updatePlanLine('p4', { advance: true, done: [4] }, NOW + 400)).plan?.map(i => i.status))
      .toEqual(['completed', 'completed', 'completed', 'completed'])

    // 重新替换后测试 advance 与 start 混用：当前进行中完成，明确启动指定序号。
    feed(updatePlanLine('p5', { items }, NOW + 500))
    expect(feed(updatePlanLine('p6', { advance: true, start: 3 }, NOW + 600)).plan?.map(i => i.status))
      .toEqual(['completed', 'pending', 'in_progress', 'pending'])
  })

  it('wrap_up 将所有步骤标为完成，无论是否带 ask', () => {
    const items = [
      { content: '步骤一', status: 'completed' },
      { content: 'Codex：步骤二', status: 'in_progress' },
      { content: 'Gemini：步骤三', status: 'pending' },
    ]
    const session = parseClaude(
      userLine('开工', NOW)
      + updatePlanLine('p1', { items }, NOW + 100)
      + wrapUpLine('w1', { summary: '本轮结束' }, NOW + 500),
    )
    expect(session?.plan?.map(i => i.status)).toEqual(['completed', 'completed', 'completed'])
    expect(session?.planAt).toBe(NOW + 500)
  })

  it('解析字符串形式的 items JSON，截断 12 步与每步 200 字，并忽略不合规调用', () => {
    const many = Array.from({ length: 15 }, (_, index) => ({
      content: index === 0 ? `Codex：${'测'.repeat(230)}` : `步骤 ${index + 1}`,
      status: index === 0 ? 'in_progress' : 'pending',
    }))
    const session = parseClaude(
      userLine('大清单', NOW)
      // 不合规调用放在前面和后面都不影响正常解析。
      + updatePlanLine('bad1', null, NOW + 10)
      + updatePlanLine('bad2', { items: '[坏 JSON' }, NOW + 20)
      + updatePlanLine('bad3', { items: [] }, NOW + 30)
      + updatePlanLine('p1', { items: JSON.stringify(many), scope: 'turn' }, NOW + 100)
      + updatePlanLine('bad4', { items: [{ content: 'Codex：   ', status: 'pending' }] }, NOW + 200)
      + updatePlanLine('bad5', { items: [{ content: '坏状态', status: 'done' }] }, NOW + 210)
      + updatePlanLine('bad6', { done: [0] }, NOW + 220)
      + updatePlanLine('bad7', { start: '2' }, NOW + 230)
      + updatePlanLine('bad8', { advance: 'yes' }, NOW + 240)
      + updatePlanLine('bad9', {}, NOW + 250)
      + updatePlanLine('p2', { done: [1, 13], start: 2 }, NOW + 300),
    )
    expect(session?.plan).toHaveLength(12)
    expect(session?.plan?.[0]).toEqual({ text: '测'.repeat(200), owner: 'codex', status: 'completed', doneAt: expect.any(Number) })
    expect(session?.plan?.[1]).toEqual({ text: '步骤 2', owner: 'claude', status: 'in_progress' })
    expect(session?.plan?.[11]).toEqual({ text: '步骤 12', owner: 'claude', status: 'pending' })
    expect(session?.planAt).toBe(NOW + 300)
  })

  it('工具调用失败（tool_result is_error）时不生效并精确回退', () => {
    const baseItems = [
      { content: '步骤一', status: 'in_progress' },
      { content: '步骤二', status: 'pending' },
    ]
    // 首次 items 失败，不产生清单。
    const failedFirst = parseClaude(
      userLine('开工', NOW)
      + updatePlanLine('p1', { items: baseItems }, NOW + 100)
      + toolResultLine('p1', true, NOW + 110),
    )
    expect(Object.hasOwn(failedFirst!, 'plan')).toBe(false)
    expect(Object.hasOwn(failedFirst!, 'planAt')).toBe(false)

    // 后续 advance、整份替换、wrap_up 失败时回退到上次有效状态。
    const recovered = parseClaude(
      userLine('开工', NOW)
      + updatePlanLine('p1', { items: baseItems }, NOW + 100)
      + toolResultLine('p1', false, NOW + 110)
      + updatePlanLine('p2', { advance: true }, NOW + 200)
      + toolResultLine('p2', true, NOW + 210)
      + updatePlanLine('p3', { items: [{ content: '被退回的清单', status: 'pending' }] }, NOW + 300)
      + toolResultLine('p3', true, NOW + 310)
      + wrapUpLine('w1', { summary: '失败收尾' }, NOW + 400)
      + toolResultLine('w1', true, NOW + 410),
    )
    expect(recovered?.plan).toEqual([
      { text: '步骤一', owner: 'claude', status: 'in_progress' },
      { text: '步骤二', owner: 'claude', status: 'pending' },
    ])
    expect(recovered?.planAt).toBe(NOW + 100)
  })

  it('子代理路径与侧链标记均不产出清单', () => {
    const items = [{ content: 'Codex：子代理里的清单', status: 'in_progress' }]
    const byPath = parseClaude(
      userLine('子代理任务', NOW) + updatePlanLine('p1', { items }, NOW + 100),
      '/workspace/project/11111111-1111-4111-8111-111111111111/subagents/agent-a01.jsonl',
    )
    expect(byPath?.surface).toBe('subagent')
    expect(Object.hasOwn(byPath!, 'plan')).toBe(false)

    const bySidechain = parseClaude(
      userLine('侧链任务', NOW) + updatePlanLine('p1', { items }, NOW + 100, { isSidechain: true }),
    )
    expect(bySidechain?.surface).toBe('subagent')
    expect(Object.hasOwn(bySidechain!, 'plan')).toBe(false)

    // 先写清单后出现侧链标记，也会清除。
    const lateSidechain = parseClaude(
      userLine('先无标记', NOW)
      + updatePlanLine('p1', { items }, NOW + 100)
      + line({ type: 'system', timestamp: NOW + 200, isSidechain: true }),
    )
    expect(lateSidechain?.surface).toBe('subagent')
    expect(Object.hasOwn(lateSidechain!, 'plan')).toBe(false)
  })

  it('只看到 advance 未看到 items 时不猜，等读到 items 再算', () => {
    const draft = createDraft({ path: '/workspace/mid.jsonl', product: 'claude', identity: 'mid' })
    ingestLines(
      draft,
      userLine('续跑', NOW)
      + updatePlanLine('p1', { advance: true }, NOW + 100)
      + updatePlanLine('p2', { done: [1], start: 2 }, NOW + 200)
      + wrapUpLine('w1', {}, NOW + 300),
      NOW + 1000,
    )
    const before = publishDrafts([draft], NOW + 1000).sessions[0]!
    expect(Object.hasOwn(before, 'plan')).toBe(false)
    expect(Object.hasOwn(before, 'planAt')).toBe(false)

    // 之后收到完整 items 才建立清单，之前的孤立 advance 不会错算到新清单上。
    ingestLines(
      draft,
      updatePlanLine('p3', { items: [{ content: '新一步', status: 'in_progress' }, { content: '新二步', status: 'pending' }] }, NOW + 400),
      NOW + 1000,
    )
    const after = publishDrafts([draft], NOW + 1000).sessions[0]!
    expect(after.plan).toEqual([
      { text: '新一步', owner: 'claude', status: 'in_progress' },
      { text: '新二步', owner: 'claude', status: 'pending' },
    ])
    expect(after.planAt).toBe(NOW + 400)
  })
})

describe('pollMonitor 分段读取、中段回扫、缺口、重读与重写日志', () => {
  it('增量分段读取、半行续读、读取失败后重读与重写日志', async () => {
    const items = [
      { content: 'Codex：实现模块', status: 'in_progress' },
      { content: 'Antigravity：核对文档', status: 'pending' },
    ]
    const source = createLogSource(userLine('开工', NOW) + updatePlanLine('p1', { items }, NOW + 100))
    const cursors = new Map<string, LogCursor>()

    const s1 = (await pollMonitor(source.bridge, cursors, NOW + 1000)).sessions[0]!
    expect(s1.plan).toEqual([
      { text: '实现模块', owner: 'codex', status: 'in_progress' },
      { text: '核对文档', owner: 'antigravity', status: 'pending' },
    ])
    expect(s1.planAt).toBe(NOW + 100)

    // 追加无关消息时，内容未变的 plan 复用原数组引用。
    source.append(line({ type: 'assistant', timestamp: NOW + 150, message: { role: 'assistant', content: [{ type: 'text', text: '进度同步' }] } }))
    const sSame = (await pollMonitor(source.bridge, cursors, NOW + 1500)).sessions[0]!
    expect(sSame.plan).toBe(s1.plan)

    // 追加不完整的半行，先保持原清单内容不变；补齐后推进。
    const advLine = updatePlanLine('p2', { advance: true }, NOW + 200)
    const half = Math.floor(advLine.length / 2)
    source.append(advLine.slice(0, half))
    const sHalf = (await pollMonitor(source.bridge, cursors, NOW + 2000)).sessions[0]!
    expect(sHalf.plan).toEqual(s1.plan)

    // 读取失败时保留上次状态，恢复后重读成功。
    source.append(advLine.slice(half))
    source.setFail(true)
    const sFail = (await pollMonitor(source.bridge, cursors, NOW + 3000)).sessions[0]!
    expect(sFail.plan?.[0]?.status).toBe('in_progress')

    source.setFail(false)
    const s2 = (await pollMonitor(source.bridge, cursors, NOW + 4000)).sessions[0]!
    expect(s2.plan?.map(i => i.status)).toEqual(['completed', 'in_progress'])
    expect(s2.planAt).toBe(NOW + 200)

    // 重写日志为无清单内容，旧清单被清掉。
    source.rewrite(userLine('全新日志', NOW + 5000))
    const sCleared = (await pollMonitor(source.bridge, cursors, NOW + 6000)).sessions[0]!
    expect(Object.hasOwn(sCleared, 'plan')).toBe(false)
    expect(Object.hasOwn(sCleared, 'planAt')).toBe(false)

    // 再次重写日志并更换 identity，载入新清单。
    source.rewrite(
      userLine('再次重写', NOW + 7000)
      + updatePlanLine('p9', { items: [{ content: 'Gemini：收尾', status: 'completed' }] }, NOW + 7100),
      'log-v2',
    )
    const sNew = (await pollMonitor(source.bridge, cursors, NOW + 8000)).sessions[0]!
    expect(sNew.plan).toEqual([{ text: '收尾', owner: 'antigravity', status: 'completed', doneAt: expect.any(Number) }])
    expect(sNew.planAt).toBe(NOW + 7100)
  })

  it('大文件中段回扫拿到前面的 items，再叠加尾窗 advance', async () => {
    const items = [
      { content: '步骤一', status: 'in_progress' },
      { content: 'Codex：步骤二', status: 'pending' },
      { content: '步骤三', status: 'pending' },
    ]
    // 超过 256 KiB 的头部上下文与 1.5 MiB 尾窗，items 落在中段。
    const text = userLine('大日志', NOW)
      + paddingLine(320_000)
      + updatePlanLine('p1', { items }, NOW + 100)
      + paddingLine(MONITOR_READ_MAX)
      + updatePlanLine('p2', { advance: true }, NOW + 200)
    const source = createLogSource(text)
    const cursors = new Map<string, LogCursor>()
    const snapshot = await pollMonitor(source.bridge, cursors, NOW + 1000)
    expect(snapshot.sessions[0]?.plan).toEqual([
      { text: '步骤一', owner: 'claude', status: 'completed', doneAt: expect.any(Number) },
      { text: '步骤二', owner: 'codex', status: 'in_progress' },
      { text: '步骤三', owner: 'claude', status: 'pending' },
    ])
    expect(snapshot.sessions[0]?.planAt).toBe(NOW + 200)
  })

  it('超过单次中段上限的分批回扫：未扫完前不拿头部旧清单拼接尾部 advance，扫完后完整合并', async () => {
    const headItems = [{ content: '头部旧步骤', status: 'in_progress' }]
    const midItems = [
      { content: '中段一步', status: 'in_progress' },
      { content: 'Codex：中段二步', status: 'pending' },
    ]
    const block = paddingLine(100_000)
    const text = userLine('超长日志', NOW)
      + updatePlanLine('p-head', { items: headItems }, NOW + 100)
      + block.repeat(10)
      + updatePlanLine('p-mid', { items: midItems }, NOW + 200)
      + block.repeat(180)
      + updatePlanLine('p-tail', { advance: true }, NOW + 300)
    const source = createLogSource(text)
    const cursors = new Map<string, LogCursor>()

    let snapshot = await pollMonitor(source.bridge, cursors, NOW + 1000)
    expect(cursors.get(source.log().path)?.middle).toBeDefined()
    // 中段尚未扫完，尾窗只有 advance，不猜也不错用头部旧清单。
    expect(Object.hasOwn(snapshot.sessions[0]!, 'plan')).toBe(false)

    for (let i = 0; i < 24 && cursors.get(source.log().path)?.middle; i++) {
      snapshot = await pollMonitor(source.bridge, cursors, NOW + 1000 + i + 1)
    }
    expect(cursors.get(source.log().path)?.middle).toBeUndefined()
    expect(snapshot.sessions[0]?.plan).toEqual([
      { text: '中段一步', owner: 'claude', status: 'completed', doneAt: expect.any(Number) },
      { text: '中段二步', owner: 'codex', status: 'in_progress' },
    ])
    expect(snapshot.sessions[0]?.planAt).toBe(NOW + 300)
  })

  it('分批回扫在中段发现侧链标记后，清除尾窗里的临时清单', async () => {
    const block = paddingLine(100_000)
    const text = userLine('中段侧链', NOW)
      + block.repeat(5)
      + line({ type: 'system', timestamp: NOW + 100, isSidechain: true })
      + block.repeat(185)
      + updatePlanLine('p-tail', { items: [{ content: '尾窗清单', status: 'in_progress' }] }, NOW + 200)
    const source = createLogSource(text)
    const cursors = new Map<string, LogCursor>()

    let snapshot = await pollMonitor(source.bridge, cursors, NOW + 1000)
    for (let i = 0; i < 24 && cursors.get(source.log().path)?.middle; i++) {
      snapshot = await pollMonitor(source.bridge, cursors, NOW + 1000 + i + 1)
    }
    expect(snapshot.sessions[0]?.surface).toBe('subagent')
    expect(Object.hasOwn(snapshot.sessions[0]!, 'plan')).toBe(false)
    expect(Object.hasOwn(snapshot.sessions[0]!, 'planAt')).toBe(false)
  })

  it('跨过超过 4 MiB 的超长记录缺口后丢弃旧清单，缺口后重建的新清单才生效', async () => {
    const oldItems = [{ content: '缺口前步骤', status: 'in_progress' }]
    const newItems = [{ content: '缺口后一步', status: 'in_progress' }, { content: '缺口后二步', status: 'pending' }]
    const gap = paddingLine(4 * 1024 * 1024 + 64)

    // 中段缺口后只有 advance，不猜。
    const onlyAdvance = createLogSource(
      userLine('缺口测试', NOW)
      + paddingLine(320_000)
      + updatePlanLine('p1', { items: oldItems }, NOW + 100)
      + gap
      + paddingLine(MONITOR_READ_MAX)
      + updatePlanLine('p2', { advance: true }, NOW + 200),
    )
    const cursorsA = new Map<string, LogCursor>()
    let snapA = await pollMonitor(onlyAdvance.bridge, cursorsA, NOW + 1000)
    for (let i = 0; i < 24 && cursorsA.get(onlyAdvance.log().path)?.middle; i++) {
      snapA = await pollMonitor(onlyAdvance.bridge, cursorsA, NOW + 1000 + i + 1)
    }
    expect(Object.hasOwn(snapA.sessions[0]!, 'plan')).toBe(false)

    // 增量读取遇到缺口也丢弃旧清单，直到再次读到 items。
    const incremental = createLogSource(userLine('增量缺口', NOW) + updatePlanLine('p1', { items: oldItems }, NOW + 100))
    const cursorsB = new Map<string, LogCursor>()
    expect((await pollMonitor(incremental.bridge, cursorsB, NOW + 1000)).sessions[0]?.plan).toHaveLength(1)

    incremental.append(gap + updatePlanLine('p2', { advance: true }, NOW + 200))
    let snapB = await pollMonitor(incremental.bridge, cursorsB, NOW + 2000)
    for (let i = 0; i < 8 && cursorsB.get(incremental.log().path)!.offset < incremental.log().size; i++) {
      snapB = await pollMonitor(incremental.bridge, cursorsB, NOW + 2000 + i + 1)
    }
    expect(Object.hasOwn(snapB.sessions[0]!, 'plan')).toBe(false)

    incremental.append(updatePlanLine('p3', { items: newItems }, NOW + 300) + updatePlanLine('p4', { advance: true }, NOW + 400))
    const snapC = await pollMonitor(incremental.bridge, cursorsB, NOW + 3000)
    expect(snapC.sessions[0]?.plan).toEqual([
      { text: '缺口后一步', owner: 'claude', status: 'completed', doneAt: expect.any(Number) },
      { text: '缺口后二步', owner: 'claude', status: 'in_progress' },
    ])
    expect(snapC.sessions[0]?.planAt).toBe(NOW + 400)
  })
})
