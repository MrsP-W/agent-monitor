/** 将 Codex、Antigravity 和 Claude Code 日志解析为会话，再次轮询时只读新增字节。 */
import { describe, expect, it, vi } from 'vitest'
import type { ChatTask } from '../../src/shared/chat.ts'
import type { MonitorSnapshot, MonitorBridge, MonitorLog } from '../../src/renderer/workbench/monitor/model.ts'
import { MONITOR_READ_MAX } from '../../src/renderer/workbench/monitor/model.ts'
import { createDraft as createLogDraft, deleteOldestKey, ingestLines, publishDrafts, quotaSampleTime } from '../../src/renderer/workbench/monitor/parse.ts'
import { readWindowLines, splitChunk } from '../../src/renderer/workbench/monitor/tail.ts'
import { logUsage, pollMonitor, type LogCursor } from '../../src/renderer/workbench/monitor/poll.ts'
import { startMonitor } from '../../src/renderer/workbench/start-monitor.ts'
import { longQuestion, longRequest } from '../fixtures/conversation-wrappers.ts'

const NOW = Date.parse('2026-11-28T04:10:00.000Z')
const PARENT = '00000000-0000-4000-8000-0000000000aa'
const CHILD = '00000000-0000-4000-8000-0000000000bb'

function line(value: unknown): string {
  return `${JSON.stringify(value)}\n`
}

function listed(log: Pick<MonitorLog, 'path' | 'product'>, size: number, stamp = String(size)): MonitorLog {
  return { ...log, size, stamp, identity: log.path }
}

function createDraft(log: Pick<MonitorLog, 'path' | 'product'>) {
  return createLogDraft(listed(log, 0))
}

it('leaves empty caches empty and reports no observation time for an absent first quota window', () => {
  const keys = new Set<string>()
  const values = new Map<string, number>()
  deleteOldestKey(keys)
  deleteOldestKey(values)
  expect(keys.size).toBe(0)
  expect(values.size).toBe(0)
  expect(quotaSampleTime(undefined)).toBeUndefined()
  expect(quotaSampleTime([])).toBeUndefined()
  expect(quotaSampleTime(Array(1))).toBeUndefined()
})

describe('splitChunk', () => {
  it('keeps an unfinished last line for the next read', () => {
    const text = `${line({ type: 'session_meta' })}{"type":"event_msg"`
    const split = splitChunk(text, Buffer.from(text), text.length, text.length + 1)
    expect(split.complete.endsWith('\n')).toBe(true)
    expect(split.advance).toBeLessThan(text.length)
    const remaining = `${text.slice(split.advance)},"payload":{}}\n`
    const rest = splitChunk(remaining, Buffer.from(remaining), remaining.length, remaining.length)
    expect(rest.complete).toContain('event_msg')
  })

  it('skips a fragment only when the line exceeds the read window', () => {
    const fragment = 'x'.repeat(MONITOR_READ_MAX)
    expect(splitChunk(fragment, Buffer.from(fragment), fragment.length, fragment.length)).toMatchObject({ complete: '', advance: 0 })
    expect(splitChunk(fragment, Buffer.from(fragment), fragment.length, fragment.length + 1)).toMatchObject({ complete: '', advance: fragment.length })
    expect(splitChunk('{"partial"', Buffer.from('{"partial"'), 10, fragment.length + 1)).toMatchObject({ complete: '', advance: 0 })
  })
})

it('keeps incomplete EOF records and allows immutable snapshots across incremental chunks', () => {
  const partial = '{"type":"event_msg","payload":'
  expect(splitChunk(partial, Buffer.from(partial), partial.length, partial.length)).toMatchObject({ complete: '', advance: 0 })
  const complete = '{"type":"event_msg","payload":{}}'
  expect(splitChunk(complete, Buffer.from(complete), complete.length, complete.length)).toMatchObject({ complete, advance: complete.length })
  const draft = createDraft({ path: '/tmp/incremental.jsonl', product: 'codex' })
  ingestLines(draft, line({ timestamp: NOW, type: 'event_msg', payload: { type: 'exec_command_end', command: 'one', exit_code: 0 } }), NOW)
  const first = publishDrafts([draft], NOW)
  Object.freeze(first.sessions[0]!.steps)
  const oldSteps = [...first.sessions[0]!.steps]
  ingestLines(draft, line({ timestamp: NOW + 1, type: 'event_msg', payload: { type: 'exec_command_end', command: 'two', exit_code: 0 } }), NOW + 1)
  const second = publishDrafts([draft], NOW + 1)
  expect(first.sessions[0]!.steps).toEqual(oldSteps)
  expect(second.sessions[0]!.steps).toHaveLength(2)
  expect(new Set(second.sessions[0]!.steps.map(step => step.id)).size).toBe(2)
})

it('links a Claude agent transcript to its parent session from the discovered directory', () => {
  const parentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const parent = createDraft({ path: `/tmp/project/${parentId}.jsonl`, product: 'claude' })
  const child = createDraft({ path: `/tmp/project/${parentId}/subagents/agent-a123.jsonl`, product: 'claude' })
  const worker = createDraft({ path: `/tmp/project/${parentId}/subagents/workflows/wf_1/agent-b456.jsonl`, product: 'claude' })
  ingestLines(worker, line({ type: 'user', timestamp: NOW, message: { role: 'user', content: '工作流里的子任务' } }), NOW)
  ingestLines(parent, line({ type: 'user', timestamp: NOW, message: { role: 'user', content: '父任务' } }), NOW)
  ingestLines(child, line({ type: 'user', timestamp: NOW, message: { role: 'user', content: '子任务' } }), NOW)
  const view = publishDrafts([parent, child, worker], NOW)
  for (const { id } of [child, worker]) {
    expect(view.sessions.find(item => item.id === id)?.parentId).toBe(parent.id)
    expect(view.sessions.find(item => item.id === id)?.surface).toBe('subagent')
  }
})

describe('Codex and Antigravity folds', () => {
  it('nests a Codex subagent and keeps the first session_meta', () => {
    const parent = createDraft({ path: `/tmp/rollout-2026-11-28T12-01-00-${PARENT}.jsonl`, product: 'codex' })
    ingestLines(parent, [
      line({ timestamp: '2026-11-28T04:01:00.000Z', type: 'session_meta', payload: { id: PARENT, cwd: '/Projects/demo-app', originator: 'Codex Desktop', source: 'vscode' } }),
      line({ timestamp: '2026-11-28T04:01:05.000Z', type: 'session_meta', payload: { id: 'parent-replay', cwd: '/elsewhere' } }),
      line({ timestamp: '2026-11-28T04:01:06.000Z', type: 'event_msg', payload: { type: 'user_message', message: '为 demo-app 补充单元测试' } }),
      line({ timestamp: '2026-11-28T04:01:20.000Z', type: 'event_msg', payload: { type: 'exec_command_end', command: ['cat', 'README.md'], exit_code: 0 } }),
      line({ timestamp: '2026-11-28T04:01:30.000Z', type: 'event_msg', payload: { type: 'patch_apply_end', changes: { 'src/cli.ts': { type: 'update' } } } }),
      line({ timestamp: '2026-11-28T04:02:00.000Z', type: 'response_item', payload: { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ command: 'ls src/sync' }) } }),
    ].join(''), NOW)
    const child = createDraft({ path: `/tmp/rollout-2026-11-28T12-02-00-${CHILD}.jsonl`, product: 'codex' })
    ingestLines(child, line({
      type: 'session_meta',
      payload: { id: CHILD, cwd: '/Projects/demo-app', originator: 'Codex Desktop', source: { subagent: { thread_spawn: { parent_thread_id: PARENT, depth: 1 } } } },
    }), NOW)
    const view = publishDrafts([parent, child], NOW)
    expect(parent.cwd).toBe('/Projects/demo-app')
    expect(parent.metaId).toBe(PARENT)
    expect(parent.title).toBe('为 demo-app 补充单元测试')
    expect(parent.steps.map(step => step.action)).toEqual(['read', 'edit', 'command'])
    expect(child.surface).toBe('subagent')
    expect(view.sessions.find(session => session.id === child.id)?.parentId).toBe(parent.id)
  })

  it('resolves a subagent parent only in its own Codex home and omits an ambiguous parent', () => {
    const make = (home: string, name: string, id: string, parent?: string) => {
      const draft = createDraft({ path: `/${home}/sessions/2026/12/01/${name}.jsonl`, product: 'codex' })
      ingestLines(draft, line({ type: 'session_meta', payload: { id, source: parent
        ? { subagent: { thread_spawn: { parent_thread_id: parent } } } : 'cli' } }), NOW)
      return draft
    }
    const a = make('worker', 'parent', PARENT)
    const b = make('desktop', 'parent', PARENT)
    const child = make('worker', 'child', CHILD, PARENT)
    const resolve = (...drafts: typeof a[]) => publishDrafts([child, ...drafts], NOW).sessions.find(s => s.id === child.id)?.parentId
    expect(resolve(a, b)).toBe(a.id)
    expect(resolve(b)).toBeUndefined()
    expect(resolve(a, make('worker', 'copy', PARENT), b)).toBeUndefined()
  })

  it('reads an Antigravity transcript, including a still-running write', () => {
    const draft = createDraft({ path: '/brain/conv/.system_generated/logs/transcript_full.jsonl', product: 'antigravity' })
    ingestLines(draft, [
      line({ step_index: 0, source: 'USER', type: 'user', status: 'DONE', created_at: '2026-11-28T04:06:00.000Z', content: '给 demo-app 加上本机文件监听' }),
      line({ step_index: 1, source: 'MODEL', type: 'tool', status: 'DONE', created_at: '2026-11-28T04:06:10.000Z', tool_calls: [{ name: 'view_file', args: { AbsolutePath: 'README.md' } }] }),
      line({ step_index: 2, source: 'MODEL', type: 'tool', status: 'DONE', created_at: '2026-11-28T04:08:00.000Z', tool_calls: [{ name: 'write_to_file', args: { TargetFile: 'src/sync/manifest.ts', Content: 'export const n = 1\n' } }] }),
      line({ step_index: 3, source: 'MODEL', type: 'tool', status: 'RUNNING', created_at: '2026-11-28T04:09:00.000Z', tool_calls: [{ name: 'write_file', args: { Path: 'src/sync/watcher.ts', Content: 'export {}\n' } }] }),
    ].join(''), NOW)
    expect(draft.surface).toBe('app')
    expect(draft.status).toBe('running')
    expect(draft.files.map(file => file.path)).toEqual(['src/sync/manifest.ts', 'src/sync/watcher.ts'])
    expect(draft.files[1]?.fresh).toBe(true)
    expect(draft.files[0]?.content).toBe('')
    const replaced = createDraft({ path: '/cli/brain/conv/transcript_full.jsonl', product: 'antigravity-cli' })
    ingestLines(replaced, line({ step_index: 1, source: 'MODEL', type: 'tool', status: 'DONE', tool_calls: [{ name: 'replace_file_content', args: { TargetFile: 'src/cli.ts' } }] }), NOW)
    expect(replaced.surface).toBe('cli')
    expect(replaced.steps[0]?.action).toBe('edit')
  })

  it('uses the request rather than the Codex attachment wrapper for a title', () => {
    const draft = createDraft({ path: '/tmp/rollout-attachment.jsonl', product: 'codex' })
    const message = '# Files mentioned by the user:\n\n## image.png: /tmp/image.png\n\n## My request:\n\n把这个布局修整一下'
    ingestLines(draft, line({ type: 'event_msg', payload: { type: 'user_message', message } }), NOW)
    expect(draft.title).toBe('把这个布局修整一下')
    expect(draft.prompt).toBe(message)
    const tagged = createDraft({ path: '/tmp/rollout-tagged-attachment.jsonl', product: 'codex' })
    ingestLines(tagged, line({ type: 'event_msg', payload: { type: 'user_message', message: `<USER_REQUEST>\n${message}\n</USER_REQUEST>` } }), NOW)
    expect(tagged.title).toBe('把这个布局修整一下')
    const withoutRequest = createDraft({ path: '/tmp/rollout-no-request.jsonl', product: 'codex' })
    ingestLines(withoutRequest, line({ type: 'event_msg', payload: { type: 'user_message', message: '# Files mentioned by the user:\n\n## image.png: /tmp/image.png' } }), NOW)
    expect(withoutRequest.title).not.toContain('Files mentioned')
    expect(withoutRequest.title).not.toContain('image.png')
  })

  it('updates one Antigravity step by its structured index and keeps separate calls', () => {
    const draft = createDraft({ path: '/brain/status/transcript_full.jsonl', product: 'antigravity' })
    const event = (step_index: number, status: string) => line({ step_index, source: 'MODEL', status,
      tool_calls: [{ name: 'write_file', args: { path: 'demo.ts' } }], timestamp: NOW })
    ingestLines(draft, event(1, 'RUNNING') + event(1, 'ERROR'), NOW)
    expect(draft.steps).toHaveLength(1)
    expect(draft.steps[0]?.status).toBe('error')
    expect(draft.status).toBe('error')
    ingestLines(draft, event(1, 'DONE') + event(2, 'DONE'), NOW)
    expect(draft.steps.map(step => step.status)).toEqual(['done', 'done'])
    expect(draft.status).toBe('done')
  })

  it('keeps the conversation title, read text, and the text before an edit', () => {
    const titled = (title: string, message: string) => {
      const draft = createDraft({ path: `/tmp/rollout-${PARENT}.jsonl`, product: 'codex' })
      ingestLines(draft, [
        line({
          type: 'session_meta',
          payload: { id: PARENT, cwd: '/Projects/demo-book-tour01', title, originator: 'Codex Desktop' },
        }),
        line({ type: 'event_msg', payload: { type: 'user_message', message } }),
      ].join(''), NOW)
      return draft.title
    }
    expect(titled('补同步监听', '请改 app.js')).toBe('补同步监听')
    expect(titled('notes.jsonl', '请改 app.js')).toBe('请改 app.js')
    expect(titled('/tmp/x', '请改 app.js')).toBe('请改 app.js')
    expect(titled('C:\\temp', '请改 app.js')).toBe('请改 app.js')
    const named = createDraft({ path: `/tmp/rollout-${PARENT}.jsonl`, product: 'codex' })
    ingestLines(named, line({ type: 'session_meta', payload: { id: PARENT, name: '从名字来' } }), NOW)
    expect(named.title).toBe('从名字来')
    const draft = createDraft({ path: `/tmp/rollout-${CHILD}.jsonl`, product: 'codex' })
    const file = '/Users/alice/Projects/demo/public/app.js'
    ingestLines(draft, [
      line({ type: 'session_meta', payload: { id: CHILD, cwd: '/Projects/demo-book-tour01', thread_name: '补同步监听' } }),
      line({ type: 'event_msg', payload: { type: 'user_message', message: '请改 app.js' } }),
      line({ type: 'response_item', payload: { type: 'function_call', name: 'read_file', arguments: JSON.stringify({ path: file }) } }),
      line({ type: 'response_item', payload: { type: 'function_call_output', output: 1 } }),
      line({ type: 'response_item', payload: { type: 'function_call_output', output: {} } }),
    ].join(''), NOW)
    expect(draft.title).toBe('补同步监听')
    expect(draft.prompt).toBe('请改 app.js')
    expect(draft.reads).toEqual([])
    ingestLines(draft, line({ type: 'response_item', payload: { type: 'function_call_output', output: { text: 'from text\n' } } }), NOW)
    expect(draft.reads[0]?.content).toBe('from text\n')
    expect(draft.reads[0]?.name).toBe('app.js')
    ingestLines(draft, line({ type: 'response_item', payload: { type: 'tool_result', output: '' } }), NOW)
    expect(draft.reads[0]?.content).toBe('from text\n')
    ingestLines(draft, line({
      type: 'response_item',
      payload: {
        type: 'function_call',
        name: 'edit',
        arguments: JSON.stringify({ path: file, old_string: 'const before = 1', new_string: 'const after = 2\n' }),
      },
    }), NOW)
    expect(draft.reads[0]?.content).toBe('const before = 1')
    expect(draft.files[0]?.content).toBe('')
    ingestLines(draft, line({
      type: 'event_msg',
      payload: { type: 'exec_command_end', command: `cat ${file}`, aggregated_output: 'const before = 1\n', exit_code: 0 },
    }), NOW)
    expect(draft.reads[0]?.content).toBe('const before = 1\n')
    const long = 'x'.repeat(80_001)
    ingestLines(draft, line({
      type: 'response_item',
      payload: { type: 'function_call', name: 'read_file', arguments: JSON.stringify({ path: 'long.js', content: long }) },
    }), NOW)
    expect(draft.reads.find(item => item.name === 'long.js')?.content).toBe('x'.repeat(96) + '…')
    const published = publishDrafts([draft], NOW)
    expect(published.sessions[0]?.reads?.[0]?.name).toBe('app.js')
    const writeOnly = createDraft({ path: '/tmp/rollout-write.jsonl', product: 'codex' })
    ingestLines(writeOnly, [
      line({
        type: 'response_item',
        payload: { type: 'function_call', name: 'write', arguments: JSON.stringify({ path: 'a.ts', content: 'z\n' }) },
      }),
      line({ type: 'response_item', payload: { type: 'custom_tool_call_output', output: 'should not attach\n' } }),
    ].join(''), NOW)
    expect(writeOnly.reads).toEqual([])
    const ag = createDraft({ path: '/brain/conv/.system_generated/logs/transcript_full.jsonl', product: 'antigravity' })
    ingestLines(ag, line({
      source: 'USER', content: '请改 app.js', title: '监听任务', tool_calls: [
        { name: 'view_file', args: { AbsolutePath: file }, result: '# read\n' },
        { name: 'replace_file_content', args: { TargetFile: 'src/cli.ts', old_content: 'legacy\n', new_string: 'next\n' } },
      ],
    }), NOW)
    expect(ag.title).toBe('监听任务')
    expect(ag.reads.map(item => item.content)).toEqual(['# read\n', 'legacy\n'])
    expect(ag.files[0]?.content).toBe('')
  })

  it('names a session from the user prompt when the directory is a task slug', () => {
    const cwd = '/Users/alice/Projects/demo/中文示例/outputs/demo-book-tour01'
    const prompt = [
      'notes.jsonl',
      'rollout-2026',
      '/tmp/only.ts',
      'C:\\src\\a.ts',
      '',
      'demo-book-tour01',
      '给示例页面补上移动端预览',
    ].join('\n')
    const draft = createDraft({ path: `/tmp/rollout-${PARENT}.jsonl`, product: 'codex' })
    ingestLines(draft, [
      line({ type: 'session_meta', payload: { id: PARENT, cwd, originator: 'codex_exec', source: 'exec' } }),
      line({ type: 'event_msg', payload: { type: 'user_message', message: '<environment_context>cwd</environment_context>' } }),
      line({
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: '<environment_context>agents</environment_context>' }],
          internal_chat_message_metadata_passthrough: {
            content_item_metadata: [{ provenance: { type: 'agents_md' } }],
          },
        },
      }),
      line({
        type: 'response_item',
        payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '先看目录' }] },
      }),
      line({
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{}, { type: 'input_text', text: prompt }],
          internal_chat_message_metadata_passthrough: {
            content_item_metadata: [{ provenance: {} }, { provenance: { type: 'user' } }],
          },
        },
      }),
    ].join(''), NOW)
    expect(draft.title).toBe('给示例页面补上移动端预览')
    expect(draft.prompt).toContain('给示例页面补上移动端预览')
    expect(draft.cwd).toBe(cwd)
    const named = createDraft({ path: `/tmp/rollout-${CHILD}.jsonl`, product: 'codex' })
    ingestLines(named, [
      line({ type: 'session_meta', payload: { id: CHILD, cwd } }),
      line({ type: 'event_msg', payload: { type: 'thread_name_updated', thread_name: '示例预览' } }),
      line({ type: 'event_msg', payload: { type: 'user_message', message: '另一句提问' } }),
      line({
        type: 'event_msg',
        payload: { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text: '不该覆盖' }] } },
      }),
      line({ type: 'event_msg', payload: { type: 'item_completed', item: { type: 'Plan', text: '1' } } }),
      line({ type: 'event_msg', payload: { type: 'item_completed' } }),
    ].join(''), NOW)
    expect(named.title).toBe('示例预览')
    expect(named.prompt).toBe('另一句提问')
    const textOnly = createDraft({ path: '/tmp/rollout-text.jsonl', product: 'codex' })
    ingestLines(textOnly, line({
      type: 'event_msg',
      payload: { type: 'item_completed', item: { type: 'UserMessage', text: '只用 text 字段' } },
    }), NOW)
    expect(textOnly.title).toBe('只用 text 字段')
    const elements = createDraft({ path: '/tmp/rollout-elements.jsonl', product: 'codex' })
    ingestLines(elements, line({
      type: 'event_msg',
      payload: { type: 'user_message', text_elements: [{ text: '来自 text_elements' }] },
    }), NOW)
    expect(elements.title).toBe('来自 text_elements')
    const plain = createDraft({ path: '/tmp/rollout-plain.jsonl', product: 'codex' })
    ingestLines(plain, line({
      type: 'response_item',
      payload: { type: 'message', role: 'user', content: [{ text: '无元数据的提问' }] },
    }), NOW)
    expect(plain.title).toBe('无元数据的提问')
    const slugOnly = createDraft({ path: '/tmp/rollout-slug.jsonl', product: 'codex' })
    ingestLines(slugOnly, [
      line({ type: 'session_meta', payload: { id: PARENT, cwd } }),
      line({ type: 'event_msg', payload: { type: 'user_message', message: 'demo-book-tour01' } }),
    ].join(''), NOW)
    expect(slugOnly.prompt).toBe('demo-book-tour01')
    expect(slugOnly.title).not.toBe('demo-book-tour01')
    const wrapped = createDraft({ path: '/tmp/rollout-wrapped.jsonl', product: 'codex' })
    ingestLines(wrapped, [
      line({ type: 'session_meta', payload: { id: PARENT, cwd } }),
      line({
        type: 'event_msg',
        payload: {
          type: 'user_message',
          message: longRequest,
        },
      }),
    ].join(''), NOW)
    // 截短了末尾带省略号，看得出话还没完。
    expect(wrapped.title).toBe(longQuestion.slice(0, 23) + '…')
    expect(wrapped.title).toHaveLength(24)
    expect(wrapped.title).not.toContain('USER_REQUEST')
    expect(wrapped.title).not.toContain('纪念书签')
    expect(wrapped.prompt).toBe(longQuestion)
    const sentence = createDraft({ path: '/tmp/rollout-sentence.jsonl', product: 'codex' })
    ingestLines(sentence, line({
      type: 'event_msg',
      payload: { type: 'user_message', message: '先改标题。后面还有很长的说明文字不要进名字' },
    }), NOW)
    expect(sentence.title).toBe('先改标题')
    const ag = createDraft({ path: '/brain/conv/.system_generated/logs/transcript_full.jsonl', product: 'antigravity' })
    ingestLines(ag, line({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '给页面加读书周报' }), NOW)
    expect(ag.title).toBe('给页面加读书周报')
    const agParts = createDraft({ path: '/brain/other/transcript.jsonl', product: 'antigravity' })
    ingestLines(agParts, line({ source: 'MODEL', type: 'USER_INPUT', content: [{ text: '改 README' }] }), NOW)
    expect(agParts.title).toBe('改 README')
    expect(publishDrafts([draft], NOW).sessions[0]?.title).toBe('给示例页面补上移动端预览')
  })
})

describe('more log shapes', () => {
  it('covers redirects, terminal events, tool names, and a rewritten file', async () => {
    const draft = createDraft({ path: '/tmp/rollout-2026-11-28T12-01-00-00000000-0000-4000-8000-0000000000cc.jsonl', product: 'codex' })
    const steps = Array.from({ length: 81 }, (_, index) => line({
      timestamp: 1_700_000_000_000 + index,
      type: 'event_msg',
      payload: { type: 'exec_command_end', command: `echo ${index} > out/${index}.txt`, exit_code: 0 },
    }))
    ingestLines(draft, [
      line({ type: 'event_msg', payload: { type: 'task_started' } }),
      line({ type: 'event_msg', payload: { type: 'exec_command_end', status: 'running', command: 'sleep 1' } }),
      line({ type: 'event_msg', payload: { type: 'exec_command_end', command: '' } }),
      line({ type: 'event_msg', payload: { type: 'exec_command_end', command: ['cat', 'README.md'], exit_code: 0 } }),
      line({ type: 'event_msg', payload: { type: 'exec_command_end', command: ['cat', 'README.md'], exit_code: 0 } }),
      line({ type: 'response_item', payload: { type: 'function_call', name: 'unknown_tool', arguments: '{}' } }),
      line({ type: 'response_item', payload: { type: 'function_call', name: 'write', arguments: '{}' } }),
      line({ type: 'event_msg', payload: { type: 'patch_apply_end' } }),
      line({ type: 'event_msg', payload: { type: 'task_complete' } }),
      line({ type: 'not-json' }),
      ...steps,
      line({ type: 'session_meta', payload: { id: 'exec', originator: 'codex_exec', source: 'exec', cwd: '/tmp' } }),
    ].join(''), NOW)
    expect(draft.steps.length).toBeLessThanOrEqual(80)
    expect(draft.status).toBe('done')
    const failed = createDraft({ path: '/tmp/other.jsonl', product: 'codex' })
    ingestLines(failed, line({ type: 'event_msg', payload: { type: 'turn_aborted' } }), NOW)
    expect(failed.status).toBe('error')
    const errored = createDraft({ path: '/tmp/err.jsonl', product: 'codex' })
    ingestLines(errored, [
      line({ timestamp: '2020-01-01T00:00:00.000Z', type: 'event_msg', payload: { type: 'exec_command_end', command: 1, exit_code: 1 } }),
      line({ type: 'session_meta', payload: { id: 'obj', source: { subagent: {} } } }),
      line({ type: 'event_msg', payload: { type: 'patch_apply_end', changes: { 'src/a.ts': { type: 'add', content: 'a' }, 'src/a.ts2': { type: 'modify' } } } }),
      line({ type: 'response_item', payload: { type: 'function_call', name: 'write_file', arguments: JSON.stringify({ Path: 'src/a.ts', Content: 'one' }) } }),
      line({ type: 'response_item', payload: { type: 'function_call', name: 'write_file', arguments: JSON.stringify({ Path: 'src/a.ts', Content: 'two' }) } }),
      line({ type: 'response_item', payload: { type: 'function_call', name: 'exec', arguments: { command: 'pwd' } } }),
      line({ type: 'event_msg', payload: { type: 'user_message', content: '第二段\n更多' } }),
    ].join(''), NOW)
    const ag = createDraft({ path: '/ag/t.jsonl', product: 'antigravity' })
    ingestLines(ag, [
      line({ content: '一行标题\n第二行', source: 'USER', status: 'DONE' }),
      line({ step_index: 1, source: 'MODEL', type: 'tool', status: 'ERROR', tool_calls: [null, { tool: 'run_command', arguments: { cmd: 'ls' } }, { name: 'grep_search', SearchPath: 'src' }] }),
    ].join(''), NOW)
    expect(ag.steps[0]?.action).toBe('command')
    expect(ag.steps[1]?.action).toBe('read')
    expect(ag.title).toBe('一行标题')
    const odd = createDraft({ path: '/tmp/odd.jsonl', product: 'codex' })
    ingestLines(odd, [
      line({ timestamp: 'not-a-date', type: 'event_msg', payload: { type: 'user_message', message: '' } }),
      line({ type: 'event_msg', payload: { type: 'user_message', text: '只用 text' } }),
      line({ type: 'event_msg', payload: { type: 'user_message', message: '第二句' } }),
      line({ type: 'session_meta', payload: { session_id: 'sid-1', cwd: '/work' } }),
      line({ type: 'event_msg', payload: { type: 'exec_command_end', command: '   ' } }),
      line({ type: 'event_msg', payload: { type: 'exec_command_end', command: 'false', exit_code: 1 } }),
      line({ type: 'response_item', payload: { type: 'function_call', name: 'write_file', arguments: JSON.stringify({ Path: '/' }) } }),
      line({ type: 'response_item', payload: { type: 'function_call', name: 'shell', input: { Command: 'pwd' } } }),
      line({ type: 'response_item', payload: { type: 'function_call', name: 'exec', args: {} } }),
      line({ type: 'response_item', payload: { type: 'function_call', name: 'write', arguments: 'null' } }),
      line({ type: 'response_item', payload: { type: 'function_call', name: 'read', arguments: [1] } }),
    ].join(''), NOW)
    expect(odd.metaId).toBe('sid-1')
    expect(odd.prompt).toBe('只用 text')
    expect(odd.steps.some(step => step.status === 'error')).toBe(true)
    expect(odd.files.some(file => file.path === '/')).toBe(true)
    const sub = createDraft({ path: '/tmp/sub.jsonl', product: 'codex' })
    ingestLines(sub, line({ type: 'session_meta', payload: { id: 's', source: 'subagent' } }), NOW)
    expect(sub.surface).toBe('subagent')

    await pollMonitor({
      usage: async () => null,
      files: () => Promise.resolve([{ path: '/stuck.jsonl', product: 'codex', identity: 'stuck', stamp: '1', size: 100 }]),
      read: () => Promise.resolve({ data: Buffer.from('{"partial"'), version: String(100), size: 100, bytes: 10 }),
      readText: () => Promise.resolve(''),
      subscribe: () => () => {},
    }, new Map(), NOW)
    await pollMonitor({
      usage: async () => null,
      files: () => Promise.resolve([{ path: '/missing.jsonl', product: 'codex', identity: 'missing', stamp: '1', size: 0 }]),
      read: () => Promise.resolve(null),
      readText: () => Promise.resolve(null),
      subscribe: () => () => {},
    }, new Map(), NOW)
    const blank = new Map<string, LogCursor>()
    const written = line({ type: 'response_item', payload: { type: 'function_call', name: 'write_file', arguments: JSON.stringify({ Path: 'a.ts' }) } })
    let textReads = 0
    const blankBridge: MonitorBridge = {
      usage: async () => null,
      files: () => Promise.resolve([{ path: '/blank.jsonl', product: 'codex', identity: 'blank', stamp: '1', size: written.length }]),
      read: (_path, offset) => offset === 0
        ? Promise.resolve({ data: Buffer.from(written), version: String(written.length), size: written.length, bytes: written.length })
        : Promise.resolve({ data: new Uint8Array(), version: String(written.length), size: written.length, bytes: 0 }),
      readText: () => {
        textReads += 1
        return Promise.resolve(textReads === 1 ? null : '')
      },
      subscribe: () => () => {},
    }
    await pollMonitor(blankBridge, blank, NOW)
    await pollMonitor(blankBridge, blank, NOW)
    expect(blank.get('/blank.jsonl')?.draft.files[0]?.content).toBe('')
    let text = '{"step_index":1}\n{"truncated"'
    const log = { path: '/ag/transcript_full.jsonl', product: 'antigravity' as const }
    const encoder = new TextEncoder()
    const cursors = new Map<string, LogCursor>()
    const bridge = {
      usage: async () => null,
      files: () => Promise.resolve([listed(log, Buffer.byteLength(text))]),
      read: (_path: string, offset: number, max: number) => {
        const bytes = encoder.encode(text)
        if (offset > bytes.length) return Promise.resolve({ data: new Uint8Array(), version: String(3), size: 3, bytes: 0 })
        const slice = bytes.slice(offset, offset + max)
        return Promise.resolve({
          data: slice, version: String(bytes.length), size: bytes.length, bytes: slice.length,
        })
      },
      readText: () => Promise.resolve(null),
      subscribe: () => () => {},
    }
    await pollMonitor(bridge, cursors, NOW)
    text = '{"step_index":1}\n'
    await pollMonitor(bridge, cursors, NOW)
    text = ''
    await pollMonitor(bridge, cursors, NOW)
    bridge.files = () => Promise.resolve([])
    expect((await pollMonitor(bridge, cursors, NOW)).sessions).toEqual([])
  })
})

describe('startMonitor', () => {
  it('publishes log snapshots while a process lookup is still pending', async () => {
    vi.stubGlobal('document', { documentElement: { dataset: { visible: 'true' } } })
    let resolveProcesses: (value: null) => void = () => {}
    vi.stubGlobal('dshDesktop', { generationMonitor: {
      usage: async () => null,
      files: () => Promise.resolve([]), read: () => Promise.resolve(null), readText: () => Promise.resolve(null),
      processes: () => new Promise<null>((resolve) => { resolveProcesses = resolve }), subscribe: () => () => {},
    } })
    const published: MonitorSnapshot[] = []
    const stop = startMonitor(snapshot => published.push(snapshot))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(published.length).toBeGreaterThan(0)
    expect(published.at(-1)?.processes).toBeNull()
    resolveProcesses(null)
    stop()
    vi.unstubAllGlobals()
  })

  it('does nothing without the desktop bridge and drops a result that arrives after stop', async () => {
    const stopIdle = startMonitor(() => {})
    stopIdle()
    vi.stubGlobal('dshDesktop', {
      generationMonitor: {
        usage: async () => null,
        files: () => Promise.reject(new Error('offline')),
        read: () => Promise.resolve(null),
        readText: () => Promise.resolve(null),
        subscribe: (listener: () => void) => { listener(); return () => {} },
      },
    })
    startMonitor(() => {})()
    let resolveFiles: (files: []) => void = () => {}
    vi.stubGlobal('dshDesktop', {
      generationMonitor: {
        usage: async () => null,
        files: () => new Promise<[]>((resolve) => { resolveFiles = resolve }),
        read: () => Promise.resolve(null),
        readText: () => Promise.resolve(null),
        subscribe: (listener: () => void) => { listener(); return () => {} },
      },
    })
    let published = 0
    const stop = startMonitor(() => { published += 1 })
    stop()
    resolveFiles([])
    await Promise.resolve()
    expect(published).toBe(0)
    vi.unstubAllGlobals()
  })
})

describe('pollMonitor', () => {
  it('appends a later line without rereading the first one', async () => {
    let body = line({ type: 'session_meta', payload: { cwd: '/work' } }) + line({ timestamp: '2026-11-28T04:06:00.000Z', type: 'event_msg', payload: { type: 'user_message', message: '先写一半' } })
    const log: Pick<MonitorLog, 'path' | 'product'> = { path: '/logs/rollout-2026-11-28T12-06-00-00000000-0000-4000-8000-0000000000c1.jsonl', product: 'codex' }
    const encoder = new TextEncoder()
    const bridge: MonitorBridge = {
      usage: async () => null,
      files: () => Promise.resolve([listed(log, Buffer.byteLength(body))]),
      read: (_path, offset, max) => {
        const bytes = encoder.encode(body)
        const slice = bytes.slice(offset, offset + max)
        return Promise.resolve({
          data: slice, version: String(bytes.length), size: bytes.length, bytes: slice.length,
        })
      },
      readText: () => Promise.resolve('export const watcher = true\n'),
      subscribe: () => () => {},
    }
    const cursors = new Map<string, LogCursor>()
    const first = await pollMonitor(bridge, cursors, NOW)
    expect(first.sessions[0]?.title).toBe('先写一半')
    const offset = cursors.get(log.path)?.offset ?? 0
    body += line({ timestamp: '2026-11-28T04:09:00.000Z', type: 'response_item', payload: { type: 'function_call', name: 'write_file', arguments: JSON.stringify({ Path: 'src/sync/watcher.ts', Content: '' }) } })
    const second = await pollMonitor(bridge, cursors, NOW, { sessionId: `codex:${log.path}`, path: 'src/sync/watcher.ts' })
    await pollMonitor(bridge, cursors, NOW)
    expect(cursors.get(log.path)?.offset).toBeGreaterThan(offset)
    expect(second.sessions[0]?.steps.some(step => step.label === 'src/sync/watcher.ts')).toBe(true)
    expect(second.sessions[0]?.files[0]?.content).toContain('watcher')
  })
})


describe('Claude Code sessions', () => {
  it('correlates tool results, keeps the human prompt, and refreshes actual file contents', async () => {
    const log: Pick<MonitorLog, 'path' | 'product'> = { path: '/logs/claude.jsonl', product: 'claude' }
    let body = [
      line({ type: 'user', cwd: '/work', timestamp: '2026-11-28T04:06:00Z', message: { content: '修复页面' } }),
      line({ type: 'assistant', cwd: '/work', message: { content: [
        { type: 'tool_use', id: 'one', name: 'Write', input: { file_path: 'src/a.ts', content: 'draft' } },
        { type: 'tool_use', id: 'two', name: 'Read', input: { file_path: 'src/b.ts' } },
      ] } }),
      line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'two', content: 'old b' }] } }),
    ].join('')
    let content = 'actual one'
    const reads: string[] = []
    const encoder = new TextEncoder()
    const bridge: MonitorBridge = {
      usage: async () => null,
      files: async () => [listed(log, Buffer.byteLength(body))],
      read: async (_path, offset, max) => {
        const bytes = encoder.encode(body)
        const part = bytes.slice(offset, offset + max)
        return { data: part, version: String(bytes.length), size: bytes.length, bytes: part.length }
      },
      readText: async (path) => { reads.push(path); return content },
      subscribe: () => () => {},
    }
    const cursors = new Map<string, LogCursor>()
    const first = await pollMonitor(bridge, cursors, NOW, { sessionId: `claude:${log.path}`, path: 'src/a.ts' })
    expect(first.sessions[0]?.agent).toBe('claude')
    expect(first.sessions[0]?.prompt).toBe('修复页面')
    expect(first.sessions[0]?.steps.map(step => step.status)).toEqual(['running', 'done'])
    expect(first.sessions[0]?.reads?.[0]?.content).toBe('old b')
    expect(first.sessions[0]?.files[0]?.content).toBe('actual one')
    expect(reads).toContain('/work/src/a.ts')
    body += line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'one', is_error: true, content: 'failed' }] } })
    content = 'actual two'
    const second = await pollMonitor(bridge, cursors, NOW, { sessionId: `claude:${log.path}`, path: 'src/a.ts' })
    expect(second.sessions[0]?.steps[0]?.status).toBe('error')
    expect(second.sessions[0]?.files[0]?.content).toBe('actual two')
    expect(second.sessions[0]?.prompt).toBe('修复页面')
  })
})


it('does not turn untimed Claude metadata into a new active session and ages an unfinished call', () => {
  const draft = createDraft({ path: '/logs/old.jsonl', product: 'claude' })
  const old = NOW - 3600_000
  ingestLines(draft, [
    line({ type: 'user', timestamp: old, message: { content: '旧任务' } }),
    line({ type: 'assistant', timestamp: old + 1000, message: { content: [{ type: 'tool_use', id: 'x', name: 'Write', input: { file_path: 'x.ts' } }] } }),
    line({ type: 'custom-title', customTitle: '旧标题' }),
    line({ type: 'last-prompt', lastPrompt: '旧内容' }),
  ].join(''), NOW)
  const session = publishDrafts([draft], NOW).sessions[0]
  expect(session?.startedAt).toBe(old)
  expect(session?.status).toBe('unknown')
  expect(session?.files[0]?.fresh).toBe(false)
  expect(session?.title).toBe('旧标题')
})


it('reports a correlated Claude tool failure until a later successful tool result', () => {
  const draft = createDraft({ path: '/logs/claude-recovery.jsonl', product: 'claude' })
  ingestLines(draft, [
    line({ type: 'user', timestamp: NOW, message: { content: '处理文件' } }),
    line({ type: 'assistant', timestamp: NOW + 10, message: { content: [{ type: 'tool_use', id: 'fail', name: 'Write', input: { file_path: 'src/a.ts' } }] } }),
    line({ type: 'user', timestamp: NOW + 20, message: { content: [{ type: 'tool_result', tool_use_id: 'fail', is_error: true }] } }),
  ].join(''), NOW + 20)
  let session = publishDrafts([draft], NOW + 20).sessions[0]!
  expect(session.status).toBe('error')
  expect(session.steps[0]?.at).toBe(NOW + 20)
  ingestLines(draft, [
    line({ type: 'assistant', timestamp: NOW + 30, message: { content: [{ type: 'tool_use', id: 'recover', name: 'Write', input: { file_path: 'src/a.ts' } }] } }),
    line({ type: 'user', timestamp: NOW + 40, message: { content: [{ type: 'tool_result', tool_use_id: 'recover', is_error: false }] } }),
    line({ type: 'assistant', timestamp: NOW + 50, message: { stop_reason: 'end_turn', content: [] } }),
  ].join(''), NOW + 50)
  session = publishDrafts([draft], NOW + 50).sessions[0]!
  expect(session.status).toBe('done')
  expect(session.steps.map(step => step.status)).toEqual(['error', 'done'])
})


it('retains distinct repeated operations and updates a repeated tool identity in place', () => {
  const draft = createDraft({ path: '/logs/repeated.jsonl', product: 'claude' })
  ingestLines(draft, [
    line({ type: 'user', timestamp: NOW, message: { content: '连续写入' } }),
    line({ type: 'assistant', timestamp: NOW + 1, message: { content: [
      { type: 'tool_use', id: 'first', name: 'Edit', input: { file_path: 'a.ts' } },
      { type: 'tool_use', id: 'second', name: 'Edit', input: { file_path: 'a.ts' } },
    ] } }),
    line({ type: 'assistant', timestamp: NOW + 2, message: { content: [
      { type: 'tool_use', id: 'first', name: 'Edit', input: { file_path: 'a.ts' } },
    ] } }),
  ].join(''), NOW + 2)
  expect(draft.steps.map(step => step.id)).toEqual(['first', 'second'])
  expect(draft.steps[0]?.at).toBe(NOW + 2)
})

it('requires correlated failure evidence and clears it after the same command succeeds', () => {
  const draft = createDraft({ path: '/tmp/codex.jsonl', product: 'codex' })
  const emit = (row: unknown) => ingestLines(draft, line(row), NOW)
  emit({ timestamp: NOW, type: 'event_msg', payload: { type: 'user_message', message: '检查测试' } })
  emit({ timestamp: NOW + 1, type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id: 'a', arguments: JSON.stringify({ command: 'npm test' }) } })
  emit({ timestamp: NOW + 2, type: 'response_item', payload: { type: 'function_call_output', call_id: 'a', output: 'Process exited with code 1\nOutput:\nfailed' } })
  expect(publishDrafts([draft], NOW + 2).sessions[0]?.steps.at(-1)?.status).toBe('error')
  emit({ timestamp: NOW + 3, type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id: 'b', arguments: JSON.stringify({ command: 'npm test' }) } })
  emit({ timestamp: NOW + 4, type: 'response_item', payload: { type: 'function_call_output', call_id: 'b', output: 'Process exited with code 0\nOutput:\nerror is only a word' } })
  expect(publishDrafts([draft], NOW + 4).sessions[0]?.attention).toBeUndefined()
})

it('shows a Claude question only while the matching answer is pending', () => {
  const draft = createDraft({ path: '/tmp/claude.jsonl', product: 'claude' })
  ingestLines(draft, line({ type: 'assistant', timestamp: NOW, message: { content: [{ type: 'tool_use', id: 'ask-1', name: 'AskUserQuestion', input: {} }] } }), NOW)
  expect(publishDrafts([draft], NOW).sessions[0]?.attention?.kind).toBe('approval')
  ingestLines(draft, line({ type: 'user', timestamp: NOW + 1, message: { content: [{ type: 'tool_result', tool_use_id: 'ask-1', content: '是' }] } }), NOW + 1)
  expect(publishDrafts([draft], NOW + 1).sessions[0]?.attention).toBeUndefined()
})

it('accepts correlated structured exec wrapper results but not protocol-like business output', () => {
  const draft = createDraft({ path: '/tmp/codex-wrapper.jsonl', product: 'codex' })
  const emit = (row: unknown) => ingestLines(draft, line(row), NOW)
  emit({ timestamp: NOW, type: 'event_msg', payload: { type: 'user_message', message: '检查工具' } })
  emit({ timestamp: NOW + 1, type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec', call_id: 'a', input: 'not executed' } })
  const output = [
    null, { type: 'input_text', text: 7 }, { type: 'other', text: 'ignored' },
    { type: 'input_text', text: 'Script completed' },
    { type: 'input_text', text: JSON.stringify({ chunk_id: '1', wall_time_seconds: 1, exit_code: 1, output: 'x' }) },
  ]
  emit({ timestamp: NOW + 2, type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'a', output } })
  expect(publishDrafts([draft], NOW + 2).sessions[0]?.steps.at(-1)?.status).toBe('error')
  emit({ timestamp: NOW + 3, type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec', call_id: 'b', input: 'not executed' } })
  emit({ timestamp: NOW + 4, type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'b', output: [{ type: 'input_text', text: 'ordinary output says Script completed' }, { type: 'input_text', text: JSON.stringify({ chunk_id: '2', wall_time_seconds: 1, exit_code: 0, output: 'x' }) }] } })
  expect(publishDrafts([draft], NOW + 4).sessions[0]?.attention).toBeUndefined()
})

it('limits failures to the current Codex turn and tracks explicit input requests', () => {
  const draft = createDraft({ path: '/tmp/codex-turn.jsonl', product: 'codex' })
  const emit = (type: string, payload: object, at: number) => ingestLines(draft, line({ type, timestamp: at, payload }), NOW)
  emit('session_meta', { id: 'thread', source: 'desktop' }, NOW)
  emit('event_msg', { type: 'task_started' }, NOW)
  emit('event_msg', { type: 'error', message: 'synthetic' }, NOW + 1)
  expect(publishDrafts([draft], NOW + 1).sessions[0]?.attention?.kind).toBe('error')
  emit('event_msg', { type: 'task_started' }, NOW + 2)
  expect(publishDrafts([draft], NOW + 2).sessions[0]?.attention).toBeUndefined()
  emit('response_item', { type: 'function_call', name: 'request_user_input', call_id: 'ask', arguments: '{}' }, NOW + 3)
  expect(publishDrafts([draft], NOW + 3).sessions[0]?.attention?.kind).toBe('approval')
  emit('response_item', { type: 'function_call_output', call_id: 'ask', output: 'confirmed' }, NOW + 4)
  expect(publishDrafts([draft], NOW + 4).sessions[0]?.attention).toBeUndefined()
})

it('keeps the newest turn, reply and usage identities when old log records are evicted', () => {
  const ag = createDraft({ product: 'antigravity', path: '/ag' })
  const agRows = Array.from({ length: 1001 }, (_, step_index) =>
    line({ step_index, source: 'USER', type: 'USER_INPUT', content: 'prompt' })
    + line({ step_index, source: 'MODEL', type: 'MESSAGE', content: 'reply' }))
  ingestLines(ag, agRows.join(''), NOW)
  for (const ids of [ag.userTurnIds, ag.replyIds]) {
    expect(ids.size).toBe(1000)
    expect(ids.has('step:0')).toBe(false)
    expect(ids.has('step:1')).toBe(true)
    expect(ids.has('step:1000')).toBe(true)
  }

  const claude = createDraft({ product: 'claude', path: '/claude' })
  const usage = Array.from({ length: 5001 }, (_, i) =>
    line({ type: 'assistant', timestamp: NOW, message: { id: String(i), usage: { output_tokens: i } } }))
  ingestLines(claude, usage.join(''), NOW)
  expect(claude.claudeUsage.size).toBe(5000)
  expect(claude.claudeUsage.has('0')).toBe(false)
  expect(claude.claudeUsage.get('5000')?.tokens).toBe(5000)
})

it('counts a Codex session once, also when it was copied into another root', async () => {
  const log = (tokens: number) => line({ type: 'session_meta', payload: { id: PARENT } }) +
    line({ type: 'event_msg', timestamp: NOW, payload: { type: 'token_count', info: { total_token_usage: { total_tokens: tokens } } } })
  const entries = new Map([['/worker/sessions/a', log(20)], ['/worker/sessions/copy', log(18)], ['/desktop/sessions/b', log(10)], ['/desktop/sessions/c', log(5).replace(PARENT, CHILD)]])
  const bridge: MonitorBridge = {
    files: async () => [...entries].map(([path, text]) => listed({ product: 'codex', path }, text.length)),
    read: async path => {
      const text = entries.get(path)!
      return { data: Buffer.from(text), version: '1', size: text.length, bytes: text.length }
    },
    usage: async () => null, readText: async () => null, subscribe: () => () => {},
  }
  const result = await pollMonitor(bridge, new Map(), NOW)
  expect(result.usage?.codex?.tokens).toBe(25)
})

it('keeps the last same-time quota in a log and the first same-time quota across logs', async () => {
  const quota = (used: number, timestamp: number) => line({ type: 'event_msg', timestamp,
    payload: { type: 'token_count', rate_limits: { primary: { used_percent: used } } },
  })
  const logs = new Map([
    ['empty', quota(-1, NOW)], ['first', quota(10, NOW) + quota(20, NOW) + quota(30, NOW - 1)], ['second', quota(40, NOW)],
  ])
  const bridge: MonitorBridge = {
    files: async () => [...logs].map(([path, text]) => listed({ path, product: 'codex' }, text.length)),
    read: async (path) => {
      const text = logs.get(path)
      if (text === undefined) throw new Error('Unknown fixture log')
      return { data: Buffer.from(text), version: String(text.length), size: text.length, bytes: text.length }
    },
    usage: async () => null, readText: async () => null, subscribe: () => () => {},
  }
  const snapshot = await pollMonitor(bridge, new Map(), NOW)
  expect(snapshot.usage?.codex?.quotas).toEqual([{ usedPercent: 20, observedAt: NOW, source: 'codex-log' }])
})

it('counts distinct visible assistant replies for all three sources without reasoning or tools', () => {
  const codex = createDraft({ path: '/tmp/reply-codex', product: 'codex' })
  const claude = createDraft({ path: '/tmp/reply-claude', product: 'claude' })
  const ag = createDraft({ path: '/tmp/reply-ag', product: 'antigravity' })
  ingestLines(codex, line({ timestamp: NOW, type: 'response_item', payload: { type: 'message', role: 'assistant', phase: 'analysis', content: [{ type: 'output_text', text: '私有思考' }] } }) + line({ timestamp: NOW, type: 'response_item', payload: { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: '答复' }] } }), NOW)
  ingestLines(claude, line({ type: 'assistant', timestamp: NOW, uuid: 'same', message: { content: [{ type: 'thinking', thinking: 'x' }, { type: 'text', text: '答复' }] } }).repeat(2), NOW)
  ingestLines(ag, line({ source: 'MODEL', type: 'PLANNER_RESPONSE', step_index: 1, timestamp: NOW, content: '答复' }).repeat(2) + line({ source: 'MODEL', type: 'tool', step_index: 2, timestamp: NOW, tool_calls: [] }), NOW)
  expect([codex.replyCount, claude.replyCount, ag.replyCount]).toEqual([1, 1, 1])
})

it('clears prior errors for a new Claude or Antigravity user turn without treating tool results or replay as a new turn', () => {
  const claude = createDraft({ path: '/tmp/claude-turn', product: 'claude' })
  const ag = createDraft({ path: '/tmp/ag-turn', product: 'antigravity' })
  ingestLines(claude, line({ type: 'user', timestamp: NOW, message: { content: '旧问题' } }) + line({ type: 'assistant', timestamp: NOW + 1, message: { content: [{ type: 'tool_use', id: 'x', name: 'Bash', input: { command: 'npm test' } }] } }) + line({ type: 'user', timestamp: NOW + 2, message: { content: [{ type: 'tool_result', tool_use_id: 'x', is_error: true }] } }), NOW)
  expect(publishDrafts([claude], NOW + 2).sessions[0]?.attention).toBeUndefined()
  ingestLines(claude, line({ type: 'user', timestamp: NOW + 3, message: { content: '新问题' } }), NOW)
  expect(publishDrafts([claude], NOW + 3).sessions[0]?.attention).toBeUndefined()
  ingestLines(ag, line({ source: 'USER_EXPLICIT', type: 'USER_INPUT', step_index: 1, timestamp: NOW, content: '旧问题' }) + line({ source: 'MODEL', type: 'tool', step_index: 2, timestamp: NOW + 1, status: 'ERROR', tool_calls: [{ name: 'run_command', args: { command: 'npm test' } }] }), NOW)
  expect(publishDrafts([ag], NOW + 1).sessions[0]?.steps.at(-1)?.status).toBe('error')
  ingestLines(ag, line({ source: 'USER_EXPLICIT', type: 'USER_INPUT', step_index: 1, timestamp: NOW, content: '旧问题' }), NOW)
  expect(publishDrafts([ag], NOW + 1).sessions[0]?.steps.at(-1)?.status).toBe('error')
  ingestLines(ag, line({ source: 'USER_EXPLICIT', type: 'USER_INPUT', step_index: 3, timestamp: NOW + 2, content: '新问题' }), NOW)
  expect(publishDrafts([ag], NOW + 2).sessions[0]?.attention).toBeUndefined()
})

it('does not pulse while replaying multiple old chunks but does for a new appended reply', async () => {
  const user = line({ type: 'event_msg', payload: { type: 'user_message', message: '历史问题' } })
  const reply = (text: string) => line({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] } })
  const step = line({ type: 'event_msg', payload: { type: 'exec_command_end', command: 'npm test', exit_code: 0 } })
  let body = user + reply('旧回复一') + step + reply('旧回复二')
  const file = { path: '/logs/long.jsonl', product: 'codex' as const }
  const bridge: MonitorBridge = {
    usage: async () => null,
    files: async () => [listed(file, Buffer.byteLength(body))],
    read: async (_path, offset) => {
      const bytes = new TextEncoder().encode(body)
      const newline = bytes.indexOf(10, offset)
      const chunk = bytes.slice(offset, newline < 0 ? bytes.length : newline + 1)
      return { data: chunk, bytes: chunk.length, version: String(bytes.length), size: bytes.length }
    },
    readText: async () => null, subscribe: () => () => {},
  }
  const cursors = new Map<string, LogCursor>()
  expect((await pollMonitor(bridge, cursors, NOW)).sessions[0]?.liveActivityCount).toBe(0)
  body += reply('新回复')
  for (let i = 0; i < 3; i++) expect((await pollMonitor(bridge, cursors, NOW)).sessions[0]?.liveActivityCount).toBe(0)
  expect((await pollMonitor(bridge, cursors, NOW)).sessions[0]?.liveActivityCount).toBe(1)
  expect((await pollMonitor(bridge, cursors, NOW)).sessions[0]?.liveActivityCount).toBe(1)
})

it('reads a long existing transcript tail immediately, then counts a new reply in one poll', async () => {
  const head = line({ timestamp: NOW - 10000, type: 'session_meta', payload: { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', cwd: '/demo' } })
    + line({ timestamp: NOW - 9000, type: 'event_msg', payload: { type: 'user_message', message: '长会话标题' } })
  const filler = line({ type: 'noise', payload: { text: '中'.repeat(1000) } }).repeat(1300)
  const error = line({ timestamp: NOW - 100, type: 'event_msg', payload: { type: 'turn.failed' } })
  let body = head + filler + error
  const file: Pick<MonitorLog, 'path' | 'product'> = { path: '/logs/large.jsonl', product: 'codex' }
  const bridge: MonitorBridge = {
    usage: async () => null,
    files: async () => [listed(file, Buffer.byteLength(body))],
    read: async (_path, offset, max) => {
      const bytes = new TextEncoder().encode(body)
      const chunk = bytes.slice(offset, offset + max)
      return { data: chunk, bytes: chunk.length, version: String(bytes.length), size: bytes.length }
    },
    readText: async () => null, subscribe: () => () => {},
  }
  const cursors = new Map<string, LogCursor>()
  let snapshot = await pollMonitor(bridge, cursors, NOW)
  if (!snapshot.sessions[0]?.attention) snapshot = await pollMonitor(bridge, cursors, NOW)
  expect(snapshot.sessions[0]?.title).toBe('长会话标题')
  expect(snapshot.sessions[0]?.attention?.kind).toBe('error')
  expect(snapshot.sessions[0]?.liveActivityCount).toBe(0)
  body += line({ timestamp: NOW, type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '新回复' }] } })
  snapshot = await pollMonitor(bridge, cursors, NOW)
  expect(snapshot.sessions[0]?.liveActivityCount).toBe(1)
})

it('isolates a throwing transcript read and keeps the other source healthy', async () => {
  const good = line({ timestamp: NOW, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '示例' })
  const question = line({ type: 'user', timestamp: NOW, message: { content: '旧问题' } })
  let fail = false
  const bridge: MonitorBridge = {
    usage: async () => null,
    files: async () => [listed({ path: '/one.jsonl', product: 'claude' }, Buffer.byteLength(question), fail ? 'denied' : 'ok'), listed({ path: '/two.jsonl', product: 'antigravity' }, Buffer.byteLength(good))],
    health: async () => ({ codex: 'missing', claude: 'ok', antigravity: 'ok' }),
    read: async (path, offset) => { if (path === '/one.jsonl' && fail) throw new Error('synthetic EIO'); const text = path === '/one.jsonl' ? question : good; const bytes = new TextEncoder().encode(text); const part = bytes.slice(offset); return { data: part, bytes: part.length, version: String(bytes.length), size: bytes.length } },
    readText: async () => null, subscribe: () => () => {},
  }
  const cursors = new Map<string, LogCursor>()
  await pollMonitor(bridge, cursors, NOW)
  fail = true
  const snapshot = await pollMonitor(bridge, cursors, NOW)
  expect(snapshot.health?.claude.status).toBe('error')
  expect(snapshot.health?.antigravity.status).toBe('ok')
  expect(snapshot.sessions.map(item => item.agent)).toContain('claude')
  fail = false
  expect((await pollMonitor(bridge, cursors, NOW)).health?.claude.status).toBe('ok')
})

it('tracks same-time approvals and independent failures until each matching result resolves', () => {
  const draft = createDraft({ path: '/tmp/multiple-issues.jsonl', product: 'claude' })
  const emit = (row: unknown) => ingestLines(draft, line(row), NOW + 10)
  emit({ type: 'assistant', timestamp: NOW, message: { content: [
    { type: 'tool_use', id: 'ask-a', name: 'AskUserQuestion', input: {} },
    { type: 'tool_use', id: 'ask-b', name: 'AskUserQuestion', input: {} },
    { type: 'tool_use', id: 'test', name: 'Bash', input: { command: 'npm test' } },
    { type: 'tool_use', id: 'lint', name: 'Bash', input: { command: 'npm run lint' } },
  ] } })
  const current = () => publishDrafts([draft], NOW + 10).sessions[0]!.attentions ?? []
  expect(current().map(item => item.id)).toEqual(['approval:/tmp/multiple-issues.jsonl:question:byte:0:0', 'approval:/tmp/multiple-issues.jsonl:question:byte:0:1'])
  expect(current()).toEqual(current())
  emit({ type: 'user', timestamp: NOW + 1, message: { content: [
    { type: 'tool_result', tool_use_id: 'test', is_error: true },
    { type: 'tool_result', tool_use_id: 'lint', is_error: true },
  ] } })
  expect(current()).toHaveLength(2)
  emit({ type: 'user', timestamp: NOW + 2, message: { content: [{ type: 'tool_result', tool_use_id: 'ask-a' }] } })
  expect(current().map(item => item.id)).toContain('approval:/tmp/multiple-issues.jsonl:question:byte:0:1')
  expect(current()).toHaveLength(1)
  emit({ type: 'assistant', timestamp: NOW + 3, message: { content: [{ type: 'tool_use', id: 'test-retry', name: 'Bash', input: { command: 'npm test' } }] } })
  emit({ type: 'user', timestamp: NOW + 4, message: { content: [{ type: 'tool_result', tool_use_id: 'test-retry', is_error: true }] } })
  expect(current()).toHaveLength(1)
  expect(draft.steps.find(item => item.id === 'test-retry')?.status).toBe('error')
  emit({ type: 'assistant', timestamp: NOW + 5, message: { content: [{ type: 'tool_use', id: 'test-ok', name: 'Bash', input: { command: 'npm test' } }] } })
  emit({ type: 'user', timestamp: NOW + 6, message: { content: [{ type: 'tool_result', tool_use_id: 'test-ok' }] } })
  expect(current().map(item => item.id).sort()).toEqual(['approval:/tmp/multiple-issues.jsonl:question:byte:0:1'])
  emit({ type: 'user', timestamp: NOW + 7, message: { content: [{ type: 'tool_result', tool_use_id: 'ask-b' }] } })
  expect(current().map(item => item.id)).toEqual([])
  emit({ type: 'assistant', timestamp: NOW + 8, message: { content: [{ type: 'tool_use', id: 'lint-ok', name: 'Bash', input: { command: 'npm run lint' } }] } })
  emit({ type: 'user', timestamp: NOW + 9, message: { content: [{ type: 'tool_result', tool_use_id: 'lint-ok' }] } })
  expect(current()).toEqual([])
})

it('keeps historical command failures out of attention after step eviction', () => {
  const draft = createDraft({ path: '/tmp/long-issues.jsonl', product: 'codex' })
  const emit = (payload: object, at: number) => ingestLines(draft, line({ type: 'event_msg', timestamp: at, payload }), at)
  emit({ type: 'exec_command_end', command: 'npm test', exit_code: 1 }, NOW)
  for (let i = 0; i < 85; i++) emit({ type: 'exec_command_end', command: `echo ${i}`, exit_code: 0 }, NOW + i + 1)
  let session = publishDrafts([draft], NOW + 100).sessions[0]!
  expect(session.steps).toHaveLength(80)
  expect(session.attentions).toBeUndefined()
  emit({ type: 'exec_command_end', command: 'npm test', exit_code: 0 }, NOW + 101)
  session = publishDrafts([draft], NOW + 102).sessions[0]!
  expect(session.attentions ?? []).toEqual([])
})

it('skips unchanged discovered logs but retries errors and detects replacement and same-size rewrites', async () => {
  let content = line({ timestamp: NOW, type: 'event_msg', payload: { type: 'user_message', message: 'one' } })
  let stamp = 'first', identity = '1', fail = false
  const read = vi.fn(async (_path: string, offset: number) => {
    if (fail) return null
    const bytes = new TextEncoder().encode(content), part = bytes.slice(offset)
    return { data: part, version: String(bytes.length), size: bytes.length, bytes: part.length }
  })
  const bridge: MonitorBridge = {
    usage: async () => null,
    files: async () => [{ path: '/fixture.jsonl', product: 'codex', size: new TextEncoder().encode(content).length, stamp, identity }],
    health: async () => ({ codex: 'ok', antigravity: 'missing', claude: 'missing' }), read,
    readText: async () => null, subscribe: () => () => {},
  }
  const cursors = new Map<string, LogCursor>()
  await pollMonitor(bridge, cursors, NOW); await pollMonitor(bridge, cursors, NOW)
  expect(read).toHaveBeenCalledTimes(1)
  content += line({ timestamp: NOW + 1, type: 'event_msg', payload: { type: 'exec_command_end', command: 'npm test', exit_code: 1 } }); stamp = 'append'
  fail = true
  expect((await pollMonitor(bridge, cursors, NOW + 1)).health?.codex.status).toBe('error')
  fail = false
  expect((await pollMonitor(bridge, cursors, NOW + 2)).sessions[0]?.steps.at(-1)?.status).toBe('error')
  stamp = 'permission-change'; fail = true
  const denied = await pollMonitor(bridge, cursors, NOW + 2)
  expect(denied.health?.codex.status).toBe('error')
  expect(denied.sessions[0]?.steps.at(-1)?.status).toBe('error')
  expect(denied.sessions[0]?.steps.at(-1)?.label).toBe('npm test')
  fail = false
  expect((await pollMonitor(bridge, cursors, NOW + 2)).sessions[0]?.steps.at(-1)?.status).toBe('error')
  content = content.replace('npm test', 'npm lint'); stamp = 'rewrite'
  expect((await pollMonitor(bridge, cursors, NOW + 3)).sessions[0]?.steps.at(-1)?.label).toBe('npm lint')
  identity = '2'; content = line({ timestamp: NOW, type: 'event_msg', payload: { type: 'user_message', message: 'new' } }); stamp = 'replacement'
  expect((await pollMonitor(bridge, cursors, NOW + 4)).sessions[0]?.title).toBe('new')
})

it('avoids reading 90 unchanged files and reads only the changed file', async () => {
  const initial = line({ timestamp: NOW, type: 'event_msg', payload: { type: 'user_message', message: 'fixture' } })
  const bodies = Array.from({ length: 90 }, () => initial)
  const reads = vi.fn(async (path: string, offset: number) => {
    const body = bodies[Number(path.slice(1))]
    if (body === undefined) throw new Error(`Unknown fixture log: ${path}`)
    const bytes = new TextEncoder().encode(body)
    const part = bytes.slice(offset)
    return { data: part, bytes: part.length, version: String(bytes.length), size: bytes.length }
  })
  const bridge: MonitorBridge = {
    usage: async () => null,
    files: async () => bodies.map((body, index) => ({ path: `/${index}`, product: 'codex' as const, identity: '1', size: new TextEncoder().encode(body).length, stamp: String(body.length) })),
    read: reads, readText: async () => null, subscribe: () => () => {},
  }
  const cursors = new Map<string, LogCursor>()
  await pollMonitor(bridge, cursors, NOW); expect(reads).toHaveBeenCalledTimes(90)
  reads.mockClear(); await pollMonitor(bridge, cursors, NOW); expect(reads).not.toHaveBeenCalled()
  bodies[42] += line({ timestamp: NOW + 1, type: 'event_msg', payload: { type: 'exec_command_end', command: 'npm test', exit_code: 1 } })
  const snapshot = await pollMonitor(bridge, cursors, NOW + 1)
  expect(reads).toHaveBeenCalledTimes(1)
  expect(snapshot.sessions.find(session => session.id === 'codex:/42')?.steps.at(-1)?.status).toBe('error')
})

it('advances a large single-line tail and observes a later appended step', async () => {
  let body = line({ timestamp: NOW, type: 'session_meta', payload: { id: 'large' } }) + line({ type: 'noise', content: 'x'.repeat(2_000_000) })
  let stamp = 'initial'
  const read = vi.fn(async (_path: string, offset: number, max: number) => {
    const bytes = new TextEncoder().encode(body)
    const part = bytes.slice(offset, offset + max)
    return { data: part, version: String(bytes.length), size: bytes.length, bytes: part.length }
  })
  const bridge: MonitorBridge = {
    usage: async () => null,
    files: async () => [{ path: '/long.jsonl', product: 'codex', identity: '1', size: new TextEncoder().encode(body).length, stamp }],
    read, readText: async () => null, subscribe: () => () => {},
  }
  const cursors = new Map<string, LogCursor>()
  await pollMonitor(bridge, cursors, NOW)
  expect(cursors.get('/long.jsonl')?.offset).toBeGreaterThan(1_000_000)
  await pollMonitor(bridge, cursors, NOW)
  const afterInitial = read.mock.calls.length
  await pollMonitor(bridge, cursors, NOW)
  expect(read.mock.calls.length).toBe(afterInitial)
  body += line({ timestamp: NOW + 1, type: 'event_msg', payload: { type: 'exec_command_end', command: 'npm test', exit_code: 1 } }); stamp = 'appended'
  const snapshot = await pollMonitor(bridge, cursors, NOW + 1)
  expect(snapshot.sessions[0]?.steps.at(-1)?.status).toBe('error')
})

it('目录健康未知或检查失败时保留离开清单的游标，明确正常后才移除', async () => {
  const body = line({ type: 'session_meta', payload: { id: 'one' } })
  const log = listed({ product: 'codex', path: '/one' }, body.length)
  const healthy = { codex: 'ok', claude: 'ok', antigravity: 'ok' } as const
  const cursors = new Map<string, LogCursor>()
  const bridge = { files: async () => [log], read: async () => ({ data: Buffer.from(body), version: '1', size: body.length, bytes: body.length }), readText: async () => null }
  await pollMonitor(bridge, cursors, NOW)
  expect(cursors.get('/one')?.readFailed).toBe(false)
  const absent = { ...bridge, files: async () => [] }
  for (const status of [undefined, async () => null, async () => ({ ...healthy, failedSessionIds: ['codex:/one'] })]) {
    const snapshot = await pollMonitor(status ? { ...absent, health: status } : absent, cursors, NOW)
    expect(snapshot.sessions.map(session => session.id)).toEqual(['codex:/one'])
    expect(cursors.get('/one')?.readFailed).toBe(true)
  }
  await pollMonitor({ ...absent, health: async () => healthy }, cursors, NOW)
  expect(cursors.size).toBe(0)
})

it('新增目录作废在途空清单，随后扫描沿用原游标', async () => {
  vi.useFakeTimers()
  const body = line({ type: 'session_meta', payload: { id: 'one' } })
  const log = listed({ product: 'codex', path: '/one' }, body.length)
  const stale = Promise.withResolvers<MonitorLog[]>()
  const files = vi.fn(async () => [log])
  const report = vi.fn(async () => true)
  const read = vi.fn(async () => ({ data: Buffer.from(body), version: '1', size: body.length, bytes: body.length }))
  let changed: (revoked?: readonly string[]) => void = () => {}
  vi.stubGlobal('dshDesktop', { generationMonitor: {
    files, reportAttention: report, read, readText: async () => null, health: async () => ({ claude: 'ok', codex: 'ok', antigravity: 'ok' }),
    subscribe(listener: typeof changed) { changed = listener; return () => {} },
  } })
  const sizes: number[] = []
  const stop = startMonitor(snapshot => sizes.push(snapshot.sessions.length))
  try {
    await vi.advanceTimersByTimeAsync(0)
    expect(sizes).toEqual([1])
    files.mockImplementationOnce(() => stale.promise)
    changed()
    changed([])
    stale.resolve([])
    await vi.advanceTimersByTimeAsync(0)
    expect(sizes).not.toContain(0)
    expect(report).toHaveBeenCalledTimes(2)
    expect(read).toHaveBeenCalledOnce()
  } finally { stop(); vi.useRealTimers(); vi.unstubAllGlobals() }
})

it('有效卡超过 4096 张时，窗口保留全部，托盘收到按时间最新的 4096 张', async () => {
  const now = Date.now()
  const body = Array.from({ length: 4097 }, (_, i) => line({
    type: 'assistant', timestamp: new Date(now - i).toISOString(),
    message: { content: [{ type: 'tool_use', name: 'AskUserQuestion', id: 'q' + i }] },
  })).join('')
  const log = listed({ product: 'claude', path: '/many' }, body.length)
  const received = Promise.withResolvers<Parameters<NonNullable<MonitorBridge['reportAttention']>>[0]>()
  vi.stubGlobal('dshDesktop', { generationMonitor: {
    files: async () => [log], read: async (_path: string, offset: number, max: number) => {
      const text = body.slice(offset, offset + max)
      return { data: Buffer.from(text), version: '1', size: body.length, bytes: text.length }
    }, reportAttention: async (items: Parameters<typeof received.resolve>[0]) => { received.resolve(items); return true },
    readText: async () => null, subscribe: () => () => {},
  } })
  let latest: MonitorSnapshot | undefined
  const stop = startMonitor(snapshot => { latest = snapshot })
  try {
    const items = await received.promise
    expect(latest?.sessions[0]?.attentions).toHaveLength(4097)
    expect(items).toHaveLength(4096)
    let offset = 0
    const expected = body.split('\n').slice(0, 4096).map(line => {
      const id = `approval:/many:question:byte:${offset}:0`
      offset += Buffer.byteLength(line) + 1
      return id
    })
    expect(items.map(item => item.issueId)).toEqual(expected)
  } finally { stop(); vi.unstubAllGlobals() }
})

describe('readWindowLines', () => {
  it('Claude 读取未换行记录时文件仍在追加，留待下一轮而不算读取失败', async () => {
    const text = '{"type":"assistant","message":{"content":"写到一半'
    const data = new TextEncoder().encode(text)
    const bytes = data.length
    const chunk = { data, bytes, size: bytes + 100, sizeBeforeGrowth: bytes, grew: true, version: 'v2' }
    const bridge = { read: async () => { throw new Error('不应续读下一窗') } }
    const lines = await readWindowLines(bridge as never, '/log.jsonl', 0, chunk as never, 'claude')
    expect(lines).toMatchObject({ complete: '', advance: 0, pending: true })
  })
})

it('上报非原生项 summary（首句或错误标签、脱敏且限 60 码点），原生项不带 summary', async () => {
  vi.useFakeTimers()
  const now = Date.parse('2026-12-16T04:00:00Z')
  vi.setSystemTime(now)
  const longQuestion = '长'.repeat(70) + '？'
  const filesByPath = new Map<string, string>([
    ['/ask.jsonl', [
      line({ type: 'user', timestamp: now - 2000, cwd: '/work/demo', entrypoint: 'cli', message: { content: '发布' } }),
      line({ type: 'assistant', timestamp: now - 1000, cwd: '/work/demo', entrypoint: 'cli', message: {
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: '\u0007先确认 api_key="sk-secret-1234567890" 需要发布吗？\n第二行不该进入摘要？' }],
      } }),
    ].join('')],
    ['/long.jsonl', [
      line({ type: 'user', timestamp: now - 2000, cwd: '/work/long', entrypoint: 'cli', message: { content: '继续' } }),
      line({ type: 'assistant', timestamp: now - 1000, cwd: '/work/long', entrypoint: 'cli', message: {
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: longQuestion }],
      } }),
    ].join('')],
    ['/code.jsonl', [
      line({ type: 'user', timestamp: now - 2000, cwd: '/work/code', entrypoint: 'cli', message: { content: '继续' } }),
      line({ type: 'assistant', timestamp: now - 1000, cwd: '/work/code', entrypoint: 'cli', message: {
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: '「保留？」和 a!=b 都要改吗？选好告诉我，要改吗？' }],
      } }),
    ].join('')],
    ['/err.jsonl', [
      line({ type: 'session_meta', timestamp: now - 2000, payload: { id: 'codex-err', cwd: '/work/pay', source: 'exec' } }),
      line({ type: 'turn.failed', timestamp: now - 1000, error: { message: 'quota exceeded' } }),
    ].join('')],
    ['/stopped.jsonl', [
      line({ type: 'session_meta', timestamp: now - 2000, payload: { id: 'codex-stop', cwd: '/work/pay', source: 'cli' } }),
      line({ type: 'turn.failed', timestamp: now - 1000, error: { message: 'quota exceeded' } }),
    ].join('')],
    ['/native.jsonl', [
      line({ type: 'assistant', timestamp: now - 1000, cwd: '/work/ui', message: {
        content: [{ type: 'tool_use', name: 'AskUserQuestion', id: 'q1', input: { questions: [{ question: '选哪个？' }] } }],
      } }),
    ].join('')],
  ])
  const logs: MonitorLog[] = [
    listed({ product: 'claude', path: '/ask.jsonl' }, Buffer.byteLength(filesByPath.get('/ask.jsonl')!)),
    listed({ product: 'claude', path: '/long.jsonl' }, Buffer.byteLength(filesByPath.get('/long.jsonl')!)),
    listed({ product: 'claude', path: '/code.jsonl' }, Buffer.byteLength(filesByPath.get('/code.jsonl')!)),
    listed({ product: 'codex', path: '/err.jsonl' }, Buffer.byteLength(filesByPath.get('/err.jsonl')!)),
    listed({ product: 'codex', path: '/stopped.jsonl' }, Buffer.byteLength(filesByPath.get('/stopped.jsonl')!)),
    listed({ product: 'claude', path: '/native.jsonl' }, Buffer.byteLength(filesByPath.get('/native.jsonl')!)),
  ]
  const report = vi.fn<NonNullable<MonitorBridge['reportAttention']>>(async () => true)
  vi.stubGlobal('dshDesktop', { generationMonitor: {
    files: async () => logs,
    read: async (path: string, offset: number, max: number) => {
      const text = filesByPath.get(path) ?? ''
      const buf = Buffer.from(text).subarray(offset, offset + max)
      return { data: buf, bytes: buf.length, size: Buffer.byteLength(text), version: '1' }
    },
    usage: async () => null,
    reportAttention: report,
    readText: async () => null,
    health: async () => ({ claude: 'ok', codex: 'ok', antigravity: 'ok' }),
    subscribe: () => () => {},
  } })
  const stop = startMonitor(() => {})
  try {
    await vi.advanceTimersByTimeAsync(0)
    const items = report.mock.lastCall?.[0] ?? []
    const ask = items.find(item => item.sessionId === 'claude:/ask.jsonl')
    const long = items.find(item => item.sessionId === 'claude:/long.jsonl')
    const err = items.find(item => item.sessionId === 'codex:/err.jsonl')
    const stopped = items.find(item => item.sessionId === 'codex:/stopped.jsonl')
    const native = items.find(item => item.sessionId === 'claude:/native.jsonl')
    expect(ask?.summary).toBe('先确认 api_key=[redacted:credential] 需要发布吗？')
    expect(ask?.summary).not.toContain('第二行')
    expect(Array.from(long?.summary ?? '')).toHaveLength(60)
    expect(items.find(item => item.sessionId === 'claude:/code.jsonl')?.summary).toBe('「保留？」和 a!=b 都要改吗？')
    expect(err?.summary).toBe('额度不足')
    expect(stopped).toMatchObject({ kind: 'approval', summary: '额度用完', stopped: { reason: 'quota' } })
    expect(native?.nativeKind).toBe('question')
    expect(native?.summary).toBeUndefined()
  } finally { stop(); vi.useRealTimers(); vi.unstubAllGlobals() }
})

it('上报最近 10 分钟内正常结束的会话，排除子会话、非交互、派活、未确认、有问题和在跑的会话，滑出窗口后重算且限 50 条', async () => {
  vi.useFakeTimers()
  const now = Date.parse('2026-12-16T05:00:00Z')
  vi.setSystemTime(now)
  const filesByPath = new Map<string, string>()
  const add = (product: MonitorLog['product'], path: string, rows: object[]) => {
    filesByPath.set(path, rows.map(row => line(row)).join(''))
    return listed({ product, path }, Buffer.byteLength(filesByPath.get(path)!))
  }
  const logs: MonitorLog[] = [
    // 正常完成（应上报）
    add('codex', '/ok.jsonl', [
      { type: 'session_meta', timestamp: now - 60_000, payload: { id: 'main', cwd: '/work/alpha', source: 'cli' } },
      { type: 'event_msg', timestamp: now - 30_000, payload: { type: 'task_complete' } },
    ]),
    // 超过 10 分钟（不报）
    add('codex', '/old.jsonl', [
      { type: 'session_meta', timestamp: now - 700_000, payload: { id: 'old', cwd: '/work/old', source: 'cli' } },
      { type: 'event_msg', timestamp: now - 600_001, payload: { type: 'task_complete' } },
    ]),
    // 子会话（排除）
    add('codex', '/sub.jsonl', [
      { type: 'session_meta', timestamp: now - 50_000, payload: { id: 'child', parent_id: 'main', cwd: '/work/alpha', source: 'subagent' } },
      { type: 'event_msg', timestamp: now - 20_000, payload: { type: 'task_complete' } },
    ]),
    // nonInteractive（排除）
    add('claude', '/sdk.jsonl', [
      { type: 'user', timestamp: now - 50_000, cwd: '/work/sdk', entrypoint: 'sdk-cli', message: { content: '跑一次' } },
      { type: 'assistant', timestamp: now - 20_000, cwd: '/work/sdk', entrypoint: 'sdk-cli', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: '好了' }] } },
    ]),
    // hubDispatched（排除）
    add('codex', '/hub.jsonl', [
      { type: 'session_meta', timestamp: now - 50_000, payload: { id: 'hub', cwd: '/work/hub', source: 'cli' } },
      { type: 'response_item', timestamp: now - 40_000, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Agent 自动化中台按规则「规则甲」把这件活派给你' }] } },
      { type: 'event_msg', timestamp: now - 20_000, payload: { type: 'task_complete' } },
    ]),
    // awaitingCodexMeta（前 10 秒内排除）
    add('codex', '/nometa.jsonl', [
      { type: 'event_msg', timestamp: now - 35_000, payload: { type: 'task_complete' } },
    ]),
    // Codex 一次性后台运行（排除）
    add('codex', '/exec.jsonl', [
      { type: 'session_meta', timestamp: now - 40_000, payload: { id: 'exec', cwd: '/work/exec', source: 'exec', originator: 'codex_exec' } },
      { type: 'event_msg', timestamp: now - 30_000, payload: { type: 'task_complete' } },
    ]),
    // 有待处理问题（排除）
    add('claude', '/question.jsonl', [
      { type: 'user', timestamp: now - 40_000, cwd: '/work/q', entrypoint: 'cli', message: { content: '处理' } },
      { type: 'assistant', timestamp: now - 20_000, cwd: '/work/q', entrypoint: 'cli', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: '要继续吗？' }] } },
    ]),
    // 在跑的会话（上一轮完成但新一轮正在跑，排除）
    add('codex', '/running.jsonl', [
      { type: 'session_meta', timestamp: now - 40_000, payload: { id: 'run', cwd: '/work/run', source: 'cli' } },
      { type: 'event_msg', timestamp: now - 30_000, payload: { type: 'task_complete' } },
      { type: 'event_msg', timestamp: now - 1_000, payload: { type: 'task_started' } },
    ]),
  ]
  const report = vi.fn<NonNullable<MonitorBridge['reportAttention']>>(async () => true)
  let wake: () => void = () => {}
  vi.stubGlobal('dshDesktop', { generationMonitor: {
    files: async () => logs,
    read: async (path: string, offset: number, max: number) => {
      const text = filesByPath.get(path) ?? ''
      const buf = Buffer.from(text).subarray(offset, offset + max)
      return { data: buf, bytes: buf.length, size: Buffer.byteLength(text), version: '1' }
    },
    usage: async () => null,
    reportAttention: report,
    readText: async () => null,
    health: async () => ({ claude: 'ok', codex: 'ok', antigravity: 'ok' }),
    subscribe: (listener: () => void) => { wake = listener; return () => {} },
  } })
  const stop = startMonitor(() => {})
  try {
    await vi.advanceTimersByTimeAsync(0)
    expect(report.mock.lastCall?.[4]).toEqual([{
      sessionId: 'codex:/ok.jsonl',
      source: 'codex',
      project: 'alpha',
      at: now - 30_000,
    }])

    // 推进到超过 10 分钟后，lastReport 失效并重算，滑出窗口的完成项不再上报。
    vi.setSystemTime(now - 30_000 + 10 * 60_000 + 1)
    wake()
    await vi.advanceTimersByTimeAsync(0)
    expect(report.mock.lastCall?.[4]).toEqual([])
  } finally { stop(); vi.useRealTimers(); vi.unstubAllGlobals() }
})

it('中止、拒答、截断、待答和续跑未完的会话不算做完，同一轮的两条结束记录只算一次，项目名取提问时的目录', async () => {
  vi.useFakeTimers()
  const now = Date.parse('2026-12-16T05:00:00Z')
  vi.setSystemTime(now)
  const texts = new Map<string, string>()
  const add = (product: MonitorLog['product'], path: string, rows: object[]) => {
    texts.set(path, rows.map(row => line(row)).join(''))
    return listed({ product, path }, Buffer.byteLength(texts.get(path)!))
  }
  const user = (cwd: string, ago: number) => ({ type: 'user', timestamp: now - ago, cwd, entrypoint: 'cli', message: { content: '处理' } })
  const reply = (cwd: string, ago: number, text: string, stop = 'end_turn') =>
    ({ type: 'assistant', timestamp: now - ago, cwd, entrypoint: 'cli', message: { stop_reason: stop, content: [{ type: 'text', text }] } })
  const duration = (cwd: string, ago: number) => ({ type: 'system', subtype: 'turn_duration', timestamp: now - ago, cwd })
  const codex = (id: string, types: string[]) => [
    { type: 'session_meta', timestamp: now - 60_000, payload: { id, cwd: '/work/' + id, source: 'cli' } },
    ...types.map((type, i) => ({ type: 'event_msg', timestamp: now - 50_000 + i * 1000, payload: { type } })),
  ]
  const logs = [
    add('codex', '/aborted.jsonl', codex('aborted', ['task_started', 'task_complete', 'task_started', 'turn_aborted'])),
    add('codex', '/resumed.jsonl', codex('resumed', ['task_started', 'task_complete'])),
    add('claude', '/refusal.jsonl', [user('/work/r', 40_000), reply('/work/r', 30_000, '不行。', 'refusal'), duration('/work/r', 29_000)]),
    add('claude', '/cut.jsonl', [user('/work/c', 40_000), reply('/work/c', 30_000, '写到一半', 'max_tokens'), duration('/work/c', 29_000)]),
    add('claude', '/asked.jsonl', [user('/work/same', 50_000), reply('/work/same', 45_000, '要继续发布吗？')]),
    add('claude', '/newer.jsonl', [user('/work/same', 20_000)]),
    add('claude', '/moved.jsonl', [user('/work/甲', 40_000), reply('/work/甲', 30_000, '要发布吗？'), duration('/work/乙', 29_000)]),
    add('claude', '/fine.jsonl', [user('/work/fine', 40_000), reply('/work/fine', 30_000, '好了。'), duration('/work/fine', 15_000)]),
  ]
  const report = vi.fn<NonNullable<MonitorBridge['reportAttention']>>(async () => true)
  let push: (task: ChatTask) => void = () => {}
  vi.stubGlobal('dshDesktop', { generationMonitor: {
    files: async () => logs,
    read: async (path: string, offset: number, max: number) => {
      const all = Buffer.from(texts.get(path) ?? '')
      const data = all.subarray(offset, offset + max)
      return { data, bytes: data.length, size: all.length, version: '1' }
    },
    usage: async () => null, reportAttention: report, readText: async () => null,
    health: async () => ({ claude: 'ok', codex: 'ok', antigravity: 'ok' }), subscribe: () => () => {},
    chat: { state: async () => ({ agents: [], tasks: [] }), send: async () => ({}), subscribe: (listener: typeof push) => { push = listener; return () => {} } },
  } })
  const stop = startMonitor(() => {})
  const task: ChatTask = { taskId: 't', requestId: 'r', mode: 'resume', agent: 'codex', sessionId: 'codex:/resumed.jsonl', phase: 'sent', delivered: true, startedAt: now - 55_000 }
  push(task)
  try {
    await vi.advanceTimersByTimeAsync(0)
    const done = () => report.mock.lastCall?.[4]?.map(item => [item.sessionId, item.at])
    expect(done()).toEqual([['claude:/fine.jsonl', now - 30_000]])
    expect(report.mock.lastCall?.[0].find(item => item.sessionId === 'claude:/moved.jsonl')?.project).toBe('甲')
    push({ ...task, phase: 'failed', exitCode: 1, endedAt: now })
    await vi.advanceTimersByTimeAsync(1000)
    expect(done()).toHaveLength(1)
    expect(report.mock.lastCall?.[0].find(item => item.sessionId === task.sessionId)?.summary).toBe('续跑失败')
    push({ ...task, phase: 'done', exitCode: 0, endedAt: now + 1000 })
    await vi.advanceTimersByTimeAsync(1000)
    expect(done()).toContainEqual([task.sessionId, now - 49_000])
  } finally { stop(); vi.useRealTimers(); vi.unstubAllGlobals() }
})

it('正常结束的会话超过 50 条时只上报最新的 50 条', async () => {
  vi.useFakeTimers()
  const now = Date.parse('2026-12-16T06:00:00Z')
  vi.setSystemTime(now)
  const filesByPath = new Map<string, string>()
  const logs: MonitorLog[] = Array.from({ length: 55 }, (_, i) => {
    const path = `/done-${i}.jsonl`
    const text = [
      line({ type: 'session_meta', timestamp: now - 100_000, payload: { id: `done-${i}`, cwd: `/work/p${i}`, source: 'cli' } }),
      line({ type: 'event_msg', timestamp: now - (60 - i) * 1000, payload: { type: 'task_complete' } }),
    ].join('')
    filesByPath.set(path, text)
    return listed({ product: 'codex', path }, Buffer.byteLength(text))
  })
  const report = vi.fn<NonNullable<MonitorBridge['reportAttention']>>(async () => true)
  vi.stubGlobal('dshDesktop', { generationMonitor: {
    files: async () => logs,
    read: async (path: string, offset: number, max: number) => {
      const text = filesByPath.get(path) ?? ''
      const buf = Buffer.from(text).subarray(offset, offset + max)
      return { data: buf, bytes: buf.length, size: Buffer.byteLength(text), version: '1' }
    },
    usage: async () => null,
    reportAttention: report,
    readText: async () => null,
    health: async () => ({ claude: 'ok', codex: 'ok', antigravity: 'ok' }),
    subscribe: () => () => {},
  } })
  const stop = startMonitor(() => {})
  try {
    await vi.advanceTimersByTimeAsync(0)
    const completions = report.mock.lastCall?.[4] ?? []
    expect(completions).toHaveLength(50)
    expect(completions[0]?.sessionId).toBe('codex:/done-54.jsonl')
    expect(completions[49]?.sessionId).toBe('codex:/done-5.jsonl')
  } finally { stop(); vi.useRealTimers(); vi.unstubAllGlobals() }
})

it('读取结果独立保存，空白、码元边界和旧截断位置的详情预览逐字一致', () => {
  const preview = (value: string) => {
    const text = value.replace(/\s+/gu, ' ').trim()
    return text.length > 96 ? text.slice(0, 96) + '…' : text
  }
  const draft = createDraft({ path: '/demo', product: 'codex' })
  const inputs = [' \t\n', ' 空  白\n🙂', '汉'.repeat(96), '文'.repeat(95) + '😀',
    'x'.repeat(95) + '\t\n末', ' '.repeat(79_998) + '尾😀文', '\u3000'.repeat(80_001) + '不可见',
    '  开头  \n' + '正文 '.repeat(40000)]
  for (const [i, content] of inputs.entries()) {
    const path = 'p' + i
    ingestLines(draft, line({ type: 'response_item', payload: {
      type: 'function_call', name: 'read_file', arguments: JSON.stringify({ path, content }),
    } }), NOW)
    const read = draft.reads[i]!
    expect(read.path).toBe(path)
    expect(read.at).toBe(NOW)
    expect(read.content.length).toBeGreaterThan(0)
    expect(read.content.length).toBeLessThanOrEqual(97)
    expect(preview(read.content)).toBe(preview(content.slice(0, 80_000)))
  }
})

it('多个大日志同时续读，每份都能推进，半行在追加换行后只解析一次', async () => {
  const header = line({ type: 'user', timestamp: NOW, message: { content: 'start' } })
  const middle = line({ type: 'system', pad: 'x'.repeat(100_000) }).repeat(200)
  const end = line({ type: 'assistant', timestamp: NOW, message: { content: [{ type: 'text', text: 'done' }] } })
  let bytes = Buffer.from(header + middle + end.slice(0, -4))
  const paths = ['/one', '/two', '/three']
  const cache = {}, cursors = new Map<string, LogCursor>()
  const bridge = {
    files: async () => paths.map(path => listed({ path, product: 'claude' }, bytes.length)),
    read: async (_path: string, offset: number, max: number) => {
      const data = bytes.subarray(offset, offset + max)
      return { data, bytes: data.length, size: bytes.length, version: String(bytes.length) }
    }, readText: async () => null,
  }
  const scan = () => pollMonitor(bridge, cursors, NOW, undefined, cache)
  await scan()
  const progress = paths.map(path => cursors.get(path)!.middle!.scan.position)
  await scan()
  for (const [i, path] of paths.entries()) {
    const pending = cursors.get(path)!.middle
    if (pending) expect(pending.scan.position).toBeGreaterThan(progress[i]!)
  }
  for (let i = 0; i < 4 && paths.some(path => cursors.get(path)!.middle); i++) await scan()
  expect(paths.every(path => !cursors.get(path)!.middle)).toBe(true)
  expect((await scan()).failedSessionIds).toEqual(paths.map(path => 'claude:' + path))
  bytes = Buffer.concat([bytes, Buffer.from(end.slice(-4))])
  const done = await scan()
  expect(done.failedSessionIds).toEqual([])
  expect(done.sessions.map(session => session.replyCount)).toEqual([1, 1, 1])
  expect(await scan()).toBe(done)
})

it('清单单项变化只读对应游标，改写、替换、删除和跨日后重算重复用量', async () => {
  const logs = new Map<string, { file: MonitorLog; data: Buffer }>()
  const cache = {}, cursors = new Map<string, LogCursor>()
  let version = 0
  function set(path: string, product: 'claude' | 'codex', tokens: number, identity = path) {
    const timestamp = NOW - tokens
    const data = Buffer.from(product === 'claude'
      ? line({ type: 'assistant', timestamp, message: { id: 'shared', usage: { input_tokens: tokens } } })
      : line({ type: 'session_meta', payload: { id: 'shared' } }) + line({ type: 'event_msg', timestamp,
        payload: { type: 'token_count', info: { total_token_usage: { total_tokens: tokens } } } }))
    logs.set(path, { data, file: { ...listed({ path, product }, data.length, String(++version)), identity } })
  }
  const bridge = {
    files: async () => Array.from(logs.values(), entry => entry.file),
    health: async () => ({ claude: 'ok', codex: 'ok', antigravity: 'ok' } as const),
    read: async (path: string, offset: number) => {
      const { data, file } = logs.get(path)!
      return { data: data.subarray(offset), bytes: data.length - offset, size: data.length, version: file.stamp }
    }, readText: async () => null,
  }
  const scan = (now = NOW) => pollMonitor(bridge, cursors, now, undefined, cache)
  set('/a', 'claude', 90)
  set('/b', 'claude', 70)
  set('/c', 'codex', 80)
  set('/d', 'codex', 60)
  expect((await scan()).usage).toMatchObject({ claude: { todayTokens: 90 }, codex: { tokens: 80 } })
  const unchanged = vi.spyOn(cursors.get('/b')!.draft.claudeUsage, Symbol.iterator)
  logs.delete('/a')
  set('/a', 'claude', 30)
  const changed = await scan()
  expect(unchanged).not.toHaveBeenCalled()
  expect(changed.usage?.claude?.todayTokens).toBe(70)
  set('/c', 'codex', 10, 'replacement')
  expect((await scan()).usage?.codex?.tokens).toBe(60)
  logs.delete('/b')
  logs.delete('/d')
  expect((await scan()).usage).toMatchObject({ claude: { todayTokens: 30 }, codex: { tokens: 10 } })
  expect((await scan(NOW + 86_400_000)).usage?.claude).toBeUndefined()
  expect((await scan()).usage?.claude?.todayTokens).toBe(30)
})

it('logUsage 遇到相同草稿编号时保留会话和消息各自的最大用量', () => {
  const codex = [100, 25].map(usageTokens => ({ ...createDraft({ product: 'codex', path: 'a' }), usageTokens }))
  const claude = [50, 30].map(tokens => {
    const draft = createDraft({ product: 'claude', path: 'b' })
    draft.claudeUsage.set('m', { at: NOW, tokens })
    return draft
  })
  claude[0]!.claudeUsage.set('n', { at: NOW, tokens: 7 })
  expect(logUsage([...codex, ...claude], NOW)).toMatchObject({ codex: { tokens: 100 }, claude: { todayTokens: 57 } })
})
