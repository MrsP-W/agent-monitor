import type { MonitorAgent } from '../../src/renderer/workbench/monitor/model.ts'

export const bookmarkFile = 'moon-bookmark.png'
export const longQuestion = `BOOK-TOUR01 已完成「月亮图书馆的奇妙夜游 (moonLibrary)」路线图、书架索引和纪念书签 (${bookmarkFile})`
export const longRequest = `<USER_REQUEST>\n${longQuestion}\n</USER_REQUEST>`

export const agQuestion = '请列出月亮图书馆的示例书目'
const metadata = '<ADDITIONAL_METADATA>当前时间为 10:00。</ADDITIONAL_METADATA>'
const settings = '<USER_SETTINGS_CHANGE>用户更改了模型。</USER_SETTINGS_CHANGE>'
export const agRequest = `<USER_REQUEST>\n${agQuestion}\n</USER_REQUEST>\n${metadata}\n${settings}`

const question = '希望每周何时收到示例读书周报？'
const answer = '每周一 10:00，整理上周的读书笔记（推荐）'
export const choiceReply = '<send_user_message_question_reply>\n' + JSON.stringify([
  { questionItemId: JSON.stringify(['request_user_input_async', '时间', 0]), question, answer },
  { questionItemId: JSON.stringify(['request_user_input_async', '时间', 1]), question: '需要附上示例书单吗？', answer: '需要' },
]) + '\n</send_user_message_question_reply>\n'
const choices = `${question} → ${answer}\n需要附上示例书单吗？ → 需要`
const nestedMetadata = '<ADDITIONAL_METADATA>/plan is a [Slash Command]:\n<PLAN>目录</PLAN>\n<SYSTEM_MESSAGE>消息</SYSTEM_MESSAGE>\n<system-reminder>提醒</system-reminder></ADDITIONAL_METADATA>'
const prefixedHeartbeat = '<system-reminder>时间已同步</system-reminder>\n<heartbeat>汇总</heartbeat>'
const reminder = '<system-reminder>时间已同步</system-reminder>'
const heartbeat = '<heartbeat>汇总</heartbeat>'
const opened = '<external_codex_apps_open_page>{"page":"概览"}</external_codex_apps_open_page>'

export const agUser = (content: string) => ({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content })
export const codexUser = (text: string) => ({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } })
export const codexAssistant = (text: string) => ({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] } })
export const codexReplyMarkup = {
  citation: '<oai-mem-citation>\n<citation_entries>\nMEMORY.md:28-36|note=[书目格式]\n</citation_entries>\n<rollout_ids>\n示例编号\n</rollout_ids>\n</oai-mem-citation>',
  receipt: '<heartbeat>\n  <automation_id>demo-reading-weekly</automation_id>\n  <decision>NOTIFY</decision>\n  <message>示例读书周报已生成，本次状态为 PARTIAL。</message>\n</heartbeat>',
  inbox: '::inbox-item{title="示例书单已整理" summary="还有两本童话没有读书笔记"}',
  browser: '::browser-complete{title="Encountered browser connection timeouts"}',
}
const claudeUser = (text: string) => ({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } })
export const emptyReceipt = '<heartbeat>\n  <automation_id>demo-reading-weekly</automation_id>\n  <message> \n </message>\n</heartbeat>'
const reportDirective = '::report{title="查看报告" path="/demo/file.csv"}'

type Sample = {
  agent: MonitorAgent
  name: string
  row: object
  body?: string
  prompt?: string
  pastedLiteral?: string
  title?: string
  note?: '系统提示' | '自动通知' | '记忆引用' | '定时任务回执'
  detail?: string
  assistant?: boolean
}

export const wrapperSamples: Sample[] = [
  ...['\n```text\n未闭合的围栏', '日志中有一个 `'].map(content => {
    const detail = `<ADDITIONAL_METADATA>${content}</ADDITIONAL_METADATA>`
    return { agent: 'antigravity' as const, name: '元数据反引号不越过闭合标签 ' + content.trim(),
      row: agUser(`<USER_REQUEST>\n${agQuestion}\n</USER_REQUEST>\n${detail}${settings}`),
      body: agQuestion, note: '系统提示' as const, detail: detail + '\n\n' + settings }
  }),
  { agent: 'antigravity', name: '提问、时间和模型变更', row: agUser(agRequest),
    body: agQuestion, note: '系统提示', detail: metadata + '\n\n' + settings },
  { agent: 'antigravity', name: '单独的提问', row: agUser('<USER_REQUEST>帮我查一下</USER_REQUEST>'), body: '帮我查一下' },
  { agent: 'antigravity', name: '元数据嵌套计划、消息和提醒', row: agUser(`<USER_REQUEST>${agQuestion}</USER_REQUEST>\n${nestedMetadata}`),
    body: agQuestion, note: '系统提示', detail: nestedMetadata },
  { agent: 'antigravity', name: '同一行紧接三个系统块', row: agUser(`<USER_REQUEST>${agQuestion}</USER_REQUEST>${metadata}${settings}${metadata}`),
    body: agQuestion, note: '系统提示', detail: [metadata, settings, metadata].join('\n\n') },
  { agent: 'antigravity', name: '系统来源', row: { source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: '<SYSTEM_MESSAGE>系统消息</SYSTEM_MESSAGE>' } },
  { agent: 'antigravity', name: '用户记录中的系统消息', row: agUser('<SYSTEM_MESSAGE>系统消息</SYSTEM_MESSAGE>'), note: '系统提示' },
  { agent: 'antigravity', name: '模型记录中的计划', row: { source: 'MODEL', type: 'PLANNER_RESPONSE', content: '<PLAN>整理目录</PLAN>' }, note: '系统提示', assistant: true },
  { agent: 'codex', name: '桌面选择题的两项回答', row: codexUser(choiceReply), body: choices, title: '希望每周何时收到示例读书周报' },
  { agent: 'codex', name: '回复中段与末尾的记忆引用', assistant: true,
    row: codexAssistant('先核对。' + codexReplyMarkup.citation + '再汇总。\n' + codexReplyMarkup.citation),
    body: '先核对。再汇总。', note: '记忆引用', detail: [codexReplyMarkup.citation, codexReplyMarkup.citation].join('\n\n') },
  { agent: 'codex', name: '回复中间的定时任务回执', assistant: true,
    row: codexAssistant('已完成检查。\n' + codexReplyMarkup.receipt + '\n详见上周笔记。'),
    body: '已完成检查。\n\n示例读书周报已生成，本次状态为 PARTIAL。\n\n详见上周笔记。' },
  { agent: 'codex', name: '空回执可展开查看整段原文', assistant: true, row: codexAssistant(emptyReceipt),
    note: '定时任务回执', detail: emptyReceipt },
  { agent: 'codex', name: '回执正文的指令和记忆引用', assistant: true,
    row: codexAssistant('<heartbeat><message>' + codexReplyMarkup.browser + '\n' + codexReplyMarkup.citation +
      '\n' + codexReplyMarkup.inbox + '</message></heartbeat>'),
    body: 'Encountered browser connection timeouts\n\n示例书单已整理 — 还有两本童话没有读书笔记',
    note: '记忆引用', detail: codexReplyMarkup.citation },
  { agent: 'codex', name: '收件箱指令', assistant: true, row: codexAssistant('已记录。\n' + codexReplyMarkup.inbox),
    body: '已记录。\n\n示例书单已整理 — 还有两本童话没有读书笔记' },
  { agent: 'codex', name: '浏览器完成指令', assistant: true, row: codexAssistant(codexReplyMarkup.browser),
    body: 'Encountered browser connection timeouts' },
  { agent: 'codex', name: '只有标题的收件箱指令和未知指令', assistant: true,
    row: codexAssistant('::inbox-item{title="已核对"}\n' + reportDirective),
    body: '已核对\n\n' + reportDirective },
  { agent: 'codex', name: '浏览器指令只有摘要', assistant: true,
    row: codexAssistant('::browser-complete{summary="已送达"}'), body: '已送达' },
  ...[',', ''].map(separator => ({
    agent: 'codex' as const, name: '收件箱属性分隔 ' + JSON.stringify(separator), assistant: true,
    row: codexAssistant('::inbox-item{title="核对"' + separator + 'summary="完成"}'), body: '核对 — 完成',
  })),
  { agent: 'codex', name: '带引号和伪属性名的指令', assistant: true,
    row: codexAssistant('::inbox-item{path=\'title="伪标题"\' "summary=\'伪摘要\'" title="核对 \\"书名\\""}'),
    body: '核对 "书名"' },
  { agent: 'codex', name: '托盘日志只有题号和回答', row: codexUser('<send_user_message_question_reply>' +
    JSON.stringify([{ questionItemId: JSON.stringify(['request_user_input_async', 'ask', 0]), answer: '甲' }]) +
    '</send_user_message_question_reply>'), body: '甲' },
  { agent: 'codex', name: '有题目和无题目的多选回答', row: codexUser('<send_user_message_question_reply>' +
    JSON.stringify([{ question: '选哪些', answer: ['甲', '乙'] }, { answer: ['丙', '丁'] }]) +
    '</send_user_message_question_reply>'), body: '选哪些 → 甲、乙\n丙、丁', title: '选哪些 → 甲、乙' },
  { agent: 'codex', name: '无法取出回答时显示内文', row: codexUser('<send_user_message_question_reply>[{}]</send_user_message_question_reply>'), body: '[{}]' },
  { agent: 'codex', name: '旧式提问包裹', row: { type: 'event_msg', payload: { type: 'user_message', message: agRequest } },
    body: agQuestion, note: '系统提示' },
  { agent: 'codex', name: '损坏的回答', row: codexUser('<send_user_message_question_reply>\n[尚未写完\n</send_user_message_question_reply>'), body: '[尚未写完' },
  { agent: 'codex', name: '定时任务唤醒', row: codexUser('<heartbeat>\n  <automation_id>demo-reading-weekly</automation_id>\n  <current_time_iso>10:00</current_time_iso>\n  <instructions>生成示例读书周报</instructions>\n</heartbeat>'), note: '自动通知' },
  { agent: 'codex', name: '带系统提醒的定时任务唤醒', row: codexUser(prefixedHeartbeat), note: '自动通知', detail: prefixedHeartbeat },
  { agent: 'codex', name: '唤醒后紧接系统提醒', row: codexUser(heartbeat + reminder), note: '自动通知', detail: heartbeat + reminder },
  { agent: 'codex', name: '打开页面后同一行紧接系统提醒', row: codexUser(opened + reminder), note: '自动通知', detail: opened + reminder },
  { agent: 'codex', name: '打开页面前后都有系统提醒', row: codexUser([reminder, opened, reminder].join('\n')),
    note: '自动通知', detail: [reminder, opened, reminder].join('\n') },
  { agent: 'codex', name: '打开页面事件', row: codexUser('<external_codex_apps_open_page>{"page":"概览"}'), note: '自动通知' },
  { agent: 'codex', name: '有结束标签的打开页面事件', row: codexUser('<external_codex_apps_open_page>{"page":"概览"}</external_codex_apps_open_page>'), note: '自动通知' },
  { agent: 'codex', name: '环境上下文', row: codexUser('<environment_context>\n<cwd>/demo</cwd>\n</environment_context>') },
  { agent: 'codex', name: '项目指令', row: codexUser('# AGENTS.md instructions for /demo\n项目指令') },
  { agent: 'claude', name: '粘贴内容', row: claudeUser('<pasted_content>\n粘贴的原文\n</pasted_content>'), body: '粘贴的原文' },
  { agent: 'claude', name: '先贴日志再提问', row: { type: 'user', message: { role: 'user',
    content: '\n\n<pasted_content id="1">\n日志第一行\n日志第二行\n</pasted_content>\n\n请把这两行整理成读书笔记' } },
    body: '日志第一行\n日志第二行\n\n请把这两行整理成读书笔记', prompt: '请把这两行整理成读书笔记' },
  { agent: 'claude', name: '提问在两个粘贴块之间', row: claudeUser(
    '<pasted_content id="1">甲日志</pasted_content>\n\n请比较差异\n\n<pasted_content id="2">乙日志</pasted_content>'),
    body: '甲日志\n\n请比较差异\n\n乙日志', prompt: '请比较差异' },
  { agent: 'claude', name: '提问后粘贴', row: claudeUser('请看错误行\n\n<pasted_content>错误详情</pasted_content>'),
    body: '请看错误行\n\n错误详情', prompt: '请看错误行' },
  { agent: 'claude', name: '粘贴在两句说明之间', row: claudeUser('先看日志\n<pasted_content>日志内容</pasted_content>\n再查原因'),
    body: '先看日志\n日志内容\n再查原因', prompt: '先看日志\n再查原因', title: '先看日志' },
  ...['<command-name>/help</command-name>', '<command-name>/help', '<system-reminder><heartbeat>示例</heartbeat></system-reminder>'].map(pastedLiteral => ({
    agent: 'claude' as const, name: '粘贴内保留标签原文 ' + pastedLiteral,
    row: claudeUser(`<pasted_content id="1">\n${pastedLiteral}\n</pasted_content>\n\n请解释日志`),
    body: pastedLiteral + '\n\n请解释日志', prompt: '请解释日志', pastedLiteral,
  })),
  { agent: 'claude', name: '只有粘贴前缀', row: claudeUser('<pasted_content>粘贴的原文'), body: '粘贴的原文' },
  { agent: 'claude', name: '带编号的粘贴内容', row: claudeUser('\n<pasted_content id="p1">粘贴的原文</pasted_content id="p1">'), body: '粘贴的原文' },
  { agent: 'claude', name: '产物上下文', row: claudeUser('<artifact-view-context artifact="示例">打开产物</artifact-view-context>'), note: '系统提示' },
  { agent: 'claude', name: '产物上下文引用粘贴标签后还有真人粘贴', row: claudeUser(
    '<artifact-view-context>示例 <pasted_content>引用</pasted_content></artifact-view-context>\n<pasted_content>实际内容</pasted_content>'),
    body: '实际内容', note: '系统提示' },
  { agent: 'claude', name: '本地命令提示', row: claudeUser('<local-command-caveat>本地命令</local-command-caveat>') },
  { agent: 'claude', name: '命令名称', row: claudeUser('<command-name>/help</command-name>') },
  { agent: 'claude', name: '自动续接通知', row: { ...claudeUser('<ci-monitor-event>检查已结束'), turnOrigin: 'auto_continuation' }, note: '自动通知' },
]
