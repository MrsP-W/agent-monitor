import { classifyUserText } from '../vendor/agent-timeline/codex.mjs'

// 回合、待答和派活沿用原来的前缀分类。新增的 Codex 上下文只在显示时按完整块识别。
const environment = 'environment_context'
const permissions = 'permissions'
const sharedContext = [environment, permissions + ' instructions', 'skills_instructions', 'turn_aborted']
export const internalTagNames = ['scheduled-task', 'system-reminder', ...sharedContext].join('|')
const INTERNAL = new RegExp(String.raw`^\s*<(?:${internalTagNames})[\s>]`, 'iu')

export function isContextDump(text: string): boolean {
  const head = text.trimStart().slice(0, 64).toLowerCase()
  return head.startsWith('<' + environment) || head.startsWith('<' + permissions) || head.startsWith('# agents.md')
}

export const codexContextTags = new Set([...sharedContext, 'command_sessions', 'tools', 'multi_agent_mode',
  'multi_agent_role', 'codex_internal_context', 'app-context', 'app_specific_instructions', 'model_instructions', 'recommended_plugins'])
export const codexContextPrefix = new RegExp(String.raw`^\s*<(?:${[...codexContextTags].join('|')})[\s>]`, 'iu')

// 这些包裹只描述显示格式。回合和派活分类仍读取日志原文。
export const antigravitySystemTags = new Set(['additional_metadata', 'user_settings_change', 'system_message'])
export const userRequest = { open: /<USER_REQUEST>/gu, close: /<\/USER_REQUEST>/gu }
export const pastedContent = /<(\/?)pasted_content(?:\s[^<>]*)?>/gu
export const questionReplyTag = 'send_user_message_question_reply'
const questionReplyEnvelope = new RegExp(String.raw`^\s*<${questionReplyTag}>([\s\S]*?)</${questionReplyTag}>\s*$`, 'u')

/** 空数组也表示收到回执。能否读出答案只影响显示。 */
export function questionReply(text: string): unknown[] | undefined {
  const match = questionReplyEnvelope.exec(text)
  if (!match) return
  try {
    const items: unknown = JSON.parse(match[1]!)
    return Array.isArray(items) ? items : []
  } catch { return [] }
}

export const codexNotifications = new Set(['heartbeat', 'external_codex_apps_open_page'])
export const openPagePayload = /^\s*<external_codex_apps_open_page>\s*[[{]/u
export const codexReplyTags = new Set(['oai-mem-citation', 'heartbeat'])
export const heartbeatMessageTag = /<(\/?)message>/gu
export const codexDirective = /^ {0,3}::([\p{L}\w-]+)\{((?:[^{}'"\r\n]|"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*')*)\}[ \t]*/gmu

export function isInternal(text: string): boolean {
  return INTERNAL.test(text)
}

export function hiddenCodexPrompt(text: string): boolean {
  return isInternal(text) || classifyUserText(text, { isMeta: false }).kind !== 'prompt'
}
