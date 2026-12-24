import { appendFile, chmod, lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ChatOutput, classify } from '../../src/main/chat-output.ts'
import { classifyCommand, classifyDispatchReason, Dispatch, isTempDir, type DispatchProcessInfo } from '../../src/main/dispatch.ts'
import { failure, GroupQuota } from '../../src/main/group-quota.ts'
import { Groups } from '../../src/main/groups.ts'
import { GroupLogUsage } from '../../src/main/log-usage.ts'
import { describeFailure } from '../../src/renderer/workbench/monitor/failure.ts'
import { runNow, stalledMinutes, type DispatchText } from '../../src/renderer/workbench/monitor/dispatch-view.ts'
import { zh } from '../../src/renderer/workbench/locales/workbench.ts'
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
    await rm(tempRoots.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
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

  it('只读的活照自己的对话记录算用量，算给派它的那件事；干完还对不上的不再反复找；没派过是没有，读不开要报错', async () => {
    const home = await makeTempHome(), ids = [521, 522].map(pid => `agy-ask-read/20251009-110000-${pid}`)
    for (const [i, prompt] of ['查一下耗时', '没留下记录的'].entries()) await createRun(home, 'agy-ask-read', ids[i]!.split('/')[1]!, { pid: 521 + i }, { 'prompt.md': prompt, exit: `0 ${BASE_SEC + 20}` })
    const row = (step_index: number, more: object) => JSON.stringify({ step_index, created_at: iso(BASE_MS + step_index * 1000), ...more })
    await writeTranscript(home, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', [row(0, { type: 'USER_INPUT', content: '查一下耗时' }),
      row(1, { type: 'PLANNER_RESPONSE', content: '写着 "usage"', input_tokens: 100, cache_read_tokens: 20, output_tokens: 3 }), row(4, { type: 'PLANNER_RESPONSE', input_tokens: 50, cache_read_tokens: 100, output_tokens: 7 })])
    const other = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    await writeTranscript(home, other, [row(0, { type: 'USER_INPUT', content: '别的事' })])
    const dispatch = new Dispatch({ home, now: () => BASE_MS + 30_000 }), logs = await dispatch.usageLogs(ids)
    expect(logs.map(log => log.agent)).toEqual(['antigravity'])
    const used = new GroupLogUsage().read({ key: 'g', now: BASE_MS + 30_000, sessions: ['sess-a'], logs, parts: [{ id: '事', startedAt: BASE_MS }] })
    expect([used.today, used.tasks.get('事'), used.lastAt]).toEqual([{ antigravity: 280 }, { antigravity: 280 }, BASE_MS + 4000])
    vi.mocked(lstat).mockClear()
    expect(await dispatch.usageLogs(ids)).toEqual(logs)
    expect(vi.mocked(lstat).mock.calls.some(([file]) => String(file).includes(other))).toBe(false)

    const tools = join(home, 'agent-tools')
    await chmod(tools, 0)
    try { await expect(dispatch.usageLogs(ids)).rejects.toMatchObject({ code: 'EACCES' }) } finally { await chmod(tools, 0o755) }
    expect(await new Dispatch({ home: await makeTempHome() }).usageLogs(ids)).toEqual([])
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

  it('总指挥点停的记一笔，换个后台重开仍认得；别处结束的、超时和额度用完的不算', async () => {
    const home = await makeTempHome(), stopsFile = join(home, 'app', 'stopped-runs')
    const names = [901, 902, 903, 904, 905].map(pid => `20251009-15000${pid - 901}-${pid}`), id = (pid: number) => 'codex-worker/' + names[pid - 901]!
    for (const pid of [901, 902, 903, 904, 905]) await createRun(home, 'codex-worker', names[pid - 901]!, { pid }, { 'task.md': '活' + pid })
    const alive = new Set([901, 902, 903, 904, 905]), exits: Record<number, string | undefined> = { 901: '143', 902: '1', 904: '124', 905: '143' }
    const end = async (pid: number) => { alive.delete(pid); if (exits[pid]) await writeFile(join(home, 'agent-tools/runs', id(pid), 'exit'), `${exits[pid]} ${BASE_SEC + 5}`) }
    const pending: Promise<void>[] = []
    const make = () => new Dispatch({ home, stopsFile, now: () => BASE_MS + 10_000, stopPollMs: 1, sleep: async () => { await Promise.all(pending) },
      inspectProcesses: async pids => new Map(pids.filter(pid => alive.has(pid)).map(pid => [pid, { startedAt: BASE_MS, command: `/bin/bash ${home}/bin/codex-worker /w t` }])),
      kill: pid => { pending.push(end(pid)) } })
    const dispatch = make()
    // 901 正常停；902 收尾时按出错退出；903 没来得及写结束记录；904 自动停下抢在前面；905 在别处被结束。
    for (const pid of [901, 902, 903, 904]) await dispatch.stop(id(pid))
    await end(905)
    const seen = async (from: Dispatch) => Object.fromEntries((await from.state())!.runs.map(run => [run.title, [run.state, run.reason, run.byMe]]))
    const expected = { 活901: ['stopped', 'stopped', true], 活902: ['stopped', 'stopped', true], 活903: ['stopped', 'stopped', true], 活904: ['failed', 'stalled', undefined], 活905: ['stopped', 'stopped', undefined] }
    expect(await seen(dispatch)).toEqual(expected)
    expect(await seen(make())).toEqual(expected)
    expect((await readFile(stopsFile, 'utf8')).trim().split('\n').sort()).toEqual([901, 902, 903, 904].map(id).sort())
    // 没有这一笔的旧记录，照现在的样子。
    expect((await seen(new Dispatch({ home, now: () => BASE_MS + 10_000, inspectProcesses: async () => new Map() })))['活901']).toEqual(['stopped', 'stopped', undefined])
  })

  it('「都停下」时跟着一起结束的活也算他停的，别的对话和点之前就停了的不算', async () => {
    const home = await makeTempHome(), stopsFile = join(home, 'stopped-runs')
    await createRun(home, 'codex-worker', '20251009-160000-911', { session: '这段' }, { 'task.md': '跟着停', exit: `143 ${BASE_SEC + 10}` })
    await createRun(home, 'codex-worker', '20251009-160001-912', { session: '别的' }, { 'task.md': '别的对话', exit: `143 ${BASE_SEC + 10}` })
    await createRun(home, 'codex-worker', '20251009-160002-913', { session: '这段' }, { 'task.md': '早停了', exit: `143 ${BASE_SEC + 1}` })
    await createRun(home, 'codex-worker', '20251009-160003-914', { session: '这段' }, { 'task.md': '真出错', exit: `1 ${BASE_SEC + 10}` })
    const make = () => new Dispatch({ home, stopsFile, now: () => BASE_MS + 10_500, inspectProcesses: async () => new Map() })
    const mine = async (from: Dispatch) => (await from.state())!.runs.filter(run => run.byMe).map(run => run.title)
    const dispatch = make(), release = dispatch.halting(['这段'])
    expect(await mine(dispatch)).toEqual(['跟着停'])
    release()
    expect(await mine(make())).toEqual(['跟着停'])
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

  const usedUp = ["You've reached your usage limit", 'You have reached your specified API usage limits. You will regain access on 2026-12-24', "You've reached your weekly limit", "You've hit your Opus limit", "You're out of extra usage · resets 3pm", 'Claude usage limit reached. Your limit will reset at 3pm', '5-hour limit reached ∙ resets 3pm',
    'You have reached the rate limit', 'The usage limit has been reached', 'Your account exceeded its usage limits', "This request would exceed your organization's rate limit", 'insufficient_quota',
    'Request failed with status code 429', '{"status":429}', 'error 429', 'server returned 429', '额度已经用尽', '本周额度都用完了', '额度不足，请稍后再试',
    'API Error: Request rejected (429) · slow down', 'Request failed (429)', 'got 429 from server', 'failed with 429', 'response status is 429', '状态码 429', '服务器返回 429', '错误码：429', '429 error', 'Retrying after 429',
    '系统将停止运行：额度已用完', '系统即将停止运行：额度用完', '任务将转给别家 额度已用完', '预计 3 小时后恢复 额度已用完',
    'You exceeded your current quota, please check your plan and billing details', 'You have exhausted your capacity on this model. Your quota will reset after 3h2m', 'Your quota has been exhausted', 'You have reached your quota',
    'Credit balance is too low', "You've used up your usage limit", "You've used all of your weekly limit", '已达到使用上限', '已达到额度上限', '额度已达上限', '已用完本周额度', "You've used 100% of your weekly limit", 'usage limit reached 100%', '100% of your weekly limit reached']
  const notUsedUp = ["You've used 90% of your weekly limit", "You've almost reached your usage limit", "You have nearly hit your weekly limit", "You're about to hit your limit", "You haven't reached your usage limit",
    'Approaching your 5-hour limit', 'Approaching usage limit · resets at 3pm', '90% of usage limit reached', '90% of your weekly limit reached', 'usage limit reached 80%', 'usage limit almost reached', 'quota reached 85%',
    'Usage remaining: 10%', 'Your 5-hour limit is 95% used', 'You are running out of credits', 'if you hit your limit, wait for the reset', 'You will exceed your weekly usage limits soon', 'usage limit warning', 'rate_limit_warning',
    '额度快用完了', '额度即将用完', '预计 15:00 额度用完', '额度不足 10%', '额度不足20%', '剩余额度 10%', '额度还剩 5%', '额度用完前会提醒', '快到额度上限',
    "You've used 99% of your weekly limit", 'usage limit reached 99.5%', 'if your quota is exhausted, wait', "You haven't used up your quota", '即将把本周额度用完', '预计今晚额度用完', '如果额度已用完就换人', '如果已达到使用上限', '达到额度上限后会暂停', '未达到使用上限',
    '已达到上下文上限', 'You have used up your context limit', 'You have reached your storage quota', 'Disk quota exceeded', '第 429 行有错', '共 429 个文件', '429 tests passed', 'src/a.ts:429:12 error', 'a.ts(429,12): error TS1005', 'took 429 ms', 'issue #429']
  it.each(usedUp)('额度用完的说法，派活、快捷回复和群聊都认得：%s', async text => {
    expect(classify(text)).toBe('quota')
    expect(classifyDispatchReason({ state: 'failed', exitCode: 1, stderr: text })).toBe('quota')
    expect(failure('error_during_execution\n' + text)).toContain('Claude Code 的额度用完了')
    const quota = new GroupQuota(undefined, () => Date.now())
    quota.result('success\n' + text)
    expect(quota.out).toBe(true)
  })
  it.each(notUsedUp)('只是快到上限或写着剩多少，不当成用完：%s', text => {
    expect(classify(text)).toBeUndefined()
    expect(classifyDispatchReason({ state: 'failed', exitCode: 1, stderr: text })).toBeUndefined()
    expect(describeFailure({ errors: [text] }).label).toBe('会话错误')
    expect(describeFailure({ reply: text }).label).toBe('会话错误')
  })
  it('十万字的长串也很快判断完', () => {
    for (const text of [' ', 'a', '额度', '1 % ', 'code ', 'hit your ', "n't ", '429 ', '超时时间 ', 'error: ', '已用完', '即将', 'a.', 'connection to ', 'used up your ', 'exceeded your ', '100% of ', 'line 429 ', '401', '如果额度'].map(part => part.repeat(Math.ceil(100_000 / part.length)))) {
      const start = performance.now()
      classify(text)
      classifyDispatchReason({ state: 'failed', exitCode: 1, stderr: text })
      expect.soft(performance.now() - start, text.slice(0, 10)).toBeLessThan(1000)
    }
  })
  it('没登录和断网的几种说法，派活和快捷回复一样认得', () => {
    for (const text of ['You are not logged into Antigravity.', 'You are signed out', 'Please run `codex login`', 'OAuth token has expired', 'invalid x-api-key', '没有登录', 'API Error: 401 {"type":"error"}', 'HTTP 401',
      'Request rejected (401)', 'response status is 401', 'request failed: 401', '返回 401', '未登录账号', '账号未登录或已过期', '当前为未登录状态']) {
      expect.soft(classify(text), text).toBe('signed-out')
      expect.soft(classifyDispatchReason({ state: 'failed', exitCode: 1, stderr: text }), text).toBe('signed-out')
    }
    for (const text of ['Please run `docker login` first', '登录页样式编译失败', 'Unexpected token at line 401', 'Syntax error on line 429', '第 401 行有错', 'listening on port 401', '未登录的用户会看到空白页']) expect.soft(classify(text), text).toBeUndefined()
    for (const text of ['connectTimeout: 3000', 'invalid request timeout setting', '共 401 个文件', 'cannot read src/fetch-timeout.ts']) expect.soft(classifyDispatchReason({ state: 'failed', exitCode: 1, stderr: text }), text).toBeUndefined()
    for (const text of ['read tcp 10.0.0.1:443: i/o timeout', 'context deadline exceeded', 'UND_ERR_CONNECT_TIMEOUT', 'DEADLINE_EXCEEDED', 'ESOCKETTIMEDOUT', 'Error: timeout', '网络超时', 'connect ECONNREFUSED 127.0.0.1:443', 'getaddrinfo ENOTFOUND api.example.com',
      'socket hang up', 'Connection closed', '网络错误，请重试', 'TLS handshake timeout',
      'net/http: request canceled (Client.Timeout exceeded while awaiting headers)', 'http: Client.Timeout exceeded while awaiting headers', 'fetch timeout', 'http timeout after 30s', 'rpc timeout', 'grpc timeout', 'websocket timeout', 'ConnectTimeoutError', 'ReadTimeout',
      'httpx.ConnectTimeout', 'http_timeout', 'request timeout 30000ms', 'network timeout at: https://example.com/a', 'connection to server timeout', 'connection to api.example.com:443 timeout', 'request timeout while connecting', 'connection time out']) {
      expect.soft(classifyDispatchReason({ state: 'failed', exitCode: 1, stderr: text }), text).toBe('network')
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

  it('主进程 IPC 接线校验来源窗口和参数，读取已立项的群', async () => {
    const home = await makeTempHome()
    const picked = join(home, 'picked-repo')
    await mkdir(picked)
    const key = 'dir:' + picked
    await mkdir(join(home, 'groups'), { recursive: true })
    await writeFile(join(home, 'groups/groups.json'), JSON.stringify({ [key]: { dir: picked, models: {} } }))
    const host = await standaloneFixture(home)
    try {
      const bridge = host.bridge.dispatch!
      expect((await bridge.groups())!.groups).toEqual([{ key, name: 'picked-repo', dir: picked, waiting: false, busy: false }])
      expect(await bridge.chat(key)).toEqual({ key, messages: [], owners: {}, runs: [], outside: [], tasks: [] })
      expect(await bridge.chat(key, 'msg-1')).toEqual({ key, messages: [], owners: {}, runs: [], outside: [], tasks: [] })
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
        [['chat', key], null], [['chat', key, 'msg-1'], null], [['say', key, '你好'], 'failed'], [['halt', key], false],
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
    const liveDir = await createRun(home, 'codex-worker', '20260201-090600-407', {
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

    // 更早那件还在跑时日期没有定下来，它带着结果做完后要提前。
    await writeFile(join(liveDir, 'exit'), `0 ${sec(2026, 2, 1, 9, 30)}`)
    expect((await dispatch.effectRuns(since7, now))!.outcomeSince).toBe(liveStarted * 1000)

    // 定下来后记住，切换 30 天窗口或再次调用时都不再重复扫描旧目录。
    const liveReal = await realpath(liveDir)
    vi.mocked(lstat).mockClear()
    vi.mocked(open).mockClear()
    const second = (await dispatch.effectRuns(since30, now))!
    expect(second.outcomeSince).toBe(liveStarted * 1000)
    expect(vi.mocked(lstat).mock.calls.some(call => String(call[0]).startsWith(liveReal))).toBe(false)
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
      'dir:/work/demo-app': { models: {}, dir: '/work/demo-app', session: 'sess-group' },
    }))
    const groups = new Groups({
      store: storeDir,
      home,
      now: () => now,
      disabled: () => disabled,
      projects: { read: async () => [{ key: 'dir:/work/demo-app', name: 'demo-app', chats: [{ dir: '/work/demo-app', hidden: false }] }] },
      cli: { discover: async () => undefined, available: async () => ({ state: { agent: 'claude', available: true } }), root: async () => join(home, '.claude'), environment: () => ({}), refreshShellEnvironment: async () => ({}) },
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

it('核对专用的只读记录不列作新派活', async () => {
  const home = await makeTempHome(), id = '20251009-085320-123'
  await createRun(home, 'codex-worker', id, { session: 'acceptance:核对' }, { 'task.md': '【只读任务】核对', exit: '0 ' + BASE_SEC })
  const dispatch = new Dispatch({ home, now: () => BASE_MS })
  expect((await dispatch.state())?.runs).toEqual([])
  expect(await dispatch.detail('codex-worker/' + id)).toBeNull()
})

const alive = (home: string, pid: number, script: string, path = script) =>
  async () => new Map([[pid, { startedAt: BASE_MS, command: `/bin/bash ${home}/bin/${path} /w x` }]])

describe('打回重做', () => {
  /** 与派活脚本一致：前几轮的进度文件归档进 try-N，clock 留在原处接着写。 */
  async function rounds(home: string, pid: number, list: ReturnType<typeof codexEvents>[], files: Record<string, string> = {}) {
    const dir = await createRun(home, 'codex-worker', `20251009-120000-${pid}`, {}, { 'task.md': '写代码', ...files })
    for (const [i, item] of list.entries()) {
      const target = i === list.length - 1 ? dir : join(dir, `try-${i + 1}`)
      await mkdir(target, { recursive: true })
      await writeFile(join(target, 'events.jsonl'), item['events.jsonl']!)
      await appendFile(join(dir, 'clock'), item.clock!)
    }
    return dir
  }
  const round = (seconds: number, text: string, files: string[] = []) => codexEvents([
    [BASE_MS + seconds * 1000, say(text)], ...files.map((path, i) => [BASE_MS + (seconds + i + 1) * 1000, edited([path])] as const),
  ])

  it.each([1, 2])('打回 %s 次后每一轮的步骤各按自己的时间算，正在做的不误报没动静', async times => {
    const home = await makeTempHome()
    await rounds(home, 701, [round(60, '第一轮' + '长'.repeat(500)), ...times === 2 ? [round(900, '第二轮' + '长'.repeat(80))] : [], round(1800, '刚做的')])
    const now = BASE_MS + 1_805_000
    const dispatch = new Dispatch({ home, now: () => now, inspectProcesses: alive(home, 701, 'codex-worker') })
    const run = (await dispatch.state())!.runs[0]!
    expect(run.steps.map(step => (step.at - BASE_MS) / 1000)).toEqual([60, ...times === 2 ? [900] : [], 1800])
    expect(stalledMinutes(run, now)).toBeUndefined()
    expect((await dispatch.detail(run.id))!.run.steps).toEqual(run.steps)
  })

  it('新一轮刚开工还没有步骤时，动静从重新开工算起；连时间都还没记时也不套用上一轮的', async () => {
    const home = await makeTempHome(), now = BASE_MS + 1_805_000
    const dir = await rounds(home, 702, [round(60, '第一轮' + '长'.repeat(500)), { 'events.jsonl': '{"type":"turn.started"}\n', clock: `${BASE_SEC + 1800} 24\n` }])
    const read = async () => (await new Dispatch({ home, now: () => now, inspectProcesses: alive(home, 702, 'codex-worker') }).state())!.runs[0]!
    expect((await read()).lastAt).toBe(BASE_MS + 1_800_000)
    await writeFile(join(dir, 'events.jsonl'), JSON.stringify({ type: 'item.completed', item: say('刚说的') }) + '\n')
    await utimes(join(dir, 'events.jsonl'), BASE_SEC + 1803, BASE_SEC + 1803)
    await writeFile(join(dir, 'clock'), round(60, '第一轮' + '长'.repeat(500)).clock!)
    expect((await read()).steps.at(-1)).toMatchObject({ text: '刚说的', at: BASE_MS + 1_803_000 })
  })

  it('改过的文件和步骤把每一轮都算上，同一个文件只算一次', async () => {
    const home = await makeTempHome()
    await rounds(home, 703, [round(60, '第一轮', ['/w/a', '/w/b', '/w/c']), round(600, '第二轮', ['/w/a'])], { exit: `0 ${BASE_SEC + 700}\n` })
    const { run } = (await new Dispatch({ home, now: () => BASE_MS + 800_000 }).detail('codex-worker/20251009-120000-703'))!
    expect(run.files).toBe(3)
    expect(run.steps.map(step => step.text)).toEqual(['第一轮', 'a', 'b', 'c', '第二轮', 'a'].map(name => expect.stringContaining(name)))
  })

  it('Antigravity 的用量只增不减，先前存过旧数、上一轮刚移走、交界步骤两份日志都有时也不重复', async () => {
    const home = await makeTempHome(), id = 'agy-worker/20251009-120000-704'
    const dir = await createRun(home, 'agy-worker', '20251009-120000-704', {}, { 'task.md': '写代码' })
    const path = join(dir, 'events.jsonl')
    const step = (step_id: number, input_tokens: number) => JSON.stringify({ type: 'step_update', conversation_id: '33333333-3333-4333-8333-333333333333', step_id, usage: { input_tokens, output_tokens: 0 } }) + '\n'
    const dispatch = new Dispatch({ home, now: () => BASE_MS + 60_000, inspectProcesses: async () => new Map() })
    const usage = new GroupLogUsage()
    const read = async () => usage.read({ key: 'g', now: BASE_MS + 60_000, sessions: ['sess-a'], logs: await dispatch.usageLogs([id]), parts: [{ id: '事', startedAt: BASE_MS }] })
    await writeFile(path, step(1, 900_000) + step(2, 5000))
    const before = await read()
    expect(before.tasks.get('事')).toEqual({ antigravity: 905_000 })
    await mkdir(join(dir, 'try-1'))
    await rename(path, join(dir, 'try-1/events.jsonl'))
    const moved = await read()
    expect(moved.tasks.get('事')).toEqual({ antigravity: 905_000 })
    // 存下的数按来源编号覆盖：移走前后是同一个编号，不会两份相加。
    expect([...moved.sources.keys()]).toEqual([...before.sources.keys()])
    await writeFile(path, step(2, 7000) + step(3, 10_000))
    const after = await read()
    expect(after.tasks.get('事')).toEqual({ antigravity: 917_000 })
    expect([...after.sources.keys()]).toEqual([...before.sources.keys()])
  })

  it('Antigravity 因额度用完换模型重派，换之前那次的用量也算上，编号不变；动静和步骤的时间不受影响', async () => {
    const home = await makeTempHome(), id = 'agy-worker/20251009-120000-706', now = BASE_MS + 60_000
    const dir = await createRun(home, 'agy-worker', '20251009-120000-706', {}, { 'task.md': '写代码', clock: `${BASE_SEC + 10} 400\n${BASE_SEC + 50} 90\n` })
    const path = join(dir, 'events.jsonl')
    const step = (conversation_id: string, input_tokens: number) => JSON.stringify({ type: 'step_update', conversation_id, step_id: 1, usage: { input_tokens, output_tokens: 0 } }) + '\n'
    const dispatch = new Dispatch({ home, now: () => now, inspectProcesses: alive(home, 706, 'agy-worker') })
    const usage = new GroupLogUsage()
    const read = async () => usage.read({ key: 'g', now, sessions: ['sess-a'], logs: await dispatch.usageLogs([id]), parts: [{ id: '事', startedAt: BASE_MS }] })
    await writeFile(path, step('33333333-3333-4333-8333-333333333333', 900_000))
    const before = await read()
    for (const [name, conversation, tokens] of [
      ['gemini-4-neon-high-0', '44444444-4444-4444-8444-444444444444', 10_000],
      ['claude-opus-5-5-high-1', '55555555-5555-4555-8555-555555555555', 20_000],
    ] as const) {
      await mkdir(join(dir, name))
      await rename(path, join(dir, name, 'events.jsonl'))
      await writeFile(path, step(conversation, tokens))
    }
    const after = await read()
    expect(after.tasks.get('事')).toEqual({ antigravity: 930_000 })
    expect([...after.sources.keys()]).toEqual([...before.sources.keys()])
    expect((await dispatch.usageLogs([id])).some(log => 'partial' in log)).toBe(false)
    expect((await dispatch.state())!.runs[0]!.lastAt).toBe(BASE_MS)
  })

  it('Antigravity 有一轮的日志不在时，交出来的几份都注明没算全', async () => {
    const home = await makeTempHome(), id = 'agy-worker/20251009-120000-707'
    const dir = await createRun(home, 'agy-worker', '20251009-120000-707', {}, { 'task.md': '写代码', 'events.jsonl': '{}\n' })
    await mkdir(join(dir, 'try-1'))
    const dispatch = new Dispatch({ home, now: () => BASE_MS + 60_000, inspectProcesses: async () => new Map() })
    expect(await dispatch.usageLogs([id])).toMatchObject([{ path: join(await realpath(dir), 'events.jsonl'), partial: true }])
  })

  it.each(['codex-worker', 'agy-worker'])('%s 刚打回、新一轮还没输出时不误报没动静：进度文件是空的，或还没建', async script => {
    const home = await makeTempHome(), now = BASE_MS + 1_805_000
    const dir = await createRun(home, script, '20251009-120000-708', {}, { 'task.md': '写代码', 'events.jsonl': '', clock: round(60, '第一轮').clock! })
    await mkdir(join(dir, 'try-1'))
    await writeFile(join(dir, 'try-1/events.jsonl'), round(60, '第一轮')['events.jsonl']!)
    const read = async () => (await new Dispatch({ home, now: () => now, inspectProcesses: alive(home, 708, script) }).state())!.runs[0]!
    await utimes(join(dir, 'try-1'), BASE_SEC + 1790, BASE_SEC + 1790)
    await utimes(join(dir, 'events.jsonl'), BASE_SEC + 1795, BASE_SEC + 1795)
    let run = await read()
    expect(run.lastAt).toBe(BASE_MS + 1_795_000)
    expect(stalledMinutes(run, now)).toBeUndefined()
    await rm(join(dir, 'events.jsonl'))
    run = await read()
    expect(run.lastAt).toBe(BASE_MS + 1_790_000)
    expect(stalledMinutes(run, now)).toBeUndefined()
  })

  it('Codex 打回后换了会话，两段会话的用量都算', async () => {
    const home = await makeTempHome()
    const threads = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222']
    const dir = await rounds(home, 705, threads.map(thread_id => ({ 'events.jsonl': JSON.stringify({ type: 'thread.started', thread_id }) + '\n', clock: '' })))
    const day = join(await realpath(home), 'agent-tools/codex-home/sessions/2025/10/09')
    await mkdir(day, { recursive: true })
    for (const thread of threads) await writeFile(join(day, `rollout-x-${thread}.jsonl`), '{}\n')
    const logs = await new Dispatch({ home, now: () => BASE_MS + 60_000 }).usageLogs(['codex-worker/' + dir.split('/').at(-1)])
    expect(logs.map(log => log.path)).toEqual(threads.map(thread => join(day, `rollout-x-${thread}.jsonl`)))
  })
})

const t: DispatchText = (key, params) => zh[key].replace(/\{(\w+)\}/gu, (_, name) => String(params?.[name]))
it.each(['codex-worker', 'agy-worker'])('%s 写完后在验收、审查时直接这么写，不报没动静，打回后回到干活状态', async script => {
  const home = await makeTempHome(), now = BASE_MS + 1_800_000
  const dir = await createRun(home, script, '20251009-120000-710', {}, { 'task.md': '写代码', ...codexEvents([[BASE_MS + 60_000, say('给总指挥：做完了')]]) })
  const touch = async (name: string, seconds: number) => { await appendFile(join(dir, name), ''); await utimes(join(dir, name), BASE_SEC + seconds, BASE_SEC + seconds) }
  const read = async () => {
    const run = (await new Dispatch({ home, now: () => now, inspectProcesses: alive(home, 710, script) }).state())!.runs[0]!
    return { gate: run.gate, now: run.gate && runNow(run, t), stalled: stalledMinutes(run, now) !== undefined }
  }
  await touch('events.jsonl', 60)
  expect(await read()).toEqual({ stalled: true })
  await touch('gate.msg', 61)
  expect(await read()).toEqual({ gate: 'check', now: '写完了，正在验收', stalled: false })
  await touch('review.log', 700)
  expect(await read()).toEqual({ gate: 'review', now: '验收过了，正在审查', stalled: false })
  await rm(join(dir, 'review.log'))
  await touch('events.jsonl', 900)
  expect(await read()).toMatchObject({ gate: undefined })
  await touch('gate.log', 1000)
  await writeFile(join(dir, 'exit'), `0 ${BASE_SEC + 1100}\n`)
  expect(await read()).toEqual({ stalled: false })
})

it.each(['state', 'runsOn', 'detail'] as const)('查进程途中刚好做完的活，%s 当轮就显示做完', async way => {
  const home = await makeTempHome(), id = 'codex-worker/20251009-120000-720'
  const dir = await createRun(home, 'codex-worker', '20251009-120000-720', {}, { 'task.md': '写代码' })
  const dispatch = new Dispatch({ home, now: () => BASE_MS + 60_000, inspectProcesses: async () => {
    await writeFile(join(dir, 'exit'), `0 ${BASE_SEC + 59}\n`)
    return new Map()
  } })
  const day = new Date(BASE_MS)
  const run = way === 'state' ? (await dispatch.state())!.runs[0]!
    : way === 'runsOn' ? (await dispatch.runsOn([day.getFullYear(), day.getMonth() + 1, day.getDate()].map(part => String(part).padStart(2, '0')).join('-')))![0]!
      : (await dispatch.detail(id))!.run
  expect(run).toMatchObject({ id, state: 'done', exitCode: 0 })
})

it('Antigravity 做的审查只列一件，内层提问的步骤算在审查里；找不到那次审查时内层照常列出', async () => {
  const home = await makeTempHome(), day = new Date(BASE_MS)
  const stamp = [day.getFullYear(), day.getMonth() + 1, day.getDate()].map(part => String(part).padStart(2, '0'))
  const model = 'gemini-4-carbon-high', review = `codex-review/${stamp.join('')}-120000-730`
  const outer = await createRun(home, 'codex-review', review.split('/')[1]!, { model }, { 'report.md': '挡上线：0', exit: `0 ${BASE_SEC + 300}\n` })
  const body = '你是代码审查员。\n\n看这次改动有没有做到。'
  await createRun(home, 'agy-ask-read', `${stamp.join('')}-120001-731`, { model, startedAt: BASE_SEC + 1, parent: outer },
    { 'prompt.md': `【只读排查】说明。用中文。\n\n${body}`, exit: `0 ${BASE_SEC + 290}\n` })
  // 别的审查和别处的派活不受影响。
  await createRun(home, 'codex-worker', `${stamp.join('')}-120002-732`, { startedAt: BASE_SEC + 2, parent: outer }, { 'task.md': '写代码', exit: `0 ${BASE_SEC + 100}\n` })
  await writeTranscript(home, '44444444-4444-4444-8444-444444444444', [
    JSON.stringify({ type: 'USER_INPUT', created_at: iso(BASE_MS + 2000), content: body }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', created_at: iso(BASE_MS + 10_000), content: '先看改动' }),
  ])
  const dispatch = new Dispatch({ home, now: () => BASE_MS + 400_000 })
  const steps = [{ at: BASE_MS + 10_000, kind: 'say', text: '先看改动' }]
  const snapshot = (await dispatch.state())!
  expect(snapshot.runs.map(run => run.id.split('/')[0]).sort()).toEqual(['codex-review', 'codex-worker'])
  expect(snapshot.transfers).toBeUndefined()
  expect(snapshot.runs.find(run => run.id === review)).toMatchObject({ agent: 'antigravity', role: 'review', steps })
  const past = (await dispatch.runsOn(stamp.join('-')))!
  expect(past.find(run => run.id === review)).toMatchObject({ steps })
  expect(past).toHaveLength(2)
  // 应用刚打开就点细节，也要自己找到内层。
  expect(await new Dispatch({ home, now: () => BASE_MS + 400_000 }).detail(review)).toMatchObject({ run: { steps }, report: '挡上线：0' })
  await rm(outer, { recursive: true })
  expect((await dispatch.state())!.runs.map(run => run.id.split('/')[0]).sort()).toEqual(['agy-ask-read', 'codex-worker'])
})

it.each([
  ['/tmp', true], ['/tmp/a', true], ['/private/tmp/a', true], ['/var/folders/zz/T/a', true], ['/private/var/folders/zz/T/a', true],
  ['/tmpfile', false], ['/var/folders-old/a', false], ['/Users/me/tmp/a', false], ['/Users/me/var/folders/a', false], ['tmp/a', false], ['', false],
])('成效不算临时目录里的活：%s → %s', (dir, temp) => {
  expect(isTempDir(dir)).toBe(temp)
})

it('窗口前那次派活换过会话又没留下结束记录时，接着用旧会话的只读活照样隔开，近 7 天和近 30 天一样', async () => {
  const home = await makeTempHome(), day = 86_400_000, now = new Date(2026, 4, 28, 18).getTime()
  const old = '55555555-5555-4555-8555-555555555555', kept = '66666666-6666-4666-8666-666666666666'
  const sessions = join(home, 'agent-tools/codex-home/sessions/2026/05/10')
  await mkdir(sessions, { recursive: true })
  for (const thread of [old, kept]) await writeFile(join(sessions, `rollout-x-${thread}.jsonl`), '{}\n')
  const events = (thread_id: string) => JSON.stringify({ type: 'thread.started', thread_id }) + '\n'
  const at = (date: number, hour: number) => Math.floor(new Date(2026, 4, date, hour).getTime() / 1000)
  const first = await createRun(home, 'codex-worker', '20260510-100000-801', { pid: 801, startedAt: at(10, 10), dir: '/work/demo-app' }, { 'task.md': '写代码', 'events.jsonl': events(kept) })
  await mkdir(join(first, 'try-1'))
  await writeFile(join(first, 'try-1/events.jsonl'), events(old))
  // 只读活的记录名排在前面，先被读到。
  await createRun(home, 'codex-worker', '20260511-100000-802', { pid: 802, startedAt: at(11, 10), dir: '/work/demo-app' },
    { 'task.md': '【只读任务】查一下', 'events.jsonl': events(old), exit: `0 ${at(11, 11)}\n` })
  await createRun(home, 'codex-worker', '20260527-100000-803', { pid: 803, startedAt: at(27, 10), dir: '/work/demo-app' },
    { 'task.md': '接着做', 'events.jsonl': events(kept), exit: `0 ${at(27, 11)}\n` })
  const read = async (days: number) => {
    const data = (await new Dispatch({ home, now: () => now, inspectProcesses: async () => new Map() }).effectRuns(now - days * day, now))!
    return { writes: data.writes.map(run => run.id.slice(-3)).sort(), excluded: data.excluded.map(item => [item.thread, item.logs.length]) }
  }
  const expected = { writes: ['801', '803'], excluded: [[old, 1]] }
  expect(await read(30)).toEqual(expected)
  expect(await read(7)).toEqual(expected)
  // 前面的活刚好在窗口前一天时走另一条收集路径，结果也要一样。
  expect(await read(17.25)).toEqual(expected)
  expect(await read(16.5)).toEqual(expected)
})
