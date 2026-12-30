import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi, onTestFinished } from 'vitest'
import { DailyPlans, parseDailyPlan } from '../../src/main/daily-plan.ts'
import type { DailyPlan } from '../../src/shared/daily-plan.ts'

const dirs: string[] = []
afterEach(async () => {
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true })
})

const samplePlan = (): DailyPlan => ({
  version: 1,
  at: 1798510521,
  id: '53d9',
  agreed: false,
  end: 1798592400,
  agents: {
    claude: { left: 66, reset: 1798704000, short: { left: 89, reset: 1798522800 }, hit: false, plan: { start: 67, line: 38, advice: 38, renewed: false, keep: 50 } },
    codex: { left: 98, reset: 1799108848, short: null, hit: false, plan: { start: 100, line: 86, advice: 86, renewed: false } },
    gemini: { left: 97, reset: 1798520532, short: { left: 87, reset: 1798523590 }, hit: false, plan: { start: 99, line: 10, advice: 10, renewed: false } },
    opus: { left: 100, reset: null, short: { left: 100, reset: null }, hit: false, plan: { start: 100, line: 86, advice: 86, renewed: false } },
  },
  kinds: [
    { kind: '风险', home: 'codex', now: 'codex', after: 'codex' },
    { kind: '常规', home: 'gemini', now: 'gemini', after: 'codex' },
  ],
})

async function makeHome(scriptBody?: string, off = false) {
  const home = await mkdtemp(join(tmpdir(), 'daily-plan-'))
  dirs.push(home)
  if (scriptBody !== undefined) {
    const bin = join(home, 'bin')
    await mkdir(bin, { recursive: true })
    const script = join(bin, 'agent-quota')
    await writeFile(script, `#!/bin/sh\n${scriptBody}\n`, 'utf8')
    await chmod(script, 0o755)
  }
  const cli = {
    home,
    refreshShellEnvironment: async () => {},
    environment: () => ({ ...process.env, HOME: home }),
    discover: async () => ({ path: '/opt/别处/agy' }) as never,
  }
  return { home, plans: new DailyPlans(home, cli, () => off) }
}

it('脚本不存在时全部返回 null', async () => {
  const { plans } = await makeHome()
  expect(await plans.need()).toBeNull()
  expect(await plans.read()).toBeNull()
  expect(await plans.agree('53d9', { codex: 70 })).toBeNull()
})

it('窗口和菜单栏问的是同一次；偶尔没问到用上次的；同意以前问的不作数', async () => {
  const { home, plans } = await makeHome([
    'case "$1" in',
    '  --need) echo 1 >> "$HOME/need.count"; answer="$(cat "$HOME/answer")"; sleep 0.2; printf "%s\\n" "$answer" ;;',
    '  --agree) printf \'{"need":false}\' > "$HOME/answer"; printf \'{"ok":true}\\n\' ;;',
    'esac',
  ].join('\n'))
  await writeFile(join(home, 'answer'), '{"need":true}')
  expect(await Promise.all([plans.need(), plans.need()])).toEqual([true, true])
  expect((await readFile(join(home, 'need.count'), 'utf8')).trim().split('\n')).toHaveLength(1)
  await writeFile(join(home, 'answer'), '坏的')
  expect(await plans.need()).toBe(true)
  await writeFile(join(home, 'answer'), '{"need":true}')
  const early = plans.need()
  await new Promise(done => setTimeout(done, 80))
  expect(await plans.agree('53d9', {})).toEqual({ ok: true })
  expect(await early).toBe(false)
})

it('正常读取 need、合并并发 read，并能正确提交 agree', async () => {
  const plan = samplePlan()
  const { home, plans } = await makeHome([
    'case "$1" in',
    '  --need) printf \'{"need":true}\\n\' ;;',
    '  --view)',
    '    echo 1 >> "$HOME/view.count"',
    '    sleep 0.12',
    `    cat <<'EOF'\n${JSON.stringify(plan)}\nEOF`,
    '    ;;',
    '  --agree)',
    '    printf "%s\\n" "$@" > "$HOME/agree.args"',
    '    printf \'{"ok":true}\\n\'',
    '    ;;',
    'esac',
  ].join('\n'))

  expect(await plans.need()).toBe(true)
  const [first, second, third] = await Promise.all([plans.read(), plans.read(), plans.read()])
  expect(first).toEqual(plan)
  expect(second).toEqual(plan)
  expect(third).toEqual(plan)
  const count = (await readFile(join(home, 'view.count'), 'utf8')).trim().split('\n').length
  expect(count).toBe(1)

  const reply = await plans.agree('53d9', { codex: 70 })
  expect(reply).toEqual({ ok: true })
  expect((await readFile(join(home, 'agree.args'), 'utf8')).trim().split('\n')).toEqual(['--agree', '53d9', 'codex=70'])
})

it('agree 结束后，后续 read 不复用提交前仍在途的 --view', async () => {
  const before = samplePlan()
  const after = { ...samplePlan(), agreed: true }
  const { home, plans } = await makeHome([
    'case "$1" in',
    '  --view)',
    '    echo 1 >> "$HOME/view.count"',
    '    if [ -f "$HOME/agreed" ]; then',
    `      cat <<'EOF'\n${JSON.stringify(after)}\nEOF`,
    '    else',
    '      until [ -f "$HOME/release" ]; do sleep 0.02; done',
    `      cat <<'EOF'\n${JSON.stringify(before)}\nEOF`,
    '    fi',
    '    ;;',
    '  --agree)',
    '    touch "$HOME/agreed"',
    '    printf \'{"ok":true}\\n\'',
    '    ;;',
    'esac',
  ].join('\n'))

  const staleRead = plans.read()
  // 第一次 --view 已经读到同意前的状态、还没返回。
  await vi.waitFor(() => readFile(join(home, 'view.count'), 'utf8'), 5000)
  expect(await plans.agree('53d9', {})).toEqual({ ok: true })
  const freshRead = await plans.read()
  expect(freshRead).toEqual(after)
  await writeFile(join(home, 'release'), '')
  expect(await staleRead).toEqual(before)
  const count = (await readFile(join(home, 'view.count'), 'utf8')).trim().split('\n').length
  expect(count).toBe(2)
})

it('脚本返回坏内容、小数 plan 字段返回 null；line 大于 start 允许通过', async () => {
  const floatPlan = samplePlan()
  floatPlan.agents.codex.plan = { start: 100, line: 86.5, advice: 86, renewed: false }
  const tightenedPlan = samplePlan()
  tightenedPlan.agents.claude.plan = { start: 60, line: 70, advice: 65, renewed: false, keep: 70 }

  const badHome = await makeHome([
    'case "$1" in',
    '  --need) printf \'{"need":"yes"}\\n\' ;;',
    `  --view) printf '%s\\n' '${JSON.stringify(floatPlan)}' ;;`,
    '  --agree) printf \'not-json\\n\' ;;',
    'esac',
  ].join('\n'))
  expect(await badHome.plans.need()).toBeNull()
  expect(await badHome.plans.read()).toBeNull()
  expect(await badHome.plans.agree('53d9', {})).toBeNull()

  const tightHome = await makeHome([
    'case "$1" in',
    `  --view) printf '%s\\n' '${JSON.stringify(tightenedPlan)}' ;;`,
    'esac',
  ].join('\n'))
  expect(await tightHome.plans.read()).toEqual(tightenedPlan)
})

it('非法编号、非普通对象 lines、非法名字或非法数字直接返回 null，不执行脚本', async () => {
  const { home, plans } = await makeHome('echo ran >> "$HOME/ran.log"\nprintf \'{"ok":true}\\n\'')
  class CustomLines { codex = 70 }
  expect(await plans.agree('ZZZZ', {})).toBeNull()
  expect(await plans.agree('53d', {})).toBeNull()
  expect(await plans.agree('53d90a1b2c3d4e5f6', {})).toBeNull()
  expect(await plans.agree('../a', {})).toBeNull()
  expect(await plans.agree('53d9', new Map())).toBeNull()
  expect(await plans.agree('53d9', new Date())).toBeNull()
  expect(await plans.agree('53d9', [])).toBeNull()
  expect(await plans.agree('53d9', new CustomLines())).toBeNull()
  expect(await plans.agree('53d9', { unknown: 50 } as Record<string, number>)).toBeNull()
  expect(await plans.agree('53d9', { codex: 101 })).toBeNull()
  expect(await plans.agree('53d9', { codex: -1 })).toBeNull()
  expect(await plans.agree('53d9', { codex: 12.5 })).toBeNull()
  await expect(readFile(join(home, 'ran.log'), 'utf8')).rejects.toThrow()

  // 原型为 null 的普通对象允许通过。
  const nullProto = Object.assign(Object.create(null) as Record<string, number>, { codex: 80 })
  expect(await plans.agree('53d9', nullProto)).toEqual({ ok: true })
  // 现在的编号是 8 位。
  expect(await plans.agree('53d9a1b2', {})).toEqual({ ok: true })
})

it('用监控台找到的 Antigravity 命令；设置里关掉它时不去查', async () => {
  for (const [off, path] of [[false, '/opt/别处/agy'], [true, '/usr/bin/false']] as const) {
    const { home, plans } = await makeHome('echo "$AGY_BIN" > "$HOME/agy"', off)
    await plans.read()
    expect((await readFile(join(home, 'agy'), 'utf8')).trim()).toBe(path)
  }
})

it('定今天听谁的：只收认得的安排，拼成脚本的写法，之后重新读', async () => {
  const { home, plans } = await makeHome('printf "%s\\n" "$@" > "$HOME/mode.args"\nprintf \'{"ok":true}\\n\'')
  const sent = async () => (await readFile(join(home, 'mode.args'), 'utf8')).trim().split('\n')
  const at = new Date(2027, 0, 6, 18, 5).getTime() / 1000
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 11, 30, 12) })
  onTestFinished(() => { vi.useRealTimers() })
  expect(await plans.arrange('codex', { mode: 'main', until: at, reset: false })).toEqual({ ok: true })
  expect(await sent()).toEqual(['--mode', 'codex=main@2027-01-06T18:05'])
  await plans.arrange('antigravity', { mode: 'off', until: 1799125332.4, reset: true })
  expect(await sent()).toEqual(['--mode', 'antigravity=off@reset:1799125332'])
  await plans.arrange('codex', { mode: 'normal', until: null, reset: false })
  expect(await sent()).toEqual(['--mode', 'codex=normal'])
  for (const [family, choice] of [['claude', { mode: 'off', until: null, reset: false }], ['gemini', { mode: 'main', until: null, reset: false }],
    ['codex', { mode: 'fast', until: null, reset: false }], ['codex', { mode: 'main', until: '明天', reset: false }], ['codex', { mode: 'main', until: null, reset: true }],
    ['codex', { mode: 'main', until: Infinity, reset: false }], ['codex', { mode: 'normal', until: 5, reset: false }], ['codex', null],
    // 过去的和八天以后的都不收，重置时间也一样。
    ['codex', { mode: 'main', until: at - 8 * 86_400, reset: false }], ['codex', { mode: 'main', until: at - 8 * 86_400, reset: true }], ['codex', { mode: 'main', until: at + 3 * 86_400, reset: true }]] as const)
    expect(await plans.arrange(family, choice), `${family} ${JSON.stringify(choice)}`).toBeNull()
})

it('读得出今天听谁的和先等着的活；旧脚本没有这一项也能读，写坏了不收', () => {
  const normal = { mode: 'normal', until: null, reset: false }, modes = { claude: normal, codex: { mode: 'off', until: 1799125332, reset: false }, antigravity: normal }
  const kinds = [{ kind: '审查', home: 'codex', now: 'codex', after: 'codex', wait: true }]
  expect(parseDailyPlan({ ...samplePlan(), modes, kinds })).toMatchObject({ modes, kinds })
  expect(parseDailyPlan(samplePlan())).not.toHaveProperty('modes')
  expect(parseDailyPlan({ ...samplePlan(), modes: { claude: normal } })).toBeNull()
  expect(parseDailyPlan({ ...samplePlan(), modes: { ...modes, codex: { ...normal, mode: '别的' } } })).toBeNull()
})
