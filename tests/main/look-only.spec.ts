import { execFile } from 'node:child_process'
import { chmod, mkdir, readFile, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { lookAnswer, lookProfile, lookShell } from '../../src/main/look-only.ts'

const home = '/Users/me'
const bash = (command: string) => { const answer = lookAnswer('Bash', { command }, home); return !answer || 'deny' in answer ? '拦下' : String(answer.input.command).endsWith('# agent-monitor-look') ? '沙箱' : '放行' }

it('只放行会读会说的工具，改文件、连接器、另开工作树的都拦', () => {
  for (const tool of ['Read', 'Grep', 'WebFetch', 'Agent', 'TodoWrite', 'TaskOutput']) expect(lookAnswer(tool, {}, home), tool).toBeUndefined()
  for (const tool of ['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Monitor', 'CronCreate', 'mcp__gmail__send', '以后新加的工具']) expect(lookAnswer(tool, {}, home), tool).toHaveProperty('deny')
  expect(lookAnswer('Agent', { isolation: 'worktree' }, home)).toHaveProperty('deny')
  expect(lookAnswer('Bash', {}, home)).toHaveProperty('deny')
})

it.each([
  `codex-worker --read /Users/me/shop "查慢在哪"`, `cd '/Users/me/shop' && agy-ask --read . '查 "慢" 在哪' 2>&1`, `~/bin/codex-worker --read --resume a-1 . "接着查"`,
  `/Users/me/bin/agy-ask --read . "查文档"`, `codex-worker --read . "$(cat <<'EOF'\n查 \`a\` 和 $(b) ; rm -rf "x"\nEOF\n)"`, `agy-ask --read . "$(cat /tmp/任务.md)"`.replace('任务', 'task'),
])('只读派活原样放行：%s', command => expect(bash(command)).toBe('放行'))

it.each([
  `codex-worker /Users/me/shop "改"`, `agy-worker . "改"`, `agy-ask --research . "查资料"`, `codex-review . main`, `codex-worker --resume a --read . "改"`, `codex-worker --read . "查"; rm a`, `codex-worker --read . "查" && rm a`,
  `codex-worker --read . "查" > a`, `codex-worker --read . "$(rm a)"`, 'codex-worker --read . "`rm a`"', `codex-worker --read . "查"\nrm a`, `X=1 codex-worker --read . "查"`, `cd a && agy-worker . "改"`,
  `/tmp/codex-worker --read . "查"`, `codex-worker --read . "$(cat <<'EOF'\n查\nEOF\nrm a)"`, `cd a; codex-worker . "改"`, `cd $(rm a) && agy-ask --read . "查"`,
])('写代码的派活和夹带别的命令的都拦下：%s', command => expect(bash(command)).toBe('拦下'))

it('只读派活换成 ~/bin 的完整路径，别处同名的脚本顶替不了', () => {
  expect(lookAnswer('Bash', { command: `cd /a && codex-worker --read . "查  慢" 2>&1`, run_in_background: true }, "/home/o'a")).toEqual({ input: { command: `cd /a && '/home/o'"'"'a/bin/codex-worker' --read . "查  慢" 2>&1`, run_in_background: true } })
})

it('别的命令不猜，原文不动、末尾加记号进沙箱', () => {
  expect(lookAnswer('Bash', { command: 'git log | head', timeout: 5 }, home)).toEqual({ input: { command: 'git log | head\n# agent-monitor-look', timeout: 5 } })
  for (const command of ['grep -rn codex-worker src', 'rm -rf a', 'bash -c "codex-worker . 改"']) expect(bash(command)).toBe('沙箱')
})

it.runIf(process.platform === 'darwin')('真的沙箱：读得到，项目、家里和别人的临时文件都写不进，自己的临时目录能写，连不上网；没记号的照常', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'look-'))), dir = join(root, '项目 "a"'), gate = join(root, 'zsh'), temp = join(root, 'temp')
  try {
    await mkdir(dir)
    await mkdir(temp)
    await writeFile(join(dir, 'a.txt'), '原样')
    await writeFile(gate, lookShell)
    await chmod(gate, 0o700)
    const run = (command: string) => new Promise<{ code: number; out: string }>(resolve => execFile(gate, ['-c', command],
      { cwd: dir, env: { ...process.env, AGENT_MONITOR_SHELL: '/bin/zsh', AGENT_MONITOR_LOOK_TMP: temp, AGENT_MONITOR_LOOK_PROFILE: lookProfile(temp) } }, (error, out) => resolve({ code: error ? Number(error.code) : 0, out })))
    const look = (command: string) => run((lookAnswer('Bash', { command }, home) as { input: { command: string } }).input.command)
    expect(await look('cat a.txt')).toEqual({ code: 0, out: '原样' })
    for (const command of ['echo x > a.txt', 'touch b', 'rm a.txt', 'git init', `touch ~/agent-monitor-look-test`, `touch '${root}/别人的'`, 'python3 -c "open(\'b\',\'w\')"', 'launchctl list', 'nc -z 127.0.0.1 1 || nc -zU /var/run/mDNSResponder']) expect((await look(command)).code, command).not.toBe(0)
    expect(await look('cat <<A > $TMPDIR/a && cat $TMPDIR/a\nok\nA')).toEqual({ code: 0, out: 'ok\n' })
    expect(await readdir(dir)).toEqual(['a.txt'])
    // Claude 给每条命令记当前文件夹的小文件：自己的能写，别的会话的不行。
    const mine = `/tmp/claude-${process.pid}a-cwd`, other = `/tmp/claude-${process.pid}b-cwd`
    try {
      const { command } = (lookAnswer('Bash', { command: 'true' }, home) as { input: { command: string } }).input
      expect(await run(`${command}\npwd -P >| ${mine}`)).toEqual({ code: 0, out: '' })
      expect(await readFile(mine, 'utf8')).toBe(dir + '\n')
      expect((await run(`${command}\necho x > ${other}; pwd -P >| ${mine}`)).code).toBe(0)
      await expect(readFile(other)).rejects.toThrow()
    } finally { await rm(mine, { force: true }); await rm(other, { force: true }) }
    expect((await run('touch b')).code).toBe(0)
  } finally { await rm(root, { recursive: true, force: true }) }
})
