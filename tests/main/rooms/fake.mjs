import { appendFileSync, existsSync, readFileSync, rmSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { randomUUID } from 'node:crypto'

const [, , agent, ...args] = process.argv
const claude = agent === 'claude', codex = agent === 'codex'
let holding = false, change, afterWrite
let session = claude ? args.at(-1) : randomUUID(), turn, request, pending
const record = data => appendFileSync('记录', JSON.stringify({ agent, session, ...data }) + '\n')
const send = data => process.stdout.write(JSON.stringify(data) + '\n')
const reply = (id, result) => send({ jsonrpc: '2.0', id, result })
const event = (method, params) => send({ jsonrpc: '2.0', method, params })
const update = update => event('session/update', { sessionId: session, update })
record({ args, pid: process.pid, limit: process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW ?? process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE })
/** 会话文件被助手自己清掉或归档了。 */
const lost = existsSync('会话没了'), noSession = { claude: 'No conversation found with session ID: ', codex: 'no rollout found for thread id ', antigravity: 'Session not found: ' }[agent]
const refuse = (id, message) => send({ jsonrpc: '2.0', id, error: { code: -32600, message } })
if (claude && lost && args.includes('--resume')) {
  rmSync('会话没了')
  send({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: session, errors: [noSession + session] })
  process.exit(1)
}
function end(text, used = 42) {
  if (claude) {
    send({ type: 'stream_event', event: { delta: { type: 'text_delta', text } } })
    send({ type: 'assistant', message: { content: [{ type: 'text', text }], usage: { input_tokens: used } } })
    send({ type: 'result', subtype: 'success', result: text, modelUsage: { model: { contextWindow: 100 } } })
  } else if (codex) {
    event('item/agentMessage/delta', { itemId: 'a', delta: text })
    event('thread/tokenUsage/updated', { tokenUsage: { last: { totalTokens: used }, modelContextWindow: 100 } })
    event('turn/completed', { turn: { id: turn, status: 'completed' } })
  } else {
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
    update({ sessionUpdate: 'usage_update', used, size: 100 })
    reply(request, { stopReason: 'end_turn' })
  }
}
function permit(path, custom, description) {
  const input = custom ?? (path ? { file_path: path, content: '要写入的内容' } : { command: '执行这条命令' })
  const id = pending = randomUUID()
  if (claude) send({ type: 'control_request', request_id: id, request: { subtype: 'can_use_tool', tool_name: input.old_string ? 'Edit' : path ? 'Write' : 'Bash', input, description } })
  else if (codex) {
    const item = path ? { type: 'fileChange', id, changes: [{ path, diff: input.content, kind: { type: 'add' } }] }
      : { type: 'commandExecution', id, command: input.command }
    event('item/started', { item })
    send({ jsonrpc: '2.0', id, method: 'item/' + item.type + '/requestApproval', params: { itemId: id, turnId: turn, threadId: session, command: input.command } })
  } else send({ jsonrpc: '2.0', id, method: 'session/request_permission', params: { sessionId: session,
    toolCall: { kind: path ? 'edit' : 'execute', toolCallId: id, rawInput: input, locations: path ? [{ path }] : [] },
    options: [{ kind: 'allow_once', optionId: '通过' }, { kind: 'reject_once', optionId: '拒绝' }] } })
}
function delta(text, index) {
  if (claude) send({ type: 'stream_event', event: { index, delta: { type: 'text_delta', text } } })
  else if (codex) event('item/agentMessage/delta', { itemId: String(index), delta: text })
  else update({ sessionUpdate: 'agent_message_chunk', messageId: String(index), content: { type: 'text', text } })
}
function step(id = '工具') {
  if (claude) send({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: {}, id }] } })
  else if (codex) event('item/started', { item: { type: 'commandExecution', command: '读取', id } })
  else update({ sessionUpdate: 'tool_call', kind: 'read', title: '读取', toolCallId: id })
}
function act(text, steer) {
  const line = text.split('\n').at(-1)
  record({ line, text, steer })
  const loop = /互请(空转|改写|反复读|读新文件|失败|未完成|换种类) (\d+)/u.exec(line)
  if (loop) {
    const mode = loop[1], remaining = Number(loop[2])
    if (!remaining) return end('完成复审')
    if (codex && mode === '未完成') {
      event('item/completed', { item: { id: randomUUID(), type: 'commandExecution', status: 'interrupted', command: '检查' + remaining } })
    }
    if (claude && mode !== '空转' && mode !== '未完成') {
      const id = randomUUID(), file_path = ['读新文件', '失败'].includes(mode) ? '文件' + remaining : '同一文件'
      const name = mode === '改写' ? 'Edit' : mode === '换种类' && remaining === 6 ? 'Bash' : 'Read'
      send({ type: 'assistant', message: { content: [{ type: 'tool_use', name, input: name === 'Bash' ? { command: file_path } : { file_path }, id }] } })
      send({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: mode === '失败' }] } })
    }
    return end((claude ? '@乙' : '@甲') + ' 互请' + mode + ' ' + (remaining - 1))
  }
  if (line.includes('会话始终不存在')) {
    const message = noSession + session
    if (claude) return send({ type: 'result', is_error: true, errors: [message] })
    if (codex) return event('turn/completed', { turn: { id: turn, status: 'failed', error: { message } } })
    return refuse(request, message)
  }
  if (line.includes('限额样本 ')) {
    const result = line.split('限额样本 ')[1]
    const kind = line.includes('有类型') ? { error: 'rate_limit', status: 429 } : {}
    return send({ type: 'result', subtype: 'success', is_error: true, session_id: session, result, ...kind })
  }
  if (line.includes('长文点名')) {
    delta('依据'.repeat(150) + ' @乙 复核    ', 0)
    step('核对')
    if (line.includes('提问')) return end('```提问\n{"text":"确认吗","options":["同意改请","否"]}\n```')
    delta('@丙 看看', 1)
    send({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: '核对' }] } })
    if (line.includes('等恢复')) return send({ type: 'result', is_error: true, result: 'usage limit exceeded', resetsAt: 1900000000000 })
    return end('附上原文')
  }
  if (line.endsWith('同意改请')) return end('@丙 看看')
  if (line === '继续刚才没做完的' && readFileSync('记录', 'utf8').includes('恢复再查')) {
    step('再查')
    return end('不用了')
  }
  if (line.includes('否定报错')) return send({ type: 'result', is_error: true, result: 'not a quota error', resetsAt: Date.now() - 1000 })
  if (line.includes('过期提示') || line === '继续刚才没做完的' && readFileSync('记录', 'utf8').includes('过期提示')) return send({ type: 'result', is_error: true, result: 'usage limit exceeded', resetsAt: Date.now() - 1000 })
  if (line.includes('撤回点名')) {
    delta(line.includes('列表') ? '## 计划\n- @乙 看看\n\n再核对' : '我请 @乙 看看', 0)
    step()
    return end(line.includes('不再说话') ? '' : line.includes('改请') ? '@丙 请复核' : '不用了')
  }
  if (line.includes('留子进程')) {
    const child = spawn(process.execPath, ['-e', `
      process.on('SIGTERM', () => process.stdout.write('终止'))
      process.stdout.write('就绪')
      setInterval(() => {}, 1000)
    `], { stdio: ['ignore', 'pipe', 'ignore'] })
    child.stdout.on('data', chunk => record({ child: child.pid, signal: String(chunk) }))
    process.on('SIGTERM', () => record({ signal: '组长收到终止' }))
    return
  }
  if (line.includes('慢停')) {
    process.on('SIGTERM', () => setTimeout(() => { record({ exited: process.pid }); process.exit(0) }, 500))
    return
  }
  if (line.includes('排版')) {
    delta('我先', 0)
    delta('核对。', 0)
    step('查看')
    if (line.includes('只有过程')) return end('')
    if (line.includes('列表')) delta('需要改两项\n- 标题\n- 正文', 1)
    if (line.includes('点名')) delta('@乙 请复核', 2)
    if (line.includes('遮盖')) delta('密码是 abc123456789。', 3)
    delta('我再验证。', 4)
    step('验证')
    if (!line.includes('故障')) return end('核对通过。')
  }
  if (line.includes('分块')) {
    delta('第一', 0)
    delta('句', 0)
    delta('第二句', 1)
    step()
    delta('第三句', 1)
    if (line.includes('暂停')) return
    step()
    return end('```提问\n{"text":"确认吗","options":["是","否"]}\n```')
  }
  if (line.includes('故障')) {
    const message = line.includes('登录') ? 'unauthorized' : '读取失败' + '字'.repeat(350)
    if (claude) return send({ type: 'result', is_error: true, errors: [message], internal: '无关字段' })
    if (codex) return event('turn/completed', { turn: { id: turn, status: 'failed', error: { message, internal: '无关字段' } } })
    return send({ jsonrpc: '2.0', id: request, error: { message, data: '无关字段' } })
  }
  if (line.includes('跨会话审批') || line.includes('跨回合审批')) {
    event('item/agentMessage/delta', { threadId: '其他', itemId: '外部', delta: '不该显示' })
    pending = '跨会话'
    return send({ jsonrpc: '2.0', id: pending, method: 'item/commandExecution/requestApproval',
      params: { threadId: line.includes('跨回合') ? session : '其他', turnId: line.includes('跨回合') ? '其他' : turn, command: "/bin/zsh -lc 'echo 你好'", cwd: '/项目' } })
  }
  if (codex && text.includes('本轮联网')) {
    pending = randomUUID()
    return send({ jsonrpc: '2.0', id: pending, method: 'item/permissions/requestApproval',
      params: { threadId: session, turnId: turn, permissions: { network: { enabled: true } } } })
  }
  if (line.includes('单条命令')) {
    const command = line.split('单条命令 ')[1]
    return permit(undefined, !codex && !claude ? { CommandLine: command } : { command })
  }
  if (line.includes('转交写入')) return end('@乙 要写入 接力文件')
  if (line.includes('危险字符')) return permit(undefined, { command: '执行\u202E\n文件：假文件' })
  if (line.includes('改正文')) return permit('文件名', { file_path: '文件名', old_string: '之前', new_string: '以后' })
  if (line.includes('扩权')) {
    const id = pending = randomUUID()
    const root = line.includes('整目录')
    const fileSystem = line.includes('旧字段') ? { write: ['/tmp'] } : { entries: [{ access: 'write', path: '/tmp' }] }
    return send({ jsonrpc: '2.0', id, method: root ? 'item/fileChange/requestApproval' : 'item/permissions/requestApproval',
      params: { threadId: session, turnId: turn, ...(root ? { grantRoot: '/tmp' } : { permissions: { fileSystem } }) } })
  }
  if (line.includes('意外退出')) process.exit(1)
  if (line.includes('等插话')) return text.includes('做过的不要重做') ? end('已核对') : undefined
  if (line.includes('延迟')) return setTimeout(() => end('延迟完成 @乙'), 350)
  if (line.includes('三棒') && claude) return end('> @丙\n```js\n@丙\n```\n@甲 @所有人 @乙 @乙 第二棒')
  if (line.includes('第二棒') && codex) return end('@丙 第三棒')
  if (line === '查：结果为十元' && readFileSync('记录', 'utf8').includes('反复派调研')) return end('@查 再查单价')
  if (line.includes('派调研')) return end('上下文机密\n@查 这个产品多少钱？')
  if (line.includes('敏感事项')) return end('```事项\n{"add":[{"title":"密码是 abc12345","detail":"密码是 abc12345","state":"need","owner":"me"}]}\n```\n```提问\n{"text":"密码是 abc12345","options":["密码是 abc12345"]}\n```')
  if (line.includes('记事项')) return end('已记\n```事项\n{"add":[{"title":"做事","detail":"说明","state":"need","owner":"me"}]}\n```\n```提问\n{"text":"要做吗","options":["好","不用"]}\n```')
  if (line.includes('坏块')) return end('```提问\n{"bad":0}\n```')
  if (line.includes('改事项')) return end('```事项\n{"set":[{"id":"' + line.split(' ').at(-1) + '","state":"done"}]}\n```')
  if (line.includes('长接力') && claude) {
    const size = Number(line.split(' ').at(-1)) || 25000
    return end('开头' + '长'.repeat(size - '开头\n@乙 核对结尾'.length) + '\n@乙 核对结尾')
  }
  if (line.startsWith('附件：') && line.endsWith('全文.txt')) {
    const path = line.slice(3)
    return permit(undefined, { command: 'cat "' + path + '"' })
  }
  if (line.includes('读文件')) {
    const id = pending = randomUUID(), file_path = line.split(' ').at(-1)
    if (claude) return send({ type: 'control_request', request_id: id, request: { subtype: 'can_use_tool', tool_name: 'Read', input: { file_path } } })
    return send({ jsonrpc: '2.0', id, method: 'session/request_permission', params: { sessionId: session,
      toolCall: { kind: 'read', toolCallId: id, rawInput: { AbsolutePath: file_path } },
      options: [{ kind: 'allow_once', optionId: '通过' }, { kind: 'reject_once', optionId: '拒绝' }] } })
  }
  if (line.includes('长依据')) return permit(undefined, { command: '长'.repeat(25000) })
  if (codex && line.includes('只读正文')) {
    const item = { id: randomUUID(), type: 'commandExecution', command: 'cat 正文', status: 'completed' }
    event('item/started', { item })
    event('item/completed', { item })
    return end('已读')
  }
  if (line.includes('实际改动') || text.includes('请修好这次核对发现的问题')) {
    afterWrite = line.split('实际改动后')[1]
    change = text.includes('请修好这次核对发现的问题') ? '修复' : line.includes('再请乙') ? '接力' : '初稿'
    return permit('正文')
  }
  if (line.includes('附带用途')) return permit(undefined, undefined, '查看清单\n逐条核对')
  if (line.includes('要命令')) return permit()
  if (line.endsWith('要写入 守住')) { holding = true; return permit('守住') }
  if (line.includes('要写入')) return permit(line.split(' ').at(-1))
  if (line.includes('无时间')) return send({ type: 'result', is_error: true, result: 'usage limit exceeded' })
  if (line.includes('额度') || text === '继续刚才没做完的' && existsSync('额度')) {
    const { until, count } = JSON.parse(readFileSync('额度', 'utf8'))
    const sent = readFileSync('记录', 'utf8').split('\n').filter(l => l.includes('"line":')).length
    if (sent <= count) {
      const resetsAt = until || Date.now() + 100
      if (claude && line.includes('报错')) return send({ type: 'result', is_error: true, result: 'usage limit exceeded', resetsAt })
      if (claude) return send({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt } })
      if (codex) {
        event('account/rateLimits/updated', { rateLimits: { primary: { usedPercent: 100, resetsAt } } })
        return event('turn/completed', { turn: { id: turn, status: 'failed', error: { codexErrorInfo: 'usageLimitExceeded' } } })
      }
      if (line.includes('提示')) return delta('⚠ quota reached', 0)
      if (line.includes('思考')) update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '检查' } })
      else if (line.includes('计划')) update({ sessionUpdate: 'plan', entries: [{ content: '核对' }] })
      else update({ sessionUpdate: 'usage_update', used: 42, size: 100 })
      return send({ jsonrpc: '2.0', id: request, error: { code: -1, message: 'quota reached', data: { resetsAt } } })
    }
  }
  if (line.includes('回执前占比下降')) update({ sessionUpdate: 'usage_update', used: 41, size: 100 })
  end(steer ? '已插话' : '已完成', line.includes('占比上升') ? 43 : line.includes('回执后占比下降') ? 41 : 42)
}
const refusing = text => text.includes('额度拒收') && !readFileSync('记录', 'utf8').includes('"line":')
for await (const line of createInterface({ input: process.stdin })) {
  const p = JSON.parse(line), { id, method, params } = p
  record({ packet: p })
  if (pending && (p.response?.request_id === pending || id === pending)) {
    pending = undefined
    const allow = claude ? p.response.response.behavior === 'allow' : codex ? p.result.decision === 'accept' || p.result.permissions?.network?.enabled : p.result.outcome.optionId === '通过'
    if (allow && holding) { record({ holding }); continue }
    if (change && allow) {
      appendFileSync('正文', change)
      const handoff = change === '接力'
      change = undefined
      if (afterWrite === '等拍板') end('```提问\n{"text":"继续吗","options":["好","不用"]}\n```')
      else if (afterWrite === '等额度') send({ type: 'result', is_error: true, result: 'usage limit exceeded', resetsAt: Date.now() + 120000 })
      else if (afterWrite === '出错') send({ type: 'result', is_error: true, result: '读取失败' })
      else if (afterWrite !== '停下') end(handoff ? '@乙 只读正文' : '做完了')
    } else end(allow ? '已允许' : '已拒绝')
    if (id === '跨会话') send({ jsonrpc: '2.0', id: '空闲', method: 'item/commandExecution/requestApproval',
      params: { threadId: '其他', command: '空闲时请求' } })
  } else if (p.type === 'user' && p.message.content.endsWith('迟到插话')) {
    record({ text: p.message.content })
    setTimeout(() => {
      end('主任务完成')
      send({ ...p, isReplay: true })
      end('迟到的结果 @乙')
    }, 300)
  } else if (p.type === 'user' && request && p.message.content.includes('排在后面')) {
    // 真的 Claude 正在说话时收到插话，这一段说完才回执，接着做下一段。
    end('第一段说完')
    setTimeout(() => { send({ ...p, isReplay: true }); end('第二段说完') }, 50)
  } else if (p.type === 'user') {
    if (args.includes('--replay-user-messages') && !refusing(p.message.content) &&
      (!p.message.content.includes('未回执') || p.message.content.includes('做过的不要重做'))) send({ ...p, isReplay: true })
    if (p.message.content.includes('未回执')) {
      record({ text: p.message.content })
      if (p.message.content.endsWith('先结束')) end('原任务完成')
      if (p.message.content.endsWith('断开')) process.exit(1)
      if (p.message.content.includes('做过的不要重做')) end('已恢复')
      continue
    }
    act(p.message.content, !!request)
    request = p.message.content.includes('等插话')
  } else if (method === 'initialize') reply(id, { protocolVersion: 1 })
  else if (lost && (method === 'thread/resume' || method === 'session/load')) {
    rmSync('会话没了')
    refuse(id, noSession + (params.threadId ?? params.sessionId))
  } else if (method === 'thread/resume' && existsSync('归档了')) refuse(id, `session ${params.threadId} is archived. Run codex unarchive ${params.threadId} to unarchive it first.`)
  else if (method === 'thread/unarchive') {
    rmSync('归档了')
    reply(id, {})
  } else if (method === 'thread/start' || method === 'thread/resume') {
    session = params.threadId || session
    reply(id, { thread: { id: session }, sandbox: { networkAccess: params.model === '拒绝禁网', type: params.sandbox === 'read-only' && params.model !== '拒绝只读' ? 'readOnly' : 'workspaceWrite' }, approvalPolicy: params.model === '拒绝按需审批' ? 'untrusted' : params.approvalPolicy, approvalsReviewer: params.approvalsReviewer })
  } else if (method === 'session/new' || method === 'session/load') {
    session = params.sessionId || session
    if (params.sessionId) update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '历史重放' } })
    reply(id, { sessionId: session, configOptions: [{ id: 'mode', currentValue: 'auto' }] })
  } else if (method === 'session/set_config_option') {
    reply(id, { configOptions: [{ id: params.configId, currentValue: params.value }] })
  } else if (method === 'turn/start') {
    turn = randomUUID()
    if (refusing(params.input[0].text)) {
      record({ line: params.input[0].text.split('\n').at(-1), text: params.input[0].text })
      event('thread/tokenUsage/updated', { tokenUsage: { last: { totalTokens: 42 }, modelContextWindow: 100 } })
      send({ jsonrpc: '2.0', id, error: { message: 'quota reached' } })
      continue
    }
    if (params.input[0].text.includes('未回执') && !params.input[0].text.includes('做过的不要重做')) { record({ text: params.input[0].text }); continue }
    reply(id, { turn: { id: turn } })
    act(params.input[0].text, false)
  } else if (method === 'turn/steer') {
    if (params.expectedTurnId !== turn) throw new Error('插错话了')
    if (params.input[0].text.includes('插话未回执')) {
      const text = params.input[0].text
      record({ text })
      if (text.endsWith('先结束')) end('原任务完成')
      if (text.endsWith('断开')) process.exit(1)
      if (text.endsWith('错号')) { reply(id, { turnId: '别的回合' }); end('原任务完成') }
      continue
    }
    if (params.input[0].text.includes('拒绝插话')) {
      process.stdout.write([
        { jsonrpc: '2.0', id, error: { message: '无法插话' } },
        { jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { itemId: 'a', delta: '原任务完成' } },
        { jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: turn, status: 'completed' } } },
      ].map(row => JSON.stringify(row) + '\n').join(''))
      continue
    }
    reply(id, { turnId: turn })
    act(params.input[0].text, true)
  } else if (method === 'session/prompt') {
    request = id
    act(params.prompt[0].text, false)
  } else if (method === 'thread/compact/start') {
    reply(id, {})
    turn = randomUUID()
    event('turn/completed', { turn: { id: turn, status: 'completed' } })
  }
}
