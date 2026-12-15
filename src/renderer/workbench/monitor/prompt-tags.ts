import { classifyUserText } from '../vendor/agent-timeline/codex.mjs'

export const internalTagNames = 'scheduled-task|system-reminder|environment_context|permissions instructions|skills_instructions|turn_aborted'
const INTERNAL = new RegExp(String.raw`^\s*<(?:${internalTagNames})[\s>]`, 'iu')

// 这些包裹只描述显示格式。回合和派活分类仍读取日志原文。
export const antigravitySystemTags = new Set(['additional_metadata', 'user_settings_change', 'system_message'])
export const userRequest = { open: /<USER_REQUEST>/gu, close: /<\/USER_REQUEST>/gu }
export const pastedContent = /<(\/?)pasted_content(?:\s[^<>]*)?>/gu
export const questionReplyEnvelope = /^\s*<send_user_message_question_reply>([\s\S]*?)<\/send_user_message_question_reply>\s*$/u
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
