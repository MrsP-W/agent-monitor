import { expect, it } from 'vitest'
import { trimRecord } from '../../src/renderer/workbench/vendor/agent-timeline/claude.mjs'

it.each([
  ['一段文字', '再加一条'],
  ['一组内容块', [{ type: 'text', text: '再加一条' }, { type: 'image', source: {} }]],
])('干活途中插的话记成%s，都能在对话里看到', (_, prompt) => {
  expect(trimRecord({ type: 'attachment', uuid: 'a', attachment: { type: 'queued_command', prompt } })).toMatchObject({ prompt: '再加一条' })
})
