import { appendFile, lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ChatOutput, classify } from '../../src/main/chat-output.ts'
import { classifyCommand, classifyDispatchReason, Dispatch, type DispatchProcessInfo } from '../../src/main/dispatch.ts'
import { Groups } from '../../src/main/groups.ts'
import { standaloneFixture } from './monitor-standalone-fixture.ts'

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return { ...fs, open: vi.fn(fs.open), readdir: vi.fn(fs.readdir), lstat: vi.fn(fs.lstat) }
})

const BASE_SEC = 1_760_000_000
const BASE_MS = BASE_SEC * 1000
const tempRoots: string[] = []

async function makeTempHome(installScripts = true): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dispatch-test-'))
  tempRoots.push(dir)
  if (installScripts) {
    await mkdir(join(dir, 'agent-tools', 'runs'), { recursive: true })
    await mkdir(join(dir, 'bin'), { recursive: true })
    await writeFile(join(dir, 'bin', 'codex-worker'), '#!/bin/bash\n')
  }
  return dir
}

async function createRun(
  home: string,
  script: string,
  runName: string,
  meta: Partial<{ script: string; pid: number; startedAt: number; session: string; dir: string; model: string; parent: string; context: number }> | null,
  files: Record<string, string> = {},
): Promise<string> {
  const dir = join(home, 'agent-tools', 'runs', script, runName)
  await mkdir(dir, { recursive: true })
  if (meta !== null) {
    await writeFile(join(dir, 'dispatch.json'), JSON.stringify({
      script,
      pid: Number(runName.split('-').at(-1)),
      startedAt: BASE_SEC,
      session: 'sess-a',
      dir: '/work/demo-app',
      model: 'test-model',
      parent: '',
      ...meta,
    }))
  }
  for (const [name, content] of Object.entries(files)) {
    await writeFile(join(dir, name), content)
  }
  return dir
}

/** Codex 派活记录：进度文件和脚本记下的「时间 大小」。 */
function codexEvents(entries: readonly (readonly [number, Record<string, unknown>])[]): Record<string, string> {
  let body = '', clock = ''
  for (const [at, item] of entries) {
    body += JSON.stringify({ type: 'item.completed', item }) + '\n'
    clock += `${at / 1000} ${Buffer.byteLength(body)}\n`
  }
  return { 'events.jsonl': body, clock }
}
const say = (text: string) => ({ type: 'agent_message', text })
const ran = (command: string, exit_code = 0) => ({ type: 'command_execution', command: `/bin/zsh -lc '${command}'`, exit_code, status: exit_code ? 'failed' : 'completed' })
const edited = (paths: readonly string[], status = 'completed') => ({ type: 'file_change', changes: paths.map(path => ({ path, kind: 'update' })), status })

async function writeTranscript(home: string, id: string, lines: readonly string[]): Promise<string> {
  const dir = join(home, '.gemini', 'antigravity-cli', 'brain', id, '.system_generated', 'logs')
  await mkdir(dir, { recursive: true })
  const file = join(dir, 'transcript.jsonl')
  await writeFile(file, lines.join('\n') + '\n')
  return file
}

function iso(ms: number): string {
  return new Date(ms).toISOString()
}

afterEach(async () => {
  vi.mocked(open).mockClear()
  vi.mocked(lstat).mockClear()
  vi.mocked(readdir).mockClear()
  while (tempRoots.length) {
    await rm(tempRoots.pop()!, { recursive: true, force: true })
  }
})

describe('Dispatch 派活记录与原生步骤', () => {
  it('没装派活脚本或 runs 目录缺失时返回 null', async () => {
    const emptyHome = await makeTempHome(false)
    expect(await new Dispatch({ home: emptyHome, now: () => BASE_MS }).state()).toBeNull()

    await mkdir(join(emptyHome, 'agent-tools', 'runs'), { recursive: true })
    expect(await new Dispatch({ home: emptyHome, now: () => BASE_MS }).state()).toBeNull()

    await mkdir(join(emptyHome, 'bin'), { recursive: true })
    await writeFile(join(emptyHome, 'bin', 'codex-worker'), '#!/bin/bash\n')
    expect(await new Dispatch({ home: emptyHome, now: () => BASE_MS }).state()).toEqual({ at: BASE_MS, runs: [] })
  })

  it('解析各脚本记录、角色、标题、步骤分类、截断与 200KB 上限', async () => {
    const home = await makeTempHome()
    const cidAgy = '33333333-3333-4333-8333-333333333333'
    const cidAsk = '44444444-4444-4444-8444-444444444444'

    const longSay = '说明'.repeat(250) + '\n第二行'
    const longCmd = 'echo ' + 'x'.repeat(200)
    const longTitle = '【写代码任务】' + '标'.repeat(45) + '。'

    // 1. codex-worker（写模式 + 超过 6 步验证快照与详情裁剪 + 200KB 上限）
    const hugeReport = '回'.repeat(100_000) // ~300 KB UTF-8
    await createRun(home, 'codex-worker', '20251009-000010-101', { startedAt: BASE_SEC - 10, pid: 101 }, {
      'task.md': longTitle + '\n详情内容',
      'report.md': hugeReport,
      'exit': `0 ${BASE_SEC}`,
      ...codexEvents([
        [BASE_MS - 9000, say(longSay)],
        [BASE_MS - 8000, ran('git diff main...HEAD')],
        [BASE_MS - 7000, edited(['/repo/src/a.ts', '/repo/src/b.ts'])],
        [BASE_MS - 6000, edited(['/repo/src/a.ts'])],
        [BASE_MS - 5000, ran('pnpm exec vitest run tests/main')],
        [BASE_MS - 4000, ran('rg -n foo src/')],
        [BASE_MS - 3000, ran(longCmd, 1)],
      ]),
    })

    // 2. codex-worker 只读模式
    await createRun(home, 'codex-worker', '20251009-000011-102', { startedAt: BASE_SEC - 9, pid: 102 }, {
      'task.md': '【只读任务】只查不改：不改任何文件。\n\n「排查连接泄漏。」\n更多细节',
      'exit': `0 ${BASE_SEC - 2}`,
    })

    // 3. codex-review（退出码 2 和 3 均算 done，标题用「审查 <目录名>」）
    await createRun(home, 'codex-review', '20251009-000012-103', { startedAt: BASE_SEC - 8, pid: 103, dir: '/work/my-service' }, {
      'exit': `2 ${BASE_SEC - 1}`,
      'report.md': '发现问题',
    })
    await createRun(home, 'codex-review', '20251009-000013-104', { startedAt: BASE_SEC - 7, pid: 104, dir: '/work/other-app' }, {
      'exit': `3 ${BASE_SEC - 1}`,
    })

    // 4. codex-browser
    await createRun(home, 'codex-browser', '20251009-000014-105', { startedAt: BASE_SEC - 6, pid: 105, dir: '/work/browser-dir' }, {
      'task.md': '检查网页控制台状态。',
      ...codexEvents([[BASE_MS - 5000, say('已抓取页面结果')]]),
      'exit': `0 ${BASE_SEC - 1}`,
    })

    // 5. agy-worker
    await createRun(home, 'agy-worker', '20251009-000015-106', { startedAt: BASE_SEC - 5, pid: 106 }, {
      'task.md': '【写代码任务】只改这个工作树里完成任务需要的文件。\n\n实现派活后台。',
      'events.jsonl': JSON.stringify({ event: 'init', conversation_id: cidAgy }) + '\n',
      'exit': `0 ${BASE_SEC - 1}`,
    })
    await writeTranscript(home, cidAgy, [
      JSON.stringify({ type: 'USER_INPUT', created_at: iso(BASE_MS - 5000), content: '实现派活后台' }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: iso(BASE_MS - 4000),
        content: '先读代码\n再修改',
        tool_calls: [
          { name: 'read_file', args: { Path: '/repo/src/main/main.ts' } },
          { name: 'edit_file', args: { Path: '/repo/src/main/dispatch.ts' } },
          { name: 'run_command', args: { CommandLine: JSON.stringify('pnpm typecheck') } },
        ],
      }),
      JSON.stringify({ type: 'GENERIC', status: 'DONE' }),
      JSON.stringify({ type: 'GENERIC', status: 'DONE' }),
      JSON.stringify({ type: 'GENERIC', status: 'DONE', exit_code: 0 }),
    ])

    // 6. agy-ask-copy / research
    await createRun(home, 'agy-ask-copy', '20251009-000016-107', { startedAt: BASE_SEC - 4, pid: 107 }, {
      'prompt.md': '【文案和交互顾问】这是说明。\n可以读 /work 里的代码和文件，不要改任何东西。\n回答：按格式输出。用中文。\n\n优化空状态提示语！',
      'answer.md': '建议改为简短表达',
      'exit': `0 ${BASE_SEC - 1}`,
    })
    await writeTranscript(home, cidAsk, [
      JSON.stringify({ type: 'USER_INPUT', created_at: iso(BASE_MS - 3000), content: '【文案和交互顾问】...\n优化空状态提示语！' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: iso(BASE_MS - 2000), content: '给出三处文案建议' }),
    ])
    await createRun(home, 'agy-ask-research', '20251009-000017-108', { startedAt: BASE_SEC - 3, pid: 108 }, {
      'prompt.md': '【联网调研】说明。用中文。\n\n调研 Electron 窗口事件行为',
      'exit': `143 ${BASE_SEC - 1}`,
    })

    const dispatch = new Dispatch({ home, now: () => BASE_MS })
    const snap = await dispatch.state()
    expect(snap).not.toBeNull()
    expect(snap!.runs.map(r => r.id)).toEqual([
      'agy-ask-research/20251009-000017-108',
      'agy-ask-copy/20251009-000016-107',
      'agy-worker/20251009-000015-106',
      'codex-browser/20251009-000014-105',
      'codex-review/20251009-000013-104',
      'codex-review/20251009-000012-103',
      'codex-worker/20251009-000011-102',
      'codex-worker/20251009-000010-101',
    ])

    const byId = new Map(snap!.runs.map(r => [r.id, r]))
    const writeRun = byId.get('codex-worker/20251009-000010-101')!
    expect(writeRun.agent).toBe('codex')
    expect(writeRun.role).toBe('write')
    expect(Array.from(writeRun.title).length).toBe(40)
    expect(writeRun.title.endsWith('…')).toBe(true)
    expect(writeRun.files).toBe(2) // a.ts 改两次 + b.ts 改一次 = 2 个不同文件
    expect(writeRun.steps).toHaveLength(6) // 快照只带最近 6 步

    const detail = await dispatch.detail('codex-worker/20251009-000010-101')
    expect(detail).not.toBeNull()
    expect(detail!.run.steps).toHaveLength(8) // 1 say + 1 read + 2 edit + 1 edit + 1 test + 1 read + 1 command
    expect(detail!.run.steps[0]).toMatchObject({ at: BASE_MS - 9000, kind: 'say' })
    expect(Array.from(detail!.run.steps[0]!.text).length).toBe(400)
    expect(detail!.run.steps[0]!.text).not.toContain('\n')
    expect(detail!.run.steps[1]).toMatchObject({ kind: 'read', text: 'git diff main...HEAD', ok: true })
    expect(detail!.run.steps[2]).toMatchObject({ kind: 'edit', text: 'a.ts', ok: true })
    expect(detail!.run.steps[3]).toMatchObject({ kind: 'edit', text: 'b.ts', ok: true })
    expect(detail!.run.steps[5]).toMatchObject({ kind: 'test', text: 'pnpm exec vitest run tests/main', ok: true })
    expect(detail!.run.steps[6]).toMatchObject({ kind: 'read', text: 'rg -n foo src/', ok: true })
    expect(detail!.run.steps[7]!.kind).toBe('command')
    expect(detail!.run.steps[7]!.ok).toBe(false)
    expect(Array.from(detail!.run.steps[7]!.text).length).toBe(160)
    expect(Buffer.byteLength(detail!.report, 'utf8')).toBeLessThanOrEqual(200 * 1024)
    expect(detail!.report).not.toContain('\uFFFD')

    expect(byId.get('codex-worker/20251009-000011-102')).toMatchObject({ role: 'read', title: '排查连接泄漏', state: 'done' })
    expect(byId.get('codex-review/20251009-000012-103')).toMatchObject({ role: 'review', title: '审查 my-service', state: 'done' })
    expect(byId.get('codex-review/20251009-000013-104')).toMatchObject({ role: 'review', title: '审查 other-app', state: 'done' })
    expect(byId.get('codex-browser/20251009-000014-105')).toMatchObject({
      agent: 'codex', role: 'browse', title: '检查网页控制台状态',
      steps: [{ kind: 'say', text: '已抓取页面结果' }],
    })
    expect(byId.get('agy-worker/20251009-000015-106')).toMatchObject({
      agent: 'antigravity', role: 'write', title: '实现派活后台', files: 1,
      steps: [
        { kind: 'say', text: '先读代码 再修改' },
        { kind: 'read', text: 'main.ts', ok: true },
        { kind: 'edit', text: 'dispatch.ts', ok: true },
        { kind: 'test', text: 'pnpm typecheck', ok: true },
      ],
    })
    expect(byId.get('agy-ask-copy/20251009-000016-107')).toMatchObject({
      agent: 'antigravity', role: 'copy', title: '优化空状态提示语',
      steps: [{ kind: 'say', text: '给出三处文案建议' }],
    })
    expect((await dispatch.detail('agy-ask-copy/20251009-000016-107'))?.report).toBe('建议改为简短表达')
    expect(byId.get('agy-ask-research/20251009-000017-108')).toMatchObject({ role: 'research', state: 'stopped' })
  })

  it('今天交回的活超过两百件也不截断，昨天开工、今天零点交回的也在', async () => {
    const home = await makeTempHome()
    const midnight = new Date(2026, 11, 18).getTime() / 1000
    const now = (midnight + 23 * 3600 + 55 * 60) * 1000
    await createRun(home, 'codex-worker', '20261217-233000-100', { startedAt: midnight - 1800 }, { exit: '0 ' + midnight })
    for (let i = 0; i < 200; i++) {
      await createRun(home, 'codex-worker', '20261218-100000-' + (200 + i), { startedAt: midnight + 36000 }, { exit: '0 ' + (midnight + 36100) })
    }
    const snapshot = await new Dispatch({ home, now: () => now }).state()
    expect(snapshot!.runs).toHaveLength(201)
    expect(snapshot!.runs.at(-1)?.id).toBe('codex-worker/20261217-233000-100')
  })

  it('区分全部结束状态与进程号被复用，保留 24 小时外仍在运行的记录', async () => {
    const home = await makeTempHome()
    await createRun(home, 'codex-worker', '20251009-000001-201', { startedAt: BASE_SEC - 10, pid: 201 }, { 'task.md': '运行中' })
    await createRun(home, 'agy-ask-read', '20251009-000002-202', { startedAt: BASE_SEC - 10, pid: 202 }, { 'prompt.md': '说明。用中文。\n\n只读排查' })
    await createRun(home, 'codex-worker', '20251009-000003-203', { startedAt: BASE_SEC - 10, pid: 203 }, { 'task.md': '进程号晚启动复用' })
    await createRun(home, 'codex-worker', '20251009-000004-204', { startedAt: BASE_SEC - 10, pid: 204 }, { 'task.md': '进程号不同命令复用' })
    await createRun(home, 'codex-worker', '20251009-000005-205', { startedAt: BASE_SEC - 10, pid: 205 }, { 'task.md': '进程消失' })
    await createRun(home, 'codex-worker', '20251009-000006-206', { startedAt: BASE_SEC - 10, pid: 206 }, { 'task.md': '被 HUP 停掉', 'exit': `129 ${BASE_SEC}` })
    await createRun(home, 'codex-worker', '20251009-000007-207', { startedAt: BASE_SEC - 10, pid: 207 }, { 'task.md': '被 INT 停掉', 'exit': `130 ${BASE_SEC}` })
    await createRun(home, 'codex-worker', '20251009-000008-208', { startedAt: BASE_SEC - 10, pid: 208 }, { 'task.md': '失败退出', 'exit': `1 ${BASE_SEC}` })
    await createRun(home, 'codex-worker', '20251009-000011-211', { startedAt: BASE_SEC - 10, pid: 211 }, { 'task.md': '编辑器打开了脚本' })
    await createRun(home, 'codex-worker', '20251009-000012-212', { startedAt: BASE_SEC - 10, pid: 212 }, { 'task.md': '早就在跑的同名脚本' })
    // 超过 24 小时但仍在运行 vs 超过 24 小时已结束
    await createRun(home, 'codex-worker', '20251007-000009-209', { startedAt: BASE_SEC - 90_000, pid: 209 }, { 'task.md': '长跑任务' })
    await createRun(home, 'codex-worker', '20251007-000010-210', { startedAt: BASE_SEC - 90_000, pid: 210 }, { 'task.md': '旧已结束', 'exit': `0 ${BASE_SEC - 89_000}` })

    const procs = new Map<number, DispatchProcessInfo>([
      [201, { startedAt: (BASE_SEC - 10) * 1000 + 2000, command: `/bin/bash ${home}/bin/codex-worker /w task` }],
      [202, { startedAt: (BASE_SEC - 10) * 1000, command: `/bin/bash ${home}/bin/agy-ask --read /w task` }],
      [203, { startedAt: (BASE_SEC - 10) * 1000 + 6000, command: `/bin/bash ${home}/bin/codex-worker /w other` }],
      [204, { startedAt: (BASE_SEC - 10) * 1000, command: '/usr/bin/python3 server.py' }],
      [211, { startedAt: (BASE_SEC - 10) * 1000, command: `/usr/bin/vim ${home}/bin/codex-worker` }],
      [212, { startedAt: (BASE_SEC - 3600) * 1000, command: `/bin/bash ${home}/bin/codex-worker /w old` }],
      [209, { startedAt: (BASE_SEC - 90_000) * 1000, command: `/bin/bash ${home}/bin/codex-worker /w long` }],
    ])

    const dispatch = new Dispatch({ home, now: () => BASE_MS, inspectProcesses: async () => procs })
    const snap = await dispatch.state()
    const states = Object.fromEntries(snap!.runs.map(r => [r.id.split('/')[1]!, r.state]))
    expect(states).toEqual({
      '20251009-000001-201': 'running',
      '20251009-000002-202': 'running',
      '20251009-000003-203': 'lost',
      '20251009-000004-204': 'lost',
      '20251009-000005-205': 'lost',
      '20251009-000006-206': 'stopped',
      '20251009-000007-207': 'stopped',
      '20251009-000008-208': 'failed',
      '20251009-000011-211': 'lost',
      '20251009-000012-212': 'lost',
      '20251007-000009-209': 'running',
    })
  })

  it('正在跑的命令取自 events.jsonl 末行，跑完后不重复', async () => {
    const home = await makeTempHome()
    const started = JSON.stringify({ type: 'item.started', item: { type: 'command_execution', command: "/bin/zsh -lc 'pnpm test'" } })
    const run = await createRun(home, 'codex-worker', '20251009-000001-201', { pid: 201 }, { 'task.md': '修测试', 'events.jsonl': started + '\n' })
    const dispatch = new Dispatch({ home, now: () => BASE_MS,
      inspectProcesses: async () => new Map([[201, { startedAt: BASE_MS, command: `/bin/bash ${home}/bin/codex-worker /w task` }]]) })
    expect((await dispatch.state())!.runs[0]!.steps).toEqual([{ at: expect.any(Number), kind: 'test', text: 'pnpm test' }])
    vi.mocked(open).mockClear()
    expect((await dispatch.state())!.runs[0]!.steps[0]?.text).toBe('pnpm test')
    expect(open).not.toHaveBeenCalled()
    await appendFile(join(run, 'events.jsonl'), JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: 'pnpm test' } }) + '\n')
    expect((await dispatch.state())!.runs[0]!.steps).toEqual([{ at: expect.any(Number), kind: 'test', text: 'pnpm test' }])
    vi.mocked(open).mockClear()
    expect((await dispatch.state())!.runs[0]!.steps).toHaveLength(1)
    expect(open).not.toHaveBeenCalled()
  })

  it('已结束的日志不再打开，替换、删除和改成软链后不沿用旧步骤', async () => {
    const home = await makeTempHome()
    const dir = await createRun(home, 'codex-worker', '20251009-000002-202', {}, {
      ...codexEvents([[BASE_MS, say('旧步骤')]]), exit: `0 ${BASE_SEC + 5}`,
    })
    const path = join(dir, 'events.jsonl')
    const dispatch = new Dispatch({ home, now: () => BASE_MS + 10_000 })
    const steps = async () => (await dispatch.state())!.runs[0]!.steps.map(step => step.text)
    expect(await steps()).toEqual(['旧步骤'])
    vi.mocked(open).mockClear()
    expect(await steps()).toEqual(['旧步骤'])
    expect(open).not.toHaveBeenCalled()
    await rm(path)
    expect(await steps()).toEqual([])
    await writeFile(path, codexEvents([[BASE_MS, say('新步骤')]])['events.jsonl']!)
    expect(await steps()).toEqual(['新步骤'])
    await rm(path)
    await symlink(join(dir, 'clock'), path)
    expect(await steps()).toEqual([])
  })

  it('续接同一个会话时，每次派活只取自己起止之间的步骤，没改成的文件不算', async () => {
    const home = await makeTempHome()
    const id = '55555555-5555-4555-8555-555555555555'
    const init = { 'events.jsonl': JSON.stringify({ event: 'init', conversation_id: id }) + '\n' }
    await createRun(home, 'agy-worker', '20251009-120000-301', { startedAt: BASE_SEC, pid: 301 }, { ...init, 'exit': `0 ${BASE_SEC + 30}` })
    await createRun(home, 'agy-worker', '20251009-120100-302', { startedAt: BASE_SEC + 60, pid: 302 }, { ...init, 'exit': `0 ${BASE_SEC + 90}` })
    const reply = (at: number, content: string, path: string) => JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: iso(at), content, tool_calls: [{ name: 'edit_file', args: { Path: path } }] })
    await writeTranscript(home, id, [
      reply(BASE_MS + 5000, '第一次', '/repo/old.ts'), JSON.stringify({ type: 'GENERIC', status: 'DONE' }),
      reply(BASE_MS + 65_000, '第二次', '/repo/new.ts'), JSON.stringify({ type: 'ERROR_MESSAGE' }),
    ])
    const runs = (await new Dispatch({ home, now: () => BASE_MS + 120_000 }).state())!.runs
    expect(runs.map(item => [item.steps.map(one => one.text), item.files, item.lastAt])).toEqual([
      [['第二次', 'new.ts'], 0, BASE_MS + 90_000], [['第一次', 'old.ts'], 1, BASE_MS + 30_000]])
  })

  it('Codex 按派活时间取最近输入和压缩次数，跨天续接共用增量缓存', async () => {
    const home = await makeTempHome(), thread = '66666666-6666-4666-8666-666666666667'
    const day = join(home, 'agent-tools/codex-home/sessions/2025/10/07')
    await mkdir(day, { recursive: true })
    const path = join(day, `rollout-2025-10-07T00-00-00-${thread}.jsonl`)
    const event = (seconds: number, used?: number | null) => JSON.stringify({ timestamp: iso(BASE_MS + seconds * 1000),
      ...used === undefined ? { type: 'compacted' } : { type: 'event_msg', payload: { type: 'token_count',
        info: used === null ? null : { last_token_usage: { input_tokens: used }, model_context_window: 475000 } } } }) + '\n'
    await writeFile(path, event(-5) + event(1, 10000) + event(2) + event(3, 128436) + event(4, null) + event(11, 150000))
    const files = { 'events.jsonl': JSON.stringify({ type: 'thread.started', thread_id: thread }) + '\n' }
    await createRun(home, 'codex-worker', '20251009-000000-305', { context: 0 }, { ...files, exit: `0 ${BASE_SEC + 5}` })
    await createRun(home, 'codex-worker', '20251009-000010-306', { startedAt: BASE_SEC + 10 }, files)
    const dispatch = new Dispatch({ home, now: () => BASE_MS + 20000,
      inspectProcesses: async () => new Map([[306, { startedAt: BASE_MS + 10000, command: `/bin/bash ${home}/bin/codex-worker /w task` }]]) })
    const active = async () => (await dispatch.detail('codex-worker/20251009-000010-306'))!.run.context
    expect((await dispatch.state())!.runs.map(run => [run.state, run.context])).toEqual([
      ['running', { used: 150000 }], ['done', { used: 128436, limit: 0, compactions: 1 }]])
    vi.mocked(open).mockClear()
    expect(await active()).toEqual({ used: 150000 })
    expect(open).not.toHaveBeenCalled()
    await appendFile(path, event(12) + event(13) + event(14, 30000))
    expect(await active()).toEqual({ used: 30000, compactions: 2 })
    await rm(path)
    await symlink(join(home, 'bin/codex-worker'), path)
    expect(await active()).toBeUndefined()
  })

  it('Codex 旧会话找不到只扫一次日期目录，正在跑的续接仍重试', async () => {
    const home = await realpath(await makeTempHome()), thread = '66666666-6666-4666-8666-666666666667'
    const day = join(home, 'agent-tools/codex-home/sessions/2025/10/09')
    await mkdir(day, { recursive: true })
    const files = { 'events.jsonl': JSON.stringify({ type: 'thread.started', thread_id: thread }) + '\n' }
    await createRun(home, 'codex-worker', '20251009-000000-305', {}, { ...files, exit: '0 ' + (BASE_SEC + 5) })
    const dispatch = new Dispatch({ home, now: () => BASE_MS + 20000,
      inspectProcesses: async () => new Map([[306, { startedAt: BASE_MS + 10000, command: '/bin/bash ' + home + '/bin/codex-worker /w task' }]]) })
    const scans = () => vi.mocked(readdir).mock.calls.filter(([dir]) => dir === day).length
    await dispatch.state()
    await dispatch.state()
    await dispatch.detail('codex-worker/20251009-000000-305')
    expect(scans()).toBe(1)
    await createRun(home, 'codex-worker', '20251009-000010-306', { startedAt: BASE_SEC + 10 }, files)
    const active = async () => (await dispatch.detail('codex-worker/20251009-000010-306'))!.run
    expect((await active()).state).toBe('running')
    expect(scans()).toBe(2)
    await writeFile(join(day, 'rollout-2025-10-09T00-00-10-' + thread + '.jsonl'), JSON.stringify({
      timestamp: iso(BASE_MS + 11000), type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 128436 } } },
    }) + '\n')
    expect((await active()).context).toEqual({ used: 128436 })
  })

  it('Antigravity 输入加缓存，检查点只在完成时计一次压缩且不覆盖用量，没事件时留空', async () => {
    const home = await makeTempHome()
    const step = (usage: object, step_type = 'agent_response', state = 'DONE') =>
      JSON.stringify({ event: 'step_update', step_update: { step_type, state, usage } }) + '\n'
    const dir = await createRun(home, 'agy-worker', '20251009-000000-307', { context: 200000 }, {
      'events.jsonl': step({ input_tokens: 20000, cache_read_tokens: 8000, output_tokens: 100, total_tokens: 20100 }), exit: '0 ' + (BASE_SEC + 3) })
    await createRun(home, 'agy-ask-plan', '20251009-000000-308', { context: 0 }, { exit: '0 ' + (BASE_SEC + 3) })
    const dispatch = new Dispatch({ home, now: () => BASE_MS + 10000 })
    const context = async () => (await dispatch.detail('agy-worker/20251009-000000-307'))!.run.context
    expect((await dispatch.state())!.runs.map(run => run.context)).toEqual([{ used: 28000, limit: 200000 }, undefined])
    const usage = { input_tokens: 24720, output_tokens: 521, cache_read_tokens: 39954, total_tokens: 25241 }
    await appendFile(join(dir, 'events.jsonl'), step(usage, 'checkpoint', 'RUNNING') + step(usage, 'checkpoint'))
    expect(await context()).toEqual({ used: 28000, limit: 200000, compactions: 1 })
    await appendFile(join(dir, 'events.jsonl'), step({ input_tokens: 32908, cache_read_tokens: 0 }))
    expect(await context()).toEqual({ used: 32908, limit: 200000, compactions: 1 })
    expect(await context()).toEqual({ used: 32908, limit: 200000, compactions: 1 })
  })

  it('Codex 会话正文不进步骤；关掉的助手不读记录；查不了进程时报错，不把活当成没了', async () => {
    const home = await makeTempHome()
    const thread = '66666666-6666-4666-8666-666666666667'
    const day = join(home, 'agent-tools', 'codex-home', 'sessions', '2025', '10', '09')
    await mkdir(day, { recursive: true })
    await writeFile(join(day, `rollout-2025-10-09T00-00-00-${thread}.jsonl`), JSON.stringify({ timestamp: iso(BASE_MS + 1000), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '没授权的内容' }] } }) + '\n')
    await createRun(home, 'codex-worker', '20251009-120000-303', { pid: 303 }, { 'events.jsonl': JSON.stringify({ type: 'thread.started', thread_id: thread }) + '\n', 'exit': `0 ${BASE_SEC + 5}` })
    const now = () => BASE_MS + 10_000
    expect((await new Dispatch({ home, now }).state())!.runs[0]!.steps).toEqual([])
    const off = new Dispatch({ home, now, disabled: () => ['codex'] })
    expect((await off.state())!.runs).toEqual([])
    expect(await off.detail('codex-worker/20251009-120000-303')).toBeNull()
    await createRun(home, 'codex-worker', '20251009-120001-304', { pid: 304 }, {})
    const blind = new Dispatch({ home, now, inspectProcesses: async () => { throw new Error('ps 超时') } })
    await expect(blind.state()).rejects.toThrow('ps 超时')
    expect(await blind.stop('codex-worker/20251009-120001-304')).toBe('failed')
  })

  it('agy-ask 转给 codex-worker 时显示子记录并隐藏父记录', async () => {
    const home = await makeTempHome()
    const parentDir = await createRun(home, 'agy-ask-plan', '20251009-100000-401', { startedAt: BASE_SEC - 20, pid: 401 }, {
      'prompt.md': '【独立出大方案】说明。\n可以读 /work 里的代码和文件，不要改任何东西。\n回答：用中文。\n\n重构任务队列',
      'exit': `0 ${BASE_SEC}`,
    })
    await createRun(home, 'codex-worker', '20251009-100005-402', {
      startedAt: BASE_SEC - 15,
      pid: 402,
      parent: join(parentDir, 'codex'),
    }, {
      'task.md': '【只读任务】只查不改。\n\n【独立出大方案】说明。\n可以读 /work 里的代码和文件，不要改任何东西。\n回答：用中文。\n\n重构任务队列',
      'exit': `0 ${BASE_SEC}`,
    })

    const dispatch = new Dispatch({ home, now: () => BASE_MS })
    const snap = await dispatch.state()
    expect(snap!.runs.map(r => r.id)).toEqual(['codex-worker/20251009-100005-402'])
    expect(snap!.runs[0]!.title).toBe('重构任务队列')
    expect(snap!.runs[0]!.role).toBe('read')
  })

  it('并发 agy-ask 靠任务原文区分 transcript，对不上无步骤，readonly 说明不当标题', async () => {
    const home = await makeTempHome()
    const header = '【独立出大方案】说明。\n可以读 /work 里的代码和文件，不要改任何东西。\n回答：给方案。用中文。\n\n'
    await createRun(home, 'agy-ask-plan', '20251009-110000-501', { startedAt: BASE_SEC, pid: 501 }, {
      'prompt.md': header + '设计权限模型',
      'exit': `0 ${BASE_SEC + 10}`,
    })
    await createRun(home, 'agy-ask-plan', '20251009-110000-502', { startedAt: BASE_SEC, pid: 502 }, {
      'prompt.md': header + '优化缓存淘汰策略',
      'exit': `0 ${BASE_SEC + 10}`,
    })
    await createRun(home, 'agy-ask-read', '20251009-110000-503', { startedAt: BASE_SEC, pid: 503 }, {
      'prompt.md': '【只读排查】说明。\n可以读 /work 里的代码和文件，不要改任何东西。\n回答：用中文。\n',
      'exit': `0 ${BASE_SEC + 10}`,
    })

    await writeTranscript(home, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', [
      JSON.stringify({ type: 'USER_INPUT', created_at: iso(BASE_MS + 1000), content: header + '设计权限模型' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: iso(BASE_MS + 2000), content: '权限模型结论' }),
    ])
    await writeTranscript(home, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', [
      JSON.stringify({ type: 'USER_INPUT', created_at: iso(BASE_MS + 1000), content: header + '优化缓存淘汰策略' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: iso(BASE_MS + 2000), content: '缓存淘汰结论' }),
    ])
    // 超出时间窗口（晚于 +120s）的不匹配
    await writeTranscript(home, 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', [
      JSON.stringify({ type: 'USER_INPUT', created_at: iso(BASE_MS + 200_000), content: header + '设计权限模型' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: iso(BASE_MS + 201_000), content: '超时窗口外' }),
    ])

    const dispatch = new Dispatch({ home, now: () => BASE_MS + 20_000 })
    const snap = await dispatch.state()
    const byId = new Map(snap!.runs.map(r => [r.id, r]))
    expect(byId.get('agy-ask-plan/20251009-110000-501')?.steps).toEqual([{ at: BASE_MS + 2000, kind: 'say', text: '权限模型结论' }])
    expect(byId.get('agy-ask-plan/20251009-110000-502')?.steps).toEqual([{ at: BASE_MS + 2000, kind: 'say', text: '缓存淘汰结论' }])
    expect(byId.get('agy-ask-read/20251009-110000-503')?.title).toBe('')
    expect(byId.get('agy-ask-read/20251009-110000-503')?.steps).toEqual([])
  })

  it('已配对的 agy-ask 只核对自己的日志，追加继续读，原日志消失时重新匹配', async () => {
    const home = await makeTempHome()
    const id = 'agy-ask-read/20251009-110000-510'
    await createRun(home, 'agy-ask-read', id.split('/')[1]!, {}, { 'prompt.md': '查一下耗时', exit: `0 ${BASE_SEC + 20}` })
    const header = JSON.stringify({ type: 'USER_INPUT', created_at: iso(BASE_MS), content: '查一下耗时' })
    const reply = (content: string) => JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: iso(BASE_MS + 1000), content })
    const path = await writeTranscript(home, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', [header])
    const other = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    await writeTranscript(home, other, [JSON.stringify({ type: 'USER_INPUT', created_at: iso(BASE_MS), content: '别的事' })])
    const dispatch = new Dispatch({ home, now: () => BASE_MS + 30_000 })
    await dispatch.state()
    vi.mocked(lstat).mockClear()
    vi.mocked(open).mockClear()
    expect((await dispatch.state())!.runs[0]!.steps).toEqual([])
    expect(open).not.toHaveBeenCalled()
    await appendFile(path, reply('原日志追加') + '\n')
    expect((await dispatch.detail(id))!.run.steps[0]?.text).toBe('原日志追加')
    expect(vi.mocked(lstat).mock.calls.some(([file]) => String(file).includes(other))).toBe(false)
    await rm(path)
    await writeTranscript(home, 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', [header, reply('换了日志')])
    expect((await dispatch.state())!.runs[0]!.steps.map(step => step.text)).toEqual(['换了日志'])
  })

  it('同时派出两件一样的 agy-ask，各对各的日志', async () => {
    const home = await makeTempHome()
    const prompt = '【只读排查】说明。用中文。\n\n查同一个问题'
    for (const [pid, id] of [[511, 'a'], [512, 'b']] as const) {
      await createRun(home, 'agy-ask-read', `20251009-110000-${pid}`, { pid }, { 'prompt.md': prompt, 'exit': `0 ${BASE_SEC + 10}` })
      await writeTranscript(home, `${id.repeat(8)}-aaaa-4aaa-8aaa-aaaaaaaaaaaa`, [
        JSON.stringify({ type: 'USER_INPUT', created_at: iso(BASE_MS + 1000), content: prompt }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: iso(BASE_MS + 2000), content: '结论' + id }),
      ])
    }
    const runs = (await new Dispatch({ home, now: () => BASE_MS + 20_000 }).state())!.runs
    expect(runs.map(run => run.steps[0]!.text).sort()).toEqual(['结论a', '结论b'])
  })

  it('容忍坏 JSON、缺 dispatch.json、半行增量补齐与 8MB 原生日志截尾', async () => {
    const home = await makeTempHome()
    // 缺 dispatch.json 与坏 dispatch.json 均跳过不影响正常记录
    await createRun(home, 'codex-worker', '20251009-120000-600', null, { 'task.md': '旧记录' })
    const badDir = join(home, 'agent-tools', 'runs', 'codex-worker', '20251009-120001-601')
    await mkdir(badDir, { recursive: true })
    await writeFile(join(badDir, 'dispatch.json'), '{broken json')

    const run = await createRun(home, 'codex-worker', '20251009-120002-602', { startedAt: BASE_SEC, pid: 602 }, {
      'task.md': '增量读测试',
      'exit': 'not-a-valid-exit',
    })
    const line = (text: string) => JSON.stringify({ type: 'item.completed', item: say(text) })
    const first = '{bad line\n' + line('第一步') + '\n', second = line('半行补齐后的第二步')
    const events = join(run, 'events.jsonl'), clock = join(run, 'clock')
    await writeFile(events, first + second.slice(0, 40))
    await writeFile(clock, `${BASE_SEC + 1} ${Buffer.byteLength(first)}\n`)

    // 602 是没有结束记录的模拟进程，不依赖本机此刻的进程表。
    const dispatch = new Dispatch({ home, now: () => BASE_MS + 5000, inspectProcesses: async () => new Map() })
    const s1 = await dispatch.state()
    expect(s1!.runs).toHaveLength(1)
    expect(s1!.runs[0]!.state).toBe('lost')
    expect(s1!.runs[0]!.steps).toEqual([{ at: BASE_MS + 1000, kind: 'say', text: '第一步' }])

    // 补全半行后，增量读补出第二步且不重复第一步
    await appendFile(events, second.slice(40) + '\n')
    await appendFile(clock, `${BASE_SEC + 2} ${Buffer.byteLength(first + second) + 1}\n`)
    // 首页和详情同时读同一份日志，步骤也不重复。
    const [s2] = await Promise.all([dispatch.state(), dispatch.detail('codex-worker/20251009-120002-602')])
    expect(s2!.runs[0]!.steps).toEqual([
      { at: BASE_MS + 1000, kind: 'say', text: '第一步' },
      { at: BASE_MS + 2000, kind: 'say', text: '半行补齐后的第二步' },
    ])

    // 超过 8MB 的大日志只读末尾 8MB
    await createRun(home, 'codex-worker', '20251009-120003-603', { startedAt: BASE_SEC, pid: 603 }, {
      'task.md': '大日志测试',
      ...codexEvents([[BASE_MS + 1000, say('开头早被滚出 8MB')],
        ...Array.from({ length: 2200 }, () => [BASE_MS + 2000, { type: 'tool_call', pad: 'a'.repeat(4000) }] as const), [BASE_MS + 3000, say('末尾可读步骤')]]),
      'exit': `0 ${BASE_SEC + 5}`,
    })

    const bigDetail = await dispatch.detail('codex-worker/20251009-120003-603')
    expect(bigDetail!.run.steps).toEqual([{ at: BASE_MS + 3000, kind: 'say', text: '末尾可读步骤' }])
  })

  it('拦截越界 id、非 UUID 会话编号与符号链接', async () => {
    const home = await makeTempHome()
    const outside = join(home, 'outside-secret')
    await mkdir(outside, { recursive: true })
    await writeFile(join(outside, 'dispatch.json'), JSON.stringify({ script: 'codex-worker', pid: 1, startedAt: BASE_SEC, session: '', dir: '/x', model: '', parent: '' }))
    await writeFile(join(outside, 'secret.txt'), 'TOP_SECRET')

    const scriptDir = join(home, 'agent-tools', 'runs', 'codex-worker')
    await mkdir(scriptDir, { recursive: true })
    await symlink(outside, join(scriptDir, '20251009-130000-701'))

    const realRun = await createRun(home, 'codex-worker', '20251009-130001-702', { startedAt: BASE_SEC, pid: 702 }, {
      'events.jsonl': JSON.stringify({ type: 'thread.started', thread_id: '../../etc/passwd' }) + '\n',
      'exit': `0 ${BASE_SEC + 1}`,
    })
    await symlink(join(outside, 'secret.txt'), join(realRun, 'task.md'))
    await symlink(join(outside, 'secret.txt'), join(realRun, 'report.md'))

    const dispatch = new Dispatch({ home, now: () => BASE_MS + 5000 })
    const snap = await dispatch.state()
    expect(snap!.runs.map(r => r.id)).toEqual(['codex-worker/20251009-130001-702'])

    for (const badId of [
      '../outside-secret',
      'codex-worker/../20251009-130001-702',
      'unknown-script/20251009-130001-702',
      'codex-worker/not-a-run',
      'codex-worker/20251009-130000-701', // 符号链接目录
      'codex-worker/20251009-130001-702\0',
    ]) {
      expect(await dispatch.detail(badId)).toBeNull()
      expect(await dispatch.stop(badId)).toBe('failed')
    }

    const detail = await dispatch.detail('codex-worker/20251009-130001-702')
    expect(detail!.task).toBe('')
    expect(detail!.report).toBe('')
    expect(detail!.run.steps).toEqual([])
  })

  it('stop 覆盖 stopped、ended、failed 三种结果，只发 SIGTERM 不发 SIGKILL', async () => {
    const home = await makeTempHome()
    await createRun(home, 'codex-worker', '20251009-140000-801', { startedAt: BASE_SEC, pid: 801 }, { 'task.md': '正常停止' })
    await createRun(home, 'codex-worker', '20251009-140001-802', { startedAt: BASE_SEC, pid: 802 }, { 'task.md': '已结束', 'exit': `0 ${BASE_SEC + 2}` })
    await createRun(home, 'codex-worker', '20251009-140002-803', { startedAt: BASE_SEC, pid: 803 }, { 'task.md': '进程号已复用' })
    await createRun(home, 'codex-worker', '20251009-140003-804', { startedAt: BASE_SEC, pid: 804 }, { 'task.md': '拒不退出' })

    await createRun(home, 'codex-worker', '20251009-140004-805', { startedAt: BASE_SEC, pid: 804 }, { 'task.md': '目录名和登记的进程号对不上' })

    let alive801 = true
    let clock = BASE_MS + 2000
    const signals: [number, NodeJS.Signals][] = []
    const dispatch = new Dispatch({
      home,
      now: () => clock,
      stopTimeoutMs: 12_000,
      stopPollMs: 1000,
      sleep: async ms => { clock += ms },
      inspectProcesses: async pids => {
        const map = new Map<number, DispatchProcessInfo>()
        if (pids.includes(801) && alive801) map.set(801, { startedAt: BASE_MS, command: `/bin/bash ${home}/bin/codex-worker /w t` })
        if (pids.includes(803)) map.set(803, { startedAt: BASE_MS + 10_000, command: `/bin/bash ${home}/bin/codex-worker /w new` })
        if (pids.includes(804)) map.set(804, { startedAt: BASE_MS, command: `/bin/bash ${home}/bin/codex-worker /w stuck` })
        return map
      },
      kill: (pid, signal) => {
        signals.push([pid, signal])
        if (pid === 801) alive801 = false
      },
    })

    expect(await dispatch.stop('codex-worker/20251009-140000-801')).toBe('stopped')
    expect(await dispatch.stop('codex-worker/20251009-140001-802')).toBe('ended')
    expect(await dispatch.stop('codex-worker/20251009-140002-803')).toBe('ended')
    expect(await dispatch.stop('codex-worker/20251009-140003-804')).toBe('failed')

    expect(await dispatch.stop('codex-worker/20251009-140004-805')).toBe('failed')

    // 仅给 801 和 804 发了正向 pid 的 SIGTERM，没有发给已复用 pid 803，也没有 SIGKILL 或负 pid
    expect(signals).toEqual([[801, 'SIGTERM'], [804, 'SIGTERM']])
  })

  it('pickFolder 只认真实存在的文件夹，取消时为空', async () => {
    const home = await makeTempHome()
    const picked = join(home, 'my project space')
    await Promise.all([mkdir(picked), writeFile(join(home, 'plain.txt'), 'x')])
    let reply: string | null = picked
    const dispatch = new Dispatch({ home, pickFolder: async () => reply })
    expect(await dispatch.pickFolder()).toBe(await realpath(picked))
    for (const bad of [null, 'relative/dir', join(home, 'missing'), join(home, 'plain.txt')]) { reply = bad; expect(await dispatch.pickFolder()).toBeNull() }
  })

  it('派活和快捷回复只认明确的额度错误，登录错误优先', () => {
    const both = (stderr: string) => [classifyDispatchReason({ state: 'failed', exitCode: 1, stderr }), classify(stderr)]
    for (const text of ['Error: ENOENT open /project/quota.ts', 'Error: ENOENT open /project/429.ts', 'quota', 'rate limit', 'usage_limit', 'context limit reached', 'You have hit your context limit']) {
      expect.soft(both(text), text).toEqual([undefined, undefined])
    }
    for (const text of ['HTTP 401 Unauthorized at /api/quota', 'not logged in: quota exceeded', 'Unauthorized\n429 Too Many Requests', '401: out of credits']) {
      expect.soft(both(text), text).toEqual(['signed-out', 'signed-out'])
    }
    for (const text of ['RESOURCE_EXHAUSTED', 'quota exceeded', 'hit your 5-hour limit', 'out of credits', 'insufficient credit', 'too many requests', '429', 'usage_limit_reached', 'rate limit reached', '额度不足', '配额已用完']) {
      expect.soft(both(text), text).toEqual(['quota', 'quota'])
    }
  })

  it('快捷回复同一次失败中错误码说额度、错误正文说没登录，优先报登录', () => {
    const codex = new ChatOutput('codex', '', vi.fn())
    codex.stdout(Buffer.from(JSON.stringify({ type: 'turn.failed', error: { code: 'usage_limit_reached', message: 'HTTP 401 Unauthorized' } }) + '\n'))
    const claude = new ChatOutput('claude', '', vi.fn())
    claude.stdout(Buffer.from(JSON.stringify({ type: 'result', is_error: true, result: 'quota exceeded', errors: ['not logged in'] }) + '\n'))
    for (const output of [codex, claude]) expect(output.finish(true, true)).toEqual({ phase: 'failed', error: 'signed-out' })
  })

  it('classifyDispatchReason 准确判断各退出码、stderr 常见报错与认不出', () => {
    // 运行中与正常完成没有失败原因
    expect(classifyDispatchReason({ state: 'running' })).toBeUndefined()
    expect(classifyDispatchReason({ state: 'done', exitCode: 0 })).toBeUndefined()
    expect(classifyDispatchReason({ state: 'done', exitCode: 2 })).toBeUndefined()
    expect(classifyDispatchReason({ state: 'done', exitCode: 3 })).toBeUndefined()

    // 已知状态与退出码
    expect(classifyDispatchReason({ state: 'lost' })).toBe('lost')
    expect(classifyDispatchReason({ state: 'stopped', exitCode: 143 })).toBe('stopped')
    expect(classifyDispatchReason({ state: 'stopped', exitCode: 130 })).toBe('stopped')
    expect(classifyDispatchReason({ state: 'stopped', exitCode: 129 })).toBe('stopped')
    expect(classifyDispatchReason({
      state: 'failed',
      exitCode: 124,
      stderr: 'Reading additional input from stdin.\n已自动停止：已经 15 分钟没有任何进展。看 events.jsonl 里最后做到哪。',
    })).toBe('stalled')
    expect(classifyDispatchReason({ state: 'failed', exitCode: 124, stderr: '' })).toBe('stalled')
    expect(classifyDispatchReason({
      state: 'failed',
      exitCode: 124,
      stderr: '已自动停止：总时长超过 90 分钟。看 events.jsonl 里最后做到哪。',
    })).toBe('time-limit')
    expect(classifyDispatchReason({ state: 'failed', exitCode: 75, stderr: '' })).toBe('handoff')

    // stderr 常见文字：额度用完、没登录、沙箱拦了命令、网络超时
    expect(classifyDispatchReason({ state: 'failed', exitCode: 1, stderr: 'Error: RESOURCE_EXHAUSTED: quota reached' })).toBe('quota')
    expect(classifyDispatchReason({ state: 'failed', exitCode: 1, stderr: 'HTTP 429 Too Many Requests' })).toBe('quota')
    expect(classifyDispatchReason({ state: 'failed', exitCode: 1, stderr: '错误：额度用完了' })).toBe('quota')
    expect(classifyDispatchReason({ state: 'failed', exitCode: 1, stderr: "You've hit your 5-hour limit · resets 12:10pm" })).toBe('quota')
    expect(classifyDispatchReason({ state: 'failed', exitCode: 1, stderr: "You've hit your weekly limit" })).toBe('quota')
    expect(classifyDispatchReason({ state: 'failed', exitCode: 1, stderr: 'You have hit your context limit' })).not.toBe('quota')

    expect(classifyDispatchReason({ state: 'failed', exitCode: 1, stderr: '401 Unauthorized: please log in' })).toBe('signed-out')
    expect(classifyDispatchReason({ state: 'failed', exitCode: 1, stderr: 'Error: not logged in, run /login' })).toBe('signed-out')
    expect(classifyDispatchReason({ state: 'failed', exitCode: 1, stderr: '登录已过期，请重新登录' })).toBe('signed-out')

    expect(classifyDispatchReason({ state: 'failed', exitCode: 1, stderr: 'sandbox-exec: Operation not permitted' })).toBe('sandbox')
    expect(classifyDispatchReason({ state: 'failed', exitCode: 1, stderr: 'command blocked by sandbox' })).toBe('sandbox')
    expect(classifyDispatchReason({ state: 'failed', exitCode: 1, stderr: 'write failed: Read-only file system' })).toBe('sandbox')
    expect(classifyDispatchReason({ state: 'failed', exitCode: 1, stderr: '动作被拒绝（命中禁止名单）' })).toBe('sandbox')

    expect(classifyDispatchReason({ state: 'failed', exitCode: 1, stderr: 'ERROR codex: failed to refresh models: request timed out' })).toBe('network')
    expect(classifyDispatchReason({ state: 'failed', exitCode: 1, stderr: 'Error: connect ETIMEDOUT 1.2.3.4:443' })).toBe('network')
    expect(classifyDispatchReason({ state: 'failed', exitCode: 1, stderr: 'TypeError: fetch failed' })).toBe('network')
    expect(classifyDispatchReason({ state: 'failed', exitCode: 1, stderr: '连接超时，请重试' })).toBe('network')

    // 末尾直接死因优先于早期偶发超时日志；命令行参数 --print-timeout 与普通报错不误判
    expect(classifyDispatchReason({
      state: 'failed',
      exitCode: 1,
      stderr: 'WARN failed to refresh models: request timed out\nERROR 401 Unauthorized',
    })).toBe('signed-out')
    expect(classifyDispatchReason({ state: 'failed', exitCode: 1, stderr: 'agy --print-timeout 90m --print task\nexit 1' })).toBeUndefined()
    expect(classifyDispatchReason({ state: 'failed', exitCode: 1, stderr: 'unexpected panic at line 42' })).toBeUndefined()
    expect(classifyDispatchReason({ state: 'failed', exitCode: 1, stderr: '' })).toBeUndefined()
  })

  it('快照和详情都带出 reason 和 exitCode，大 stderr 只看末尾并拦截软链', async () => {
    const home = await makeTempHome()
    await createRun(home, 'codex-worker', '20251009-150001-901', { startedAt: BASE_SEC - 10, pid: 901 }, {
      'task.md': '合并前自动跑测试',
      'exit': `124 ${BASE_SEC}`,
      'stderr.log': 'Reading additional input from stdin.\n已自动停止：已经 15 分钟没有任何进展。\n',
    })
    await createRun(home, 'agy-worker', '20251009-150002-902', { startedAt: BASE_SEC - 9, pid: 902 }, {
      'task.md': '补接口测试',
      'exit': `75 ${BASE_SEC}`,
      'stderr.log': '可用模型额度用完或会话不可用\n',
    })
    await createRun(home, 'codex-worker', '20251009-150003-903', { startedAt: BASE_SEC - 8, pid: 903 }, {
      'task.md': '拉取接口',
      'exit': `1 ${BASE_SEC}`,
      // 超过 8KB 的大日志：开头有 401，末尾才是真正的网络超时
      'stderr.log': '401 Unauthorized\n' + '无关日志\n'.repeat(1200) + 'Error: connect ETIMEDOUT\n',
    })
    await createRun(home, 'codex-worker', '20251009-150004-904', { startedAt: BASE_SEC - 7, pid: 904 }, {
      'task.md': '未知失败',
      'exit': `1 ${BASE_SEC}`,
      'stderr.log': 'something weird happened\n',
    })
    await createRun(home, 'codex-worker', '20251009-150005-905', { startedAt: BASE_SEC - 6, pid: 905 }, {
      'task.md': '被停下',
      'exit': `143 ${BASE_SEC}`,
    })
    await createRun(home, 'codex-worker', '20251009-150006-906', { startedAt: BASE_SEC - 5, pid: 906 }, {
      'task.md': '进程没了',
    })
    await createRun(home, 'codex-review', '20251009-150007-907', { startedAt: BASE_SEC - 4, pid: 907, dir: '/work/demo' }, {
      'exit': `2 ${BASE_SEC}`,
      'report.md': '## 挡上线\n1. 问题\n\n挡上线：1\n',
    })
    // 软链 stderr.log 必须忽略
    const outsideErr = join(home, 'outside-stderr.log')
    await writeFile(outsideErr, 'RESOURCE_EXHAUSTED\n')
    const symRun = await createRun(home, 'codex-worker', '20251009-150008-908', { startedAt: BASE_SEC - 3, pid: 908 }, {
      'task.md': '软链日志',
      'exit': `1 ${BASE_SEC}`,
    })
    await symlink(outsideErr, join(symRun, 'stderr.log'))

    const dispatch = new Dispatch({ home, now: () => BASE_MS, inspectProcesses: async () => new Map() })
    const snap = await dispatch.state()
    const byId = new Map(snap!.runs.map(r => [r.id, r]))

    expect(byId.get('codex-worker/20251009-150001-901')).toMatchObject({ state: 'failed', exitCode: 124, reason: 'stalled' })
    expect(byId.get('agy-worker/20251009-150002-902')).toMatchObject({ state: 'failed', exitCode: 75, reason: 'handoff' })
    expect(byId.get('codex-worker/20251009-150003-903')).toMatchObject({ state: 'failed', exitCode: 1, reason: 'network' })
    expect(byId.get('codex-worker/20251009-150004-904')).toMatchObject({ state: 'failed', exitCode: 1 })
    expect(byId.get('codex-worker/20251009-150004-904')!.reason).toBeUndefined()
    expect(byId.get('codex-worker/20251009-150005-905')).toMatchObject({ state: 'stopped', exitCode: 143, reason: 'stopped' })
    expect(byId.get('codex-worker/20251009-150006-906')).toMatchObject({ state: 'lost', reason: 'lost' })
    expect(byId.get('codex-worker/20251009-150006-906')!.exitCode).toBeUndefined()
    expect(byId.get('codex-review/20251009-150007-907')).toMatchObject({ state: 'done', exitCode: 2 })
    expect(byId.get('codex-review/20251009-150007-907')!.reason).toBeUndefined()
    expect(byId.get('codex-worker/20251009-150008-908')!.reason).toBeUndefined()

    // 详情同样带上 reason 和 exitCode
    const detailStalled = await dispatch.detail('codex-worker/20251009-150001-901')
    expect(detailStalled!.run).toMatchObject({ state: 'failed', exitCode: 124, reason: 'stalled' })
    const detailReview = await dispatch.detail('codex-review/20251009-150007-907')
    expect(detailReview!.run).toMatchObject({ state: 'done', exitCode: 2 })
    expect(detailReview!.report).toContain('挡上线：1')
  })

  it('classifyCommand 准确区分 test、read 与 command', () => {
    expect(classifyCommand('pnpm typecheck')).toBe('test')
    expect(classifyCommand('npm test')).toBe('test')
    expect(classifyCommand('pytest -q')).toBe('test')
    expect(classifyCommand('jest src/a.spec.ts')).toBe('test')
    expect(classifyCommand('pnpm lint')).toBe('test')
    expect(classifyCommand('pnpm check')).toBe('test')
    expect(classifyCommand('cat src/main.ts')).toBe('read')
    expect(classifyCommand("sed -n '1,20p' src/main.ts")).toBe('read')
    expect(classifyCommand('rg -n dispatch src/')).toBe('read')
    expect(classifyCommand('git diff main...HEAD')).toBe('read')
    expect(classifyCommand('git status && ls -la')).toBe('read')
    expect(classifyCommand('cat a > b')).toBe('command')
    expect(classifyCommand("sed -i '' 's/a/b/' x")).toBe('command')
    expect(classifyCommand('pnpm build')).toBe('command')
  })

  it('主进程 IPC 接线校验来源窗口和参数，加过的文件夹成为一个群', async () => {
    const home = await makeTempHome()
    const picked = join(home, 'picked-repo')
    await mkdir(picked)
    const host = await standaloneFixture(home)
    try {
      const bridge = host.bridge.dispatch!
      expect((await bridge.groups())!.groups).toEqual([])
      host.chooseRoot.mockResolvedValueOnce({ canceled: false, filePaths: [picked] })
      const key = (await bridge.addFolder())!
      expect((await bridge.groups())!.groups).toEqual([{ key, name: 'picked-repo', dir: await realpath(picked), waiting: false, busy: false }])
      expect(await bridge.chat(key)).toEqual({ key, messages: [], runs: [], outside: [], tasks: [] })
      expect(await bridge.chat(key, 'msg-1')).toEqual({ key, messages: [], runs: [], outside: [], tasks: [] })
      expect((await bridge.board())!.items).toEqual([])
      expect((await bridge.decisions())!.items).toEqual([])
      expect((await bridge.recap())!).toMatchObject({ done: [], todo: [] })
      expect((await bridge.recap('2020-01-01'))!).toMatchObject({ day: '2020-01-01', done: [], todo: [] })
      expect(await bridge.recap('2026-02-30')).toBeNull()
      expect((await bridge.effect(7))!).toMatchObject({ days: 7, outcomeSince: null, reviews: { total: 0, blocked: 0 }, top: [] })
      expect((await bridge.effect(30))!).toMatchObject({ days: 30, outcomeSince: null, reviews: { total: 0, blocked: 0 }, top: [] })
      expect('jobs' in (await bridge.effect(7))!).toBe(false)
      expect(await bridge.effect(14 as 7)).toBeNull()
      expect(await bridge.chat('dir:/没有的')).toBeNull()
      expect(await bridge.say('dir:/没有的', '你好')).toBe('failed')

      const pngBytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00])
      const localImg = join(home, 'shot.png')
      await writeFile(localImg, pngBytes)
      // preload attach：有磁盘路径时走 { path }，粘贴截图没有路径时走 { name, bytes }，超大直接回 too-big 不走 IPC。
      host.getPathForFile.mockReturnValueOnce(localImg)
      const fromDisk = await bridge.attach(key, new File([pngBytes], 'shot.png'))
      expect(fromDisk).toMatchObject({ name: 'shot.png', kind: 'image', size: pngBytes.length })
      const pasted = await bridge.attach(key, new File([pngBytes], 'paste.png'))
      expect(pasted).toMatchObject({ name: 'paste.png', kind: 'image', size: pngBytes.length })
      const invokeCount = host.invoke.mock.calls.length
      expect(await bridge.attach(key, { name: 'huge.bin', size: 20 * 1024 * 1024 + 1, arrayBuffer: async () => new ArrayBuffer(0) } as unknown as File)).toBe('too-big')
      expect(host.invoke.mock.calls.length).toBe(invokeCount)
      if (typeof fromDisk === 'string') throw new Error('expected GroupFile')
      expect(await bridge.preview(fromDisk.id)).toMatch(/^data:/u)
      expect(await bridge.openResult(key, '没有这条', 0)).toBe(false)
      expect(await bridge.openFile(fromDisk.id)).toBe(true)
      expect(host.openPath).toHaveBeenCalledTimes(1)

      const handler = host.handlers.get('monitor:dispatch')!
      const forged = { ...host.event, sender: {} }
      for (const [args, refused] of [[['groups'], null], [['board'], null], [['decisions'], null], [['recap'], null], [['recap', '2026-04-10'], null], [['effect', 7], null], [['effect', 30], null],
        [['chat', key], null], [['chat', key, 'msg-1'], null], [['say', key, '你好'], 'failed'], [['halt', key], false], [['add-folder'], null],
        [['attach', key, { path: localImg }], 'failed'], [['preview', fromDisk.id], null], [['open-file', fromDisk.id], false], [['open-result', key, '消息', 0], false],
        [['detail', 'codex-worker/20251009-000001-1'], null], [['stop', 'codex-worker/20251009-000001-1'], 'failed']] as const) expect(await handler(forged, ...args)).toBe(refused)
      for (const [args, refused] of [
        [['bad-action'], null], [['detail', 42], null], [['stop', 42], 'failed'],
        [['decisions', 'extra'], null], [['recap', 42], null], [['recap', '2026-04-10', 'extra'], null],
        [['effect'], null], [['effect', 14], null], [['effect', '7'], null], [['effect', 7, 'extra'], null],
        [['say', key], 'failed'], [['say', key, 42], 'failed'], [['say', key, 'hi', undefined, 'not-array'], 'failed'], [['say', key, 'hi', undefined, [42]], 'failed'],
        [['attach', key], 'failed'], [['attach', key, { path: 'relative.png' }], 'failed'], [['attach', key, { path: picked }], 'failed'],
        [['attach', key, { name: 'a.png', bytes: [1, 2, 3] }], 'failed'], [['attach', key, { path: localImg }, 'extra'], 'failed'],
        [['preview'], null], [['preview', 42], null], [['preview', fromDisk.id, 'extra'], null],
        [['open-result', key, '消息', -1], false], [['open-result', key, '消息', 0.5], false],
        [['open-result', key, '消息', 1, localImg], false], [['open-result', key, 42, 0], false],
        [['open-file'], false], [['open-file', 42], false], [['open-file', fromDisk.id, 'extra'], false],
        [['chat'], null], [['chat', 42], null], [['chat', key, 42], null], [['chat', key, undefined], null], [['chat', key, 'a', 'b'], null],
      ] as const) expect(await handler(host.event, ...args)).toBe(refused)
    } finally {
      host.dispose()
    }
  })

  it('runsOn 与 days 按本机日期读取跨午夜记录、隐藏转派父记录，并拦截软链接与越界目录', async () => {
    const home = await makeTempHome()
    const sec = (year: number, month: number, day: number, hour: number, minute: number) =>
      Math.floor(new Date(year, month - 1, day, hour, minute, 0).getTime() / 1000)

    // 4 月 9 号开始并当天结束：看 10 号时不应包含。
    await createRun(home, 'codex-worker', '20260409-100000-101', { startedAt: sec(2026, 4, 9, 10, 0), pid: 101 }, {
      'task.md': '九号已结束',
      'exit': `0 ${sec(2026, 4, 9, 10, 5)}`,
    })
    // 4 月 9 号 23:50 开始，跨午夜到 10 号 00:10 结束：9 号和 10 号都能看到。
    await createRun(home, 'codex-worker', '20260409-235000-102', { startedAt: sec(2026, 4, 9, 23, 50), pid: 102 }, {
      'task.md': '跨午夜结束',
      'exit': `0 ${sec(2026, 4, 10, 0, 10)}`,
    })
    // 4 月 9 号 23:55 开始，没有 exit 但进程仍在跑：看 10 号也能看到。
    const aliveStarted = sec(2026, 4, 9, 23, 55)
    await createRun(home, 'codex-worker', '20260409-235500-103', { startedAt: aliveStarted, pid: 103 }, {
      'task.md': '跨午夜仍在跑',
    })
    // 4 月 10 号转派父记录与子记录：父记录应被隐藏。
    const parentDir = await createRun(home, 'agy-ask-plan', '20260410-120000-104', { startedAt: sec(2026, 4, 10, 12, 0), pid: 104 }, {
      'task.md': '原方案任务',
      'exit': `75 ${sec(2026, 4, 10, 12, 2)}`,
    })
    await createRun(home, 'codex-worker', '20260410-120200-105', {
      startedAt: sec(2026, 4, 10, 12, 2),
      pid: 105,
      parent: join(parentDir, 'codex'),
    }, {
      'task.md': '转派后的方案任务',
      'exit': `0 ${sec(2026, 4, 10, 12, 10)}`,
    })
    // 4 月 11 号开始的记录：看 10 号时不应包含。
    await createRun(home, 'codex-worker', '20260411-080000-106', { startedAt: sec(2026, 4, 11, 8, 0), pid: 106 }, {
      'task.md': '次日任务',
      'exit': `0 ${sec(2026, 4, 11, 8, 10)}`,
    })
    // 4 月 11 号 23:50 开始、12 号交回，12 号没有别的记录：12 号也要翻得到。
    await createRun(home, 'codex-worker', '20260411-235000-111', { startedAt: sec(2026, 4, 11, 23, 50), pid: 111 }, {
      'task.md': '深夜任务',
      'exit': `0 ${sec(2026, 4, 12, 0, 20)}`,
    })
    // 非法日期目录名：days() 必须忽略。
    await createRun(home, 'codex-worker', '20260230-100000-107', { startedAt: sec(2026, 4, 10, 10, 0), pid: 107 }, {
      'task.md': '非法日期目录',
      'exit': `0 ${sec(2026, 4, 10, 10, 5)}`,
    })

    // 越界软链接记录目录（指向 runs 外部）：runsOn 和 days 都必须拦截。
    const outsideRun = join(home, 'outside-run')
    await mkdir(outsideRun, { recursive: true })
    await writeFile(join(outsideRun, 'dispatch.json'), JSON.stringify({
      script: 'codex-worker',
      pid: 108,
      startedAt: sec(2026, 4, 10, 14, 0),
      session: 'sess-a',
      dir: '/work/demo-app',
      model: 'test-model',
      parent: '',
    }))
    await writeFile(join(outsideRun, 'exit'), `0 ${sec(2026, 4, 10, 14, 5)}`)
    await symlink(outsideRun, join(home, 'agent-tools', 'runs', 'codex-worker', '20260410-140000-108'))
    await symlink(outsideRun, join(home, 'agent-tools', 'runs', 'codex-worker', '20260405-140000-109'))

    // 软链接脚本目录（agy-worker 指向 runs 外部）：runsOn 和 days 都必须拦截。
    const outsideScript = join(home, 'outside-script')
    await mkdir(join(outsideScript, '20260406-100000-110'), { recursive: true })
    await writeFile(join(outsideScript, '20260406-100000-110', 'dispatch.json'), JSON.stringify({
      script: 'agy-worker',
      pid: 110,
      startedAt: sec(2026, 4, 10, 15, 0),
      session: 'sess-a',
      dir: '/work/demo-app',
      model: 'test-model',
      parent: '',
    }))
    await symlink(outsideScript, join(home, 'agent-tools', 'runs', 'agy-worker'))

    const disabled: string[] = []
    const inspectProcesses = async (pids: readonly number[]) => {
      const map = new Map<number, DispatchProcessInfo>()
      if (pids.includes(103)) map.set(103, { startedAt: aliveStarted * 1000, command: `/bin/bash ${join(home, 'bin', 'codex-worker')}` })
      return map
    }
    const dispatch = new Dispatch({
      home,
      now: () => new Date(2026, 3, 12, 10, 0, 0).getTime(),
      inspectProcesses,
      disabled: () => disabled,
    })

    // 非法日期返回 null。
    expect(await dispatch.runsOn('2026-02-30')).toBeNull()
    expect(await dispatch.runsOn('bad-day')).toBeNull()

    // 4 月 10 号：包含跨午夜结束、跨午夜仍在跑、转派后的子记录；不含 9 号已结束、父记录、11 号任务和软链目录。
    const day10 = (await dispatch.runsOn('2026-04-10'))!
    expect(day10.map(r => r.id)).toEqual([
      'codex-worker/20260410-120200-105',
      'codex-worker/20260409-235500-103',
      'codex-worker/20260409-235000-102',
    ])

    // days() 只含合法非软链目录的日期并升序排列（忽略 2026-02-30、软链 2026-04-05 和软链脚本 2026-04-06）。
    expect(await dispatch.days()).toEqual(['2026-04-09', '2026-04-10', '2026-04-11', '2026-04-12'])

    // 禁用了 codex 时，codex 目录被跳过，只剩合法的 agy-ask-plan（4 月 10 号）。
    disabled.push('codex')
    expect(await dispatch.days()).toEqual(['2026-04-10'])
    expect((await dispatch.runsOn('2026-04-10'))!.map(r => r.id)).toEqual(['agy-ask-plan/20260410-120000-104'])
  })

  it('effectRuns 解析 outcome.json、拦截坏文件和软链、排除临时目录与非写代码记录，并收集 try-N 日志', async () => {
    const home = await makeTempHome()
    const sec = (year: number, month: number, day: number, hour: number, minute: number) =>
      Math.floor(new Date(year, month - 1, day, hour, minute, 0).getTime() / 1000)
    const now = new Date(2026, 4, 10, 18, 0, 0).getTime()
    const since = new Date(2026, 4, 4, 0, 0, 0).getTime()

    const codexThread = '11111111-2222-4333-8444-555555555555'
    const rolloutDir = join(home, 'agent-tools', 'codex-home', 'sessions', '2026', '05', '10')
    await mkdir(rolloutDir, { recursive: true })
    const rolloutPath = join(rolloutDir, `rollout-2026-05-10T10-00-00-${codexThread}.jsonl`)
    await writeFile(rolloutPath, '{"type":"event_msg","payload":{"type":"token_count"}}\n')

    // 1. 合法 codex-worker 写代码 + try-1 共享同一 rollout + 有效 outcome.json。
    const codexRun = await createRun(home, 'codex-worker', '20260510-100000-201', {
      startedAt: sec(2026, 5, 10, 10, 0),
      pid: 201,
      dir: '/work/demo-app',
    }, {
      'task.md': '补导出接口',
      'exit': `0 ${sec(2026, 5, 10, 10, 8)}`,
      'outcome.json': JSON.stringify({ version: 1, result: 'passed', retries: 1 }),
      'events.jsonl': JSON.stringify({ type: 'thread.started', thread_id: codexThread }) + '\n',
    })
    await mkdir(join(codexRun, 'try-1'), { recursive: true })
    await writeFile(join(codexRun, 'try-1', 'events.jsonl'), JSON.stringify({ type: 'thread.started', thread_id: codexThread }) + '\n')
    // 软链 try-2 必须忽略。
    const outsideTry = join(home, 'outside-try')
    await mkdir(outsideTry, { recursive: true })
    await writeFile(join(outsideTry, 'events.jsonl'), JSON.stringify({ type: 'thread.started', thread_id: '99999999-2222-4333-8444-555555555555' }) + '\n')
    await symlink(outsideTry, join(codexRun, 'try-2'))

    // 2. agy-worker + try-1/try-2 + 损坏 outcome.json + 旧 gate.json（绝不能从 gate.json 推结果）。
    const agyThread = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
    const agyRun = await createRun(home, 'agy-worker', '20260510-110000-202', {
      startedAt: sec(2026, 5, 10, 11, 0),
      pid: 202,
      dir: '/work/demo-app',
    }, {
      'task.md': '补筛选逻辑',
      'exit': `0 ${sec(2026, 5, 10, 11, 6)}`,
      'outcome.json': '{broken json',
      'gate.json': JSON.stringify({ passed: true, result: 'passed' }),
      'events.jsonl': JSON.stringify({ conversation_id: agyThread, step_update: { usage: { input_tokens: 100 } } }) + '\n',
    })
    await mkdir(join(agyRun, 'try-1'), { recursive: true })
    await writeFile(join(agyRun, 'try-1', 'events.jsonl'), JSON.stringify({ conversation_id: agyThread, step_update: { usage: { input_tokens: 50 } } }) + '\n')
    await mkdir(join(agyRun, 'try-2'), { recursive: true })
    await writeFile(join(agyRun, 'try-2', 'events.jsonl'), JSON.stringify({ conversation_id: agyThread, step_update: { usage: { input_tokens: 60 } } }) + '\n')

    // 3. 各种非法 outcome.json（错版本、未知 result、负 retries、超大文件、软链）都当没有。
    await createRun(home, 'codex-worker', '20260510-120000-203', { startedAt: sec(2026, 5, 10, 12, 0), pid: 203 }, {
      'task.md': '错版本',
      'exit': `0 ${sec(2026, 5, 10, 12, 2)}`,
      'outcome.json': JSON.stringify({ version: 2, result: 'passed', retries: 0 }),
    })
    await createRun(home, 'codex-worker', '20260510-120100-204', { startedAt: sec(2026, 5, 10, 12, 1), pid: 204 }, {
      'task.md': '未知结果',
      'exit': `0 ${sec(2026, 5, 10, 12, 2)}`,
      'outcome.json': JSON.stringify({ version: 1, result: 'mystery', retries: 0 }),
    })
    await createRun(home, 'codex-worker', '20260510-120200-205', { startedAt: sec(2026, 5, 10, 12, 2), pid: 205 }, {
      'task.md': '负数重试',
      'exit': `1 ${sec(2026, 5, 10, 12, 3)}`,
      'outcome.json': JSON.stringify({ version: 1, result: 'passed', retries: -1 }),
    })
    await createRun(home, 'codex-worker', '20260510-120300-206', { startedAt: sec(2026, 5, 10, 12, 3), pid: 206 }, {
      'task.md': '超大 outcome',
      'exit': `0 ${sec(2026, 5, 10, 12, 4)}`,
      'outcome.json': JSON.stringify({ version: 1, result: 'passed', retries: 0, pad: 'x'.repeat(5000) }),
    })
    const outsideOutcome = join(home, 'outside-outcome.json')
    await writeFile(outsideOutcome, JSON.stringify({ version: 1, result: 'passed', retries: 0 }))
    const symOutcomeRun = await createRun(home, 'codex-worker', '20260510-120400-207', { startedAt: sec(2026, 5, 10, 12, 4), pid: 207 }, {
      'task.md': '软链 outcome',
      'exit': `0 ${sec(2026, 5, 10, 12, 5)}`,
    })
    await symlink(outsideOutcome, join(symOutcomeRun, 'outcome.json'))

    // 4. 临时目录（/tmp 和 /private/tmp 下）的写代码和审查记录一律排除。
    await createRun(home, 'codex-worker', '20260510-121000-208', { startedAt: sec(2026, 5, 10, 12, 10), pid: 208, dir: '/tmp/scratch' }, {
      'task.md': '临时目录写活',
      'exit': `0 ${sec(2026, 5, 10, 12, 11)}`,
    })
    await createRun(home, 'agy-worker', '20260510-121100-209', { startedAt: sec(2026, 5, 10, 12, 11), pid: 209, dir: '/private/tmp/exp' }, {
      'task.md': 'private tmp 写活',
      'exit': `0 ${sec(2026, 5, 10, 12, 12)}`,
    })
    await createRun(home, 'codex-review', '20260510-121200-210', { startedAt: sec(2026, 5, 10, 12, 12), pid: 210, dir: '/tmp' }, {
      'exit': `2 ${sec(2026, 5, 10, 12, 13)}`,
    })

    // 5. 只读模式 codex-worker、agy-ask-*、codex-browser 不计入。
    await createRun(home, 'codex-worker', '20260510-122000-211', { startedAt: sec(2026, 5, 10, 12, 20), pid: 211 }, {
      'task.md': '【只读任务】不要修改任何文件。\n\n排查原因',
      'exit': `0 ${sec(2026, 5, 10, 12, 21)}`,
    })
    await createRun(home, 'agy-ask-plan', '20260510-122100-212', { startedAt: sec(2026, 5, 10, 12, 21), pid: 212 }, {
      'prompt.md': '方案咨询',
      'exit': `0 ${sec(2026, 5, 10, 12, 22)}`,
    })
    await createRun(home, 'codex-browser', '20260510-122200-213', { startedAt: sec(2026, 5, 10, 12, 22), pid: 213 }, {
      'task.md': '浏览器检查',
      'exit': `0 ${sec(2026, 5, 10, 12, 23)}`,
    })

    // 6. codex-review：退出码 0/2/3 保留，退出码 1 和正在跑的不算；即使带 parent 指向 codexRun 也不隐藏 codexRun。
    await createRun(home, 'codex-review', '20260510-123000-214', {
      startedAt: sec(2026, 5, 10, 12, 30),
      pid: 214,
      parent: codexRun,
    }, { 'exit': `0 ${sec(2026, 5, 10, 12, 31)}` })
    await createRun(home, 'codex-review', '20260510-123100-215', { startedAt: sec(2026, 5, 10, 12, 31), pid: 215 }, {
      'exit': `2 ${sec(2026, 5, 10, 12, 32)}`,
    })
    await createRun(home, 'codex-review', '20260510-123200-216', { startedAt: sec(2026, 5, 10, 12, 32), pid: 216 }, {
      'exit': `3 ${sec(2026, 5, 10, 12, 33)}`,
    })
    await createRun(home, 'codex-review', '20260510-123300-217', { startedAt: sec(2026, 5, 10, 12, 33), pid: 217 }, {
      'exit': `1 ${sec(2026, 5, 10, 12, 34)}`,
    })
    await createRun(home, 'codex-review', '20260510-123400-218', { startedAt: sec(2026, 5, 10, 12, 34), pid: 218 }, {})

    // 7. 正在跑的写代码活标记 running: true。
    const liveStarted = sec(2026, 5, 10, 17, 50)
    await createRun(home, 'codex-worker', '20260510-175000-219', { startedAt: liveStarted, pid: 219 }, {
      'task.md': '还在跑的活',
    })

    const dispatch = new Dispatch({
      home,
      now: () => now,
      inspectProcesses: async pids => {
        const map = new Map<number, DispatchProcessInfo>()
        if (pids.includes(219)) map.set(219, { startedAt: liveStarted * 1000, command: `/bin/bash ${join(home, 'bin', 'codex-worker')}` })
        return map
      },
    })

    const data = (await dispatch.effectRuns(since, now))!
    const writesById = new Map(data.writes.map(item => [item.id, item]))
    expect([...writesById.keys()].sort()).toEqual([
      'agy-worker/20260510-110000-202',
      'codex-worker/20260510-100000-201',
      'codex-worker/20260510-120000-203',
      'codex-worker/20260510-120100-204',
      'codex-worker/20260510-120200-205',
      'codex-worker/20260510-120300-206',
      'codex-worker/20260510-120400-207',
      'codex-worker/20260510-175000-219',
    ])

    const codexItem = writesById.get('codex-worker/20260510-100000-201')!
    expect(codexItem.outcome).toEqual({ result: 'passed', retries: 1 })
    expect(codexItem.thread).toBe(codexThread)
    // 根 events.jsonl 和 try-1 共享同一 rollout，只留一份日志；软链 try-2 被忽略并标不完整。
    expect(codexItem.logs).toHaveLength(1)
    expect(codexItem.logs[0]!.path).toBe(await realpath(rolloutPath))
    expect(codexItem.logsIncomplete).toBe(true)

    const agyItem = writesById.get('agy-worker/20260510-110000-202')!
    expect(agyItem.outcome).toBeUndefined()
    expect(agyItem.thread).toBe(agyThread)
    expect(agyItem.logsIncomplete).toBeUndefined()
    // 收集 try-1、try-2 和根 events.jsonl 共 3 份日志。
    expect(agyItem.logs).toHaveLength(3)

    for (const badId of [
      'codex-worker/20260510-120000-203',
      'codex-worker/20260510-120100-204',
      'codex-worker/20260510-120200-205',
      'codex-worker/20260510-120300-206',
      'codex-worker/20260510-120400-207',
    ]) {
      expect(writesById.get(badId)!.outcome).toBeUndefined()
    }
    expect(writesById.get('codex-worker/20260510-175000-219')!.running).toBe(true)

    expect(data.reviews.map(r => [r.id, r.exitCode]).sort()).toEqual([
      ['codex-review/20260510-123000-214', 0],
      ['codex-review/20260510-123100-215', 2],
      ['codex-review/20260510-123200-216', 3],
    ])

    // 少了其中一次的日志（打回的或主日志），整件活标不完整，不拿剩下的凑数。
    for (const lost of ['try-1/events.jsonl', 'events.jsonl']) {
      const file = join(agyRun, lost), kept = await readFile(file, 'utf8')
      await rm(file)
      const again = await new Dispatch({ home, now: () => now, inspectProcesses: async () => new Map() }).effectRuns(since, now)
      expect(again!.writes.find(run => run.id === agyItem.id)).toMatchObject({ logsIncomplete: true })
      await writeFile(file, kept)
    }

    // 没装派活脚本时返回 null。
    const emptyHome = await makeTempHome(false)
    const missing = new Dispatch({ home: emptyHome, now: () => now, inspectProcesses: async () => new Map() })
    expect(await missing.effectRuns(since, now)).toBeNull()
  })

  it('effectRuns 追齐窗口前同会话派活、收集只读与临时目录挡板、支持扫描上限、重读刚结束 exit 且一轮只建一次 rollout 索引', async () => {
    const home = await makeTempHome()
    const sec = (year: number, month: number, day: number, hour: number, minute: number) =>
      Math.floor(new Date(year, month - 1, day, hour, minute, 0).getTime() / 1000)
    const now = new Date(2026, 4, 15, 18, 0, 0).getTime()
    const since = new Date(2026, 4, 9, 0, 0, 0).getTime()

    const sharedThread = '11111111-aaaa-4111-8111-111111111111'
    const unrelatedThread = '22222222-bbbb-4222-8222-222222222222'
    const missingA = '33333333-cccc-4333-8333-333333333333'
    const missingB = '44444444-dddd-4444-8444-444444444444'
    const rolloutDir = join(home, 'agent-tools', 'codex-home', 'sessions', '2026', '05', '05')
    await mkdir(rolloutDir, { recursive: true })
    const rolloutPath = join(rolloutDir, `rollout-2026-05-05T10-00-00-${sharedThread}.jsonl`)
    await writeFile(rolloutPath, '{"type":"session_meta","payload":{"id":"11111111-aaaa-4111-8111-111111111111"}}\n')

    // 窗口前（5 月 5 号）同一会话第一次派活：应被追齐。
    await createRun(home, 'codex-worker', '20260505-100000-301', {
      startedAt: sec(2026, 5, 5, 10, 0), pid: 301, dir: '/work/demo-app',
    }, {
      'task.md': '更早一次派活',
      'exit': `1 ${sec(2026, 5, 5, 10, 5)}`,
      'outcome.json': JSON.stringify({ version: 1, result: 'check_failed', retries: 1 }),
      'events.jsonl': JSON.stringify({ type: 'thread.started', thread_id: sharedThread }) + '\n',
    })
    // 窗口前无关会话派活：不应被追齐。
    await createRun(home, 'codex-worker', '20260505-110000-302', {
      startedAt: sec(2026, 5, 5, 11, 0), pid: 302, dir: '/work/demo-app',
    }, {
      'task.md': '窗口外无关活',
      'exit': `0 ${sec(2026, 5, 5, 11, 5)}`,
      'events.jsonl': JSON.stringify({ type: 'thread.started', thread_id: unrelatedThread }) + '\n',
    })
    // 窗口内续接同一会话。
    await createRun(home, 'codex-worker', '20260515-100000-303', {
      startedAt: sec(2026, 5, 15, 10, 0), pid: 303, dir: '/work/demo-app',
    }, {
      'task.md': '窗口内续接',
      'exit': `0 ${sec(2026, 5, 15, 10, 4)}`,
      'outcome.json': JSON.stringify({ version: 1, result: 'passed', retries: 0 }),
      'events.jsonl': JSON.stringify({ type: 'thread.started', thread_id: sharedThread }) + '\n',
    })
    // 同会话只读续接与 /tmp 派活：不进 writes，但进 excluded 挡板。
    await createRun(home, 'codex-worker', '20260515-101000-304', {
      startedAt: sec(2026, 5, 15, 10, 10), pid: 304, dir: '/work/demo-app',
    }, {
      'task.md': '【只读任务】查日志',
      'exit': `0 ${sec(2026, 5, 15, 10, 12)}`,
      'events.jsonl': JSON.stringify({ type: 'thread.started', thread_id: sharedThread }) + '\n',
    })
    await createRun(home, 'codex-worker', '20260515-102000-305', {
      startedAt: sec(2026, 5, 15, 10, 20), pid: 305, dir: '/tmp/scratch',
    }, {
      'task.md': '临时目录续接',
      'exit': `0 ${sec(2026, 5, 15, 10, 22)}`,
      'events.jsonl': JSON.stringify({ type: 'thread.started', thread_id: sharedThread }) + '\n',
    })

    // 两个缺失 rollout 的 Codex 活：都标 logsIncomplete，且一轮扫描只建一次 sessions 目录索引。
    await createRun(home, 'codex-worker', '20260515-110000-306', {
      startedAt: sec(2026, 5, 15, 11, 0), pid: 306, dir: '/work/demo-app',
    }, {
      'task.md': '缺日志甲',
      'exit': `0 ${sec(2026, 5, 15, 11, 2)}`,
      'events.jsonl': JSON.stringify({ type: 'thread.started', thread_id: missingA }) + '\n',
    })
    await createRun(home, 'codex-worker', '20260515-110500-307', {
      startedAt: sec(2026, 5, 15, 11, 5), pid: 307, dir: '/work/demo-app',
    }, {
      'task.md': '缺日志乙',
      'exit': `0 ${sec(2026, 5, 15, 11, 7)}`,
      'events.jsonl': JSON.stringify({ type: 'thread.started', thread_id: missingB }) + '\n',
    })

    // 超过 50 个 try-N 目录：标 logsIncomplete。
    const tooManyTries = await createRun(home, 'agy-worker', '20260515-120000-308', {
      startedAt: sec(2026, 5, 15, 12, 0), pid: 308, dir: '/work/demo-app',
    }, {
      'task.md': '重试超限',
      'exit': `0 ${sec(2026, 5, 15, 12, 2)}`,
      'events.jsonl': JSON.stringify({ conversation_id: 'aaaa1111-0000-4000-8000-000000000001' }) + '\n',
    })
    for (let i = 1; i <= 51; i++) {
      await mkdir(join(tooManyTries, `try-${i}`), { recursive: true })
    }

    // 扫描时刚好结束的写代码与审查记录：初始没有 exit，在 inspectProcesses 期间落盘 exit，应重读出正确退出码。
    const justDoneWrite = await createRun(home, 'codex-worker', '20260515-130000-309', {
      startedAt: sec(2026, 5, 15, 13, 0), pid: 309, dir: '/work/demo-app',
    }, {
      'task.md': '刚好结束的写活',
    })
    const justDoneReview = await createRun(home, 'codex-review', '20260515-130100-310', {
      startedAt: sec(2026, 5, 15, 13, 1), pid: 310, dir: '/work/demo-app',
    }, {})

    const sessionsRoot = await realpath(join(home, 'agent-tools', 'codex-home', 'sessions'))
    vi.mocked(readdir).mockClear()
    const dispatch = new Dispatch({
      home,
      now: () => now,
      inspectProcesses: async () => {
        await writeFile(join(justDoneWrite, 'exit'), `0 ${sec(2026, 5, 15, 13, 2)}`)
        await writeFile(join(justDoneReview, 'exit'), `2 ${sec(2026, 5, 15, 13, 3)}`)
        return new Map()
      },
    })
    const data = (await dispatch.effectRuns(since, now))!
    const writesById = new Map(data.writes.map(item => [item.id, item]))
    // 追齐了 5 月 5 号同会话派活，未追回无关旧派活。
    expect(writesById.has('codex-worker/20260505-100000-301')).toBe(true)
    expect(writesById.has('codex-worker/20260505-110000-302')).toBe(false)
    expect(writesById.get('codex-worker/20260505-100000-301')!.logsIncomplete).toBeUndefined()
    expect(writesById.get('codex-worker/20260515-100000-303')!.logsIncomplete).toBeUndefined()
    // 排除的只读续接与 /tmp 派活作为挡板返回。
    expect(data.excluded.map(item => item.startedAt).sort((a, b) => a - b)).toEqual([
      sec(2026, 5, 15, 10, 10) * 1000,
      sec(2026, 5, 15, 10, 20) * 1000,
    ])
    expect(data.excluded.every(item => item.logs.length === 1)).toBe(true)
    // 缺失 rollout 和 try-N 超限均标 logsIncomplete。
    expect(writesById.get('codex-worker/20260515-110000-306')!.logsIncomplete).toBe(true)
    expect(writesById.get('codex-worker/20260515-110500-307')!.logsIncomplete).toBe(true)
    expect(writesById.get('agy-worker/20260515-120000-308')!.logsIncomplete).toBe(true)
    // 刚好结束的活重读 exit 成功，不误报无退出码。
    expect(writesById.get('codex-worker/20260515-130000-309')).toMatchObject({
      running: false,
      exitCode: 0,
      endedAt: sec(2026, 5, 15, 13, 2) * 1000,
    })
    expect(data.reviews).toEqual([
      { id: 'codex-review/20260515-130100-310', dir: '/work/demo-app', session: 'sess-a', startedAt: sec(2026, 5, 15, 13, 1) * 1000, exitCode: 2 },
    ])
    // 同一轮扫描内，即使有两个缺失 rollout 的会话，sessions 根目录只扫描建索引一次。
    const sessionRootReads = vi.mocked(readdir).mock.calls.filter(call => String(call[0]) === sessionsRoot)
    expect(sessionRootReads).toHaveLength(1)

    // 扫描上限截断只保留最新的目录。
    const limited = new Dispatch({
      home,
      now: () => now,
      effectScanLimit: 2,
      inspectProcesses: async () => new Map(),
    })
    const capped = (await limited.effectRuns(since, now))!
    expect(capped.writes.length + capped.reviews.length).toBeLessThanOrEqual(2)
  })

  it('effectRuns 的 outcomeSince 取历史上最早一条有效 outcome.json，跳过坏文件/软链/临时目录/只读/运行中，找到后不重复扫描', async () => {
    const home = await makeTempHome()
    const sec = (year: number, month: number, day: number, hour: number, minute: number) =>
      Math.floor(new Date(year, month - 1, day, hour, minute, 0).getTime() / 1000)
    const now = new Date(2026, 4, 20, 18, 0, 0).getTime()
    const since7 = new Date(2026, 4, 14, 0, 0, 0).getTime()
    const since30 = new Date(2026, 3, 21, 0, 0, 0).getTime()

    // 更早的各种无效记录（都在 30 天窗口外），必须全部跳过。
    const badBrokenDir = await createRun(home, 'codex-worker', '20260201-090000-401', {
      startedAt: sec(2026, 2, 1, 9, 0), pid: 401, dir: '/work/demo-app',
    }, {
      'task.md': '坏 JSON',
      'exit': `0 ${sec(2026, 2, 1, 9, 2)}`,
      'outcome.json': '{broken',
    })
    await createRun(home, 'codex-worker', '20260201-090100-402', {
      startedAt: sec(2026, 2, 1, 9, 1), pid: 402, dir: '/work/demo-app',
    }, {
      'task.md': '错版本',
      'exit': `0 ${sec(2026, 2, 1, 9, 2)}`,
      'outcome.json': JSON.stringify({ version: 2, result: 'passed', retries: 0 }),
    })
    await createRun(home, 'codex-worker', '20260201-090200-403', {
      startedAt: sec(2026, 2, 1, 9, 2), pid: 403, dir: '/work/demo-app',
    }, {
      'task.md': '超大小',
      'exit': `0 ${sec(2026, 2, 1, 9, 3)}`,
      'outcome.json': JSON.stringify({ version: 1, result: 'passed', retries: 0, pad: 'x'.repeat(5000) }),
    })
    const outsideOutcome = join(home, 'outside-early-outcome.json')
    await writeFile(outsideOutcome, JSON.stringify({ version: 1, result: 'passed', retries: 0 }))
    const symRun = await createRun(home, 'agy-worker', '20260201-090300-404', {
      startedAt: sec(2026, 2, 1, 9, 3), pid: 404, dir: '/work/demo-app',
    }, {
      'task.md': '软链 outcome',
      'exit': `0 ${sec(2026, 2, 1, 9, 4)}`,
    })
    await symlink(outsideOutcome, join(symRun, 'outcome.json'))
    await createRun(home, 'codex-worker', '20260201-090400-405', {
      startedAt: sec(2026, 2, 1, 9, 4), pid: 405, dir: '/tmp/scratch',
    }, {
      'task.md': '临时目录',
      'exit': `0 ${sec(2026, 2, 1, 9, 5)}`,
      'outcome.json': JSON.stringify({ version: 1, result: 'passed', retries: 0 }),
    })
    await createRun(home, 'codex-worker', '20260201-090500-406', {
      startedAt: sec(2026, 2, 1, 9, 5), pid: 406, dir: '/work/demo-app',
    }, {
      'task.md': '【只读任务】查日志\n\n细节',
      'exit': `0 ${sec(2026, 2, 1, 9, 6)}`,
      'outcome.json': JSON.stringify({ version: 1, result: 'passed', retries: 0 }),
    })
    const liveStarted = sec(2026, 2, 1, 9, 6)
    await createRun(home, 'codex-worker', '20260201-090600-407', {
      startedAt: liveStarted, pid: 407, dir: '/work/demo-app',
    }, {
      'task.md': '还在跑的活',
      'outcome.json': JSON.stringify({ version: 1, result: 'passed', retries: 0 }),
    })

    // 窗口外最早的一条有效 outcome.json（2 月 10 号）。
    const earliestAt = sec(2026, 2, 10, 10, 0) * 1000
    const earliestDir = await createRun(home, 'agy-worker', '20260210-100000-408', {
      startedAt: sec(2026, 2, 10, 10, 0), pid: 408, dir: '/work/demo-app',
    }, {
      'task.md': '最早有效记录',
      'exit': `0 ${sec(2026, 2, 10, 10, 5)}`,
      'outcome.json': JSON.stringify({ version: 1, result: 'passed', retries: 0 }),
    })

    // 比最早有效记录更晚的一批窗口外目录（超过并发批大小 8），找到第一条有效的就停，不应扫到末尾的目录。
    let laterOutsideDir = ''
    for (let i = 1; i <= 10; i++) {
      const pid = 410 + i
      const dir = await createRun(home, 'codex-worker', `2026030${Math.min(i, 9)}-100${i < 10 ? '0' + i : i}00-${pid}`, {
        startedAt: sec(2026, 3, Math.min(i, 9), 10, i), pid, dir: '/work/demo-app',
      }, {
        'task.md': `更晚的旧记录 ${i}`,
        'exit': `0 ${sec(2026, 3, Math.min(i, 9), 10, i + 1)}`,
        'outcome.json': JSON.stringify({ version: 1, result: 'passed', retries: 0 }),
      })
      if (i === 10) laterOutsideDir = dir
    }

    // 7 天窗口内的记录。
    await createRun(home, 'codex-worker', '20260519-100000-430', {
      startedAt: sec(2026, 5, 19, 10, 0), pid: 430, dir: '/work/demo-app',
    }, {
      'task.md': '窗口内记录',
      'exit': `0 ${sec(2026, 5, 19, 10, 3)}`,
      'outcome.json': JSON.stringify({ version: 1, result: 'passed', retries: 0 }),
    })

    const dispatch = new Dispatch({
      home,
      now: () => now,
      inspectProcesses: async pids => {
        const map = new Map<number, DispatchProcessInfo>()
        if (pids.includes(407)) map.set(407, { startedAt: liveStarted * 1000, command: `/bin/bash ${join(home, 'bin', 'codex-worker')}` })
        return map
      },
    })

    const earliestReal = await realpath(earliestDir)
    const badBrokenReal = await realpath(badBrokenDir)
    const laterOutsideReal = await realpath(laterOutsideDir)

    vi.mocked(lstat).mockClear()
    vi.mocked(open).mockClear()
    const first = (await dispatch.effectRuns(since7, now))!
    expect(first.outcomeSince).toBe(earliestAt)
    // 找到 2 月 10 号第一条有效的就停，后续更晚批次的窗口外目录不该被查 outcome.json。
    const laterTouched = vi.mocked(lstat).mock.calls.some(call => String(call[0]).startsWith(laterOutsideReal))
    expect(laterTouched).toBe(false)

    // 找到后记住，切换 30 天窗口或再次调用时都不再重复扫描旧目录。
    vi.mocked(lstat).mockClear()
    vi.mocked(open).mockClear()
    const second = (await dispatch.effectRuns(since30, now))!
    expect(second.outcomeSince).toBe(earliestAt)
    expect(vi.mocked(lstat).mock.calls.some(call => String(call[0]).startsWith(earliestReal))).toBe(false)
    expect(vi.mocked(lstat).mock.calls.some(call => String(call[0]).startsWith(badBrokenReal))).toBe(false)
    expect(vi.mocked(open).mock.calls.some(call => String(call[0]).startsWith(earliestReal))).toBe(false)
  })

  it('effectRuns 未找到有效 outcome.json 时记住已查过且已结束的旧目录，未结束目录完成后可被找到', async () => {
    const home = await makeTempHome()
    const sec = (year: number, month: number, day: number, hour: number, minute: number) =>
      Math.floor(new Date(year, month - 1, day, hour, minute, 0).getTime() / 1000)
    const now = new Date(2026, 4, 20, 18, 0, 0).getTime()
    const since = new Date(2026, 4, 14, 0, 0, 0).getTime()

    // 窗口外已结束且无有效 outcome.json 的旧目录。
    const oldNoOutcome = await createRun(home, 'codex-worker', '20260301-100000-501', {
      startedAt: sec(2026, 3, 1, 10, 0), pid: 501, dir: '/work/demo-app',
    }, {
      'task.md': '旧无结果',
      'exit': `0 ${sec(2026, 3, 1, 10, 2)}`,
    })
    const oldBadOutcome = await createRun(home, 'agy-worker', '20260302-100000-502', {
      startedAt: sec(2026, 3, 2, 10, 0), pid: 502, dir: '/work/demo-app',
    }, {
      'task.md': '旧坏文件',
      'exit': `0 ${sec(2026, 3, 2, 10, 2)}`,
      'outcome.json': '{not-json',
    })
    // 正在跑、尚未写 exit 的目录，不能被记为已结束。
    const pendingStarted = sec(2026, 3, 5, 10, 0)
    const pendingDir = await createRun(home, 'codex-worker', '20260305-100000-503', {
      startedAt: pendingStarted, pid: 503, dir: '/work/demo-app',
    }, {
      'task.md': '尚未结束的活',
    })

    const oldNoReal = await realpath(oldNoOutcome)
    const oldBadReal = await realpath(oldBadOutcome)
    const pendingReal = await realpath(pendingDir)

    const dispatch = new Dispatch({
      home,
      now: () => now,
      inspectProcesses: async () => new Map(),
    })

    const round1 = (await dispatch.effectRuns(since, now))!
    expect(round1.outcomeSince).toBeNull()

    // 第二轮扫描：已结束的两个旧目录不再触发 lstat/open，未结束目录仍会被检查。
    vi.mocked(lstat).mockClear()
    vi.mocked(open).mockClear()
    const round2 = (await dispatch.effectRuns(since, now))!
    expect(round2.outcomeSince).toBeNull()
    expect(vi.mocked(lstat).mock.calls.some(call => String(call[0]).startsWith(oldNoReal))).toBe(false)
    expect(vi.mocked(lstat).mock.calls.some(call => String(call[0]).startsWith(oldBadReal))).toBe(false)
    expect(vi.mocked(open).mock.calls.some(call => String(call[0]).startsWith(oldNoReal))).toBe(false)
    expect(vi.mocked(open).mock.calls.some(call => String(call[0]).startsWith(oldBadReal))).toBe(false)
    expect(vi.mocked(lstat).mock.calls.some(call => String(call[0]).startsWith(pendingReal))).toBe(true)

    // 未结束目录跑完写下 exit 和有效 outcome.json 后，第三轮应立刻找到并记住。
    await writeFile(join(pendingDir, 'exit'), `0 ${sec(2026, 3, 5, 10, 5)}`)
    await writeFile(join(pendingDir, 'outcome.json'), JSON.stringify({ version: 1, result: 'passed', retries: 0 }))
    const round3 = (await dispatch.effectRuns(since, now))!
    expect(round3.outcomeSince).toBe(pendingStarted * 1000)

    // 第四轮命中内存缓存，不再访问该目录。
    vi.mocked(lstat).mockClear()
    vi.mocked(open).mockClear()
    const round4 = (await dispatch.effectRuns(since, now))!
    expect(round4.outcomeSince).toBe(pendingStarted * 1000)
    expect(vi.mocked(lstat).mock.calls.some(call => String(call[0]).startsWith(pendingReal))).toBe(false)
    expect(vi.mocked(open).mock.calls.some(call => String(call[0]).startsWith(pendingReal))).toBe(false)
  })

  it('主进程 IPC 接线支持 effect(7/30) 并拒绝非法参数与伪造来源', async () => {
    const home = await makeTempHome()
    const host = await standaloneFixture(home)
    try {
      const bridge = host.bridge.dispatch!
      const snap7 = (await bridge.effect(7))!
      expect(snap7).toMatchObject({
        days: 7,
        outcomeSince: null,
        reviews: { total: 0, blocked: 0 },
        top: [],
      })
      expect('jobs' in snap7).toBe(false)
      const snap30 = (await bridge.effect(30))!
      expect(snap30).toMatchObject({
        days: 30,
        outcomeSince: null,
        reviews: { total: 0, blocked: 0 },
        top: [],
      })
      expect('jobs' in snap30).toBe(false)
      expect(await bridge.effect(14 as 7)).toBeNull()

      const handler = host.handlers.get('monitor:dispatch')!
      const forged = { ...host.event, sender: {} }
      expect(await handler(forged, 'effect', 7)).toBeNull()
      expect(await handler(forged, 'effect', 30)).toBeNull()
      for (const args of [['effect'], ['effect', 14], ['effect', '7'], ['effect', 7, 'extra']] as const) {
        expect(await handler(host.event, ...args)).toBeNull()
      }
    } finally {
      host.dispose()
    }
  })

  it('codex-review 按 dispatch.json 里的 model 区分 Antigravity 与 Codex（缺 model 仍算 Codex），来源关闭同步过滤各入口', async () => {
    const home = await makeTempHome()
    const sec = (year: number, month: number, day: number, hour: number, minute = 0) =>
      Math.floor(new Date(year, month - 1, day, hour, minute, 0).getTime() / 1000)
    const now = new Date(2026, 4, 15, 18, 0, 0).getTime()

    // 1. Antigravity 审查（gemini- 开头，今天，群内）
    const agyGeminiId = 'codex-review/20260515-150000-401'
    await createRun(home, 'codex-review', '20260515-150000-401', {
      startedAt: sec(2026, 5, 15, 15, 0), pid: 401, dir: '/work/demo-app', session: 'sess-group', model: 'gemini-4-carbon-high',
    }, {
      'report.md': '审查通过。\n挡上线：0\n',
      'events.jsonl': JSON.stringify({ step_update: { usage: { input_tokens: 100 } } }) + '\n',
      'exit': `0 ${sec(2026, 5, 15, 15, 2)}`,
    })
    // 2. Antigravity 审查（claude- 开头，今天，群外，两轮未过退出码 3）
    const agyClaudeId = 'codex-review/20260515-160000-402'
    await createRun(home, 'codex-review', '20260515-160000-402', {
      startedAt: sec(2026, 5, 15, 16, 0), pid: 402, dir: '/work/demo-app', session: 'sess-outside', model: 'claude-opus-4-6-high',
    }, {
      'report.md': '还有问题。\n挡上线：1\n',
      'exit': `3 ${sec(2026, 5, 15, 16, 3)}`,
    })
    // 3. Codex 审查（gpt- 开头，昨天）
    const codexId = 'codex-review/20260514-140000-403'
    await createRun(home, 'codex-review', '20260514-140000-403', {
      startedAt: sec(2026, 5, 14, 14, 0), pid: 403, dir: '/work/demo-app', session: 'sess-outside', model: 'gpt-6.3-astra',
    }, {
      'report.md': '发现问题。\n挡上线：2\n',
      'exit': `2 ${sec(2026, 5, 14, 14, 2)}`,
    })
    // 4. 缺 model 的旧记录（前天）：仍算 Codex
    const legacyId = 'codex-review/20260513-110000-404'
    const legacyDir = join(home, 'agent-tools', 'runs', 'codex-review', '20260513-110000-404')
    await mkdir(legacyDir, { recursive: true })
    await writeFile(join(legacyDir, 'dispatch.json'), JSON.stringify({
      script: 'codex-review', pid: 404, startedAt: sec(2026, 5, 13, 11, 0), session: 'sess-outside', dir: '/work/demo-app',
    }))
    await writeFile(join(legacyDir, 'exit'), `0 ${sec(2026, 5, 13, 11, 1)}`)

    const disabled: string[] = []
    const dispatch = new Dispatch({
      home,
      now: () => now,
      disabled: () => disabled,
      inspectProcesses: async () => new Map(),
    })

    // 未关来源：按模型分清两家，缺 model 仍算 Codex。
    const allState = (await dispatch.state())!
    const byId = new Map(allState.runs.map(r => [r.id, r]))
    expect(byId.get(agyGeminiId)).toMatchObject({ agent: 'antigravity', role: 'review', model: 'gemini-4-carbon-high' })
    expect(byId.get(agyClaudeId)).toMatchObject({ agent: 'antigravity', role: 'review', model: 'claude-opus-4-6-high' })
    expect((await dispatch.runsOn('2026-05-14'))![0]).toMatchObject({ id: codexId, agent: 'codex', role: 'review' })
    expect((await dispatch.runsOn('2026-05-13'))![0]).toMatchObject({ id: legacyId, agent: 'codex', role: 'review', model: '' })
    expect((await dispatch.detail(agyGeminiId))!.run.agent).toBe('antigravity')
    expect((await dispatch.detail(legacyId))!.run.agent).toBe('codex')
    expect(await dispatch.days()).toEqual(['2026-05-13', '2026-05-14', '2026-05-15'])

    // 关掉 Codex：保留 Antigravity 审查，过滤掉 Codex 与旧记录。
    disabled.splice(0, disabled.length, 'codex')
    expect((await dispatch.state())!.runs.map(r => r.id).sort()).toEqual([agyGeminiId, agyClaudeId])
    expect(await dispatch.runsOn('2026-05-15')).toHaveLength(2)
    expect(await dispatch.runsOn('2026-05-14')).toEqual([])
    expect(await dispatch.days()).toEqual(['2026-05-15'])
    expect((await dispatch.detail(agyGeminiId))!.run.agent).toBe('antigravity')
    expect(await dispatch.detail(codexId)).toBeNull()
    expect(await dispatch.detail(legacyId)).toBeNull()
    expect((await dispatch.effectRuns(new Date(2026, 4, 10).getTime(), now))!.reviews.map(r => r.id).sort()).toEqual([agyGeminiId, agyClaudeId])
    expect((await dispatch.usageLogs([agyGeminiId, codexId])).map(l => l.agent)).toEqual(['antigravity'])

    // 关掉 Antigravity：保留 Codex 与旧记录，过滤掉 Antigravity 审查。
    disabled.splice(0, disabled.length, 'antigravity')
    expect((await dispatch.state())!.runs).toEqual([])
    expect(await dispatch.runsOn('2026-05-15')).toEqual([])
    expect((await dispatch.runsOn('2026-05-14'))!.map(r => r.id)).toEqual([codexId])
    expect(await dispatch.days()).toEqual(['2026-05-13', '2026-05-14'])
    expect(await dispatch.detail(agyGeminiId)).toBeNull()
    expect((await dispatch.detail(codexId))!.run.agent).toBe('codex')
    expect((await dispatch.detail(legacyId))!.run.agent).toBe('codex')
    expect((await dispatch.effectRuns(new Date(2026, 4, 10).getTime(), now))!.reviews.map(r => r.id).sort()).toEqual([legacyId, codexId])
    expect(await dispatch.usageLogs([agyGeminiId])).toEqual([])

    // 两家都关掉：全部隐藏。
    disabled.splice(0, disabled.length, 'codex', 'antigravity')
    expect((await dispatch.state())!.runs).toEqual([])
    expect(await dispatch.days()).toEqual([])
    expect((await dispatch.effectRuns(new Date(2026, 4, 10).getTime(), now))!.reviews).toEqual([])

    // 群里汇报、总看板、每日小结均按实际模型归属到 Antigravity。
    disabled.length = 0
    const storeDir = join(home, 'groups-store')
    await mkdir(storeDir, { recursive: true })
    await writeFile(join(storeDir, 'groups.json'), JSON.stringify({
      'dir:/work/demo-app': { dir: '/work/demo-app', session: 'sess-group' },
    }))
    const groups = new Groups({
      store: storeDir,
      home,
      now: () => now,
      disabled: () => disabled,
      projects: { read: async () => [{ key: 'dir:/work/demo-app', name: 'demo-app', chats: [{ dir: '/work/demo-app', hidden: false }] }] },
      cli: { available: async () => ({ state: { agent: 'claude', available: true } }), root: async () => join(home, '.claude'), environment: () => ({}), refreshShellEnvironment: async () => ({}) },
      roles: async () => ({ lead: { model: 'default', effort: '', context: 150_000 }, ui: { model: 'default', effort: '' } }),
      configurable: async () => true,
      notify: () => {},
      dispatch,
    })
    try {
      const chat = (await groups.chat('dir:/work/demo-app'))!
      expect(chat.messages.find(m => m.run === agyGeminiId)).toMatchObject({ from: 'antigravity', kind: 'report' })
      expect(chat.outside.find(r => r.id === agyClaudeId)).toMatchObject({ agent: 'antigravity', role: 'review' })
      const board = (await groups.board())!
      expect(board.items.find(item => item.source.type === 'run' && item.source.id === agyClaudeId)).toMatchObject({
        from: 'antigravity', kind: 'blocked', outside: true,
      })
      const recap = (await groups.recap('2026-05-15'))!
      expect(recap.todo.find(item => item.source.type === 'run' && item.source.id === agyClaudeId)).toMatchObject({
        from: 'antigravity', kind: 'blocked', outside: true,
      })
    } finally {
      await groups.shutdown()
    }
  })
})
