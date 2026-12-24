import { expect, it } from 'vitest'
import { handsOn } from '../../src/main/hands-on.ts'

const at = { dir: '/项目', home: '/家' }

it.each(['Read', 'Grep', 'Glob', 'TodoWrite', 'WebSearch', 'Skill'])('只看的工具 %s 不算动过手', tool => expect(handsOn(tool, {}, at)).toBe(false))
it.each(['Edit', 'Write', 'NotebookEdit', 'Agent', 'mcp__docs__update'])('改东西、派活的工具 %s 算动过手', tool => expect(handsOn(tool, {}, at)).toBe(true))

it.each(['git status --short && git diff | head -50', 'cat a.ts; ls -la', 'rg 首页 src | sort | uniq -c', 'cd src && sed -n 1,20p a.ts', 'git log --oneline -5 2>/dev/null'])('只看的命令「%s」不算', command => expect(handsOn('Bash', { command }, at)).toBe(false))
it.each(['sed -i "" s/a/b/ a.ts', 'echo 1 > a.txt', 'git commit -am 改完', 'cd /项目 && git -C /项目 push', 'npm run build', 'pnpm test', 'agy-ask --read /项目 "查"', 'codex-worker /项目 "改"'])('改东西、跑起来、派活的命令「%s」算', command => expect(handsOn('Bash', { command }, at)).toBe(true))

it('Monitor 跑的命令和 Bash 一样算', () => {
  for (const [command, hands] of [['tail -f 日志', false], ['pnpm test', true], ['echo 1 > a.txt', true], ['codex-worker /项目 "改"', true]] as const) for (const tool of ['Bash', 'Monitor']) expect(handsOn(tool, { command }, at), tool + command).toBe(hands)
})

it('只看不改时改不了东西，只有派出去的只读活算', () => {
  const look = (tool: string, input: Record<string, unknown>) => handsOn(tool, input, { ...at, look: true })
  expect([look('Edit', {}), look('Bash', { command: 'npm run build' }), look('Bash', { command: 'codex-worker /项目 "改"' })]).toEqual([false, false, false])
  expect([look('Bash', { command: 'agy-ask --read /repo "查"' }), look('Agent', {})]).toEqual([true, true])
})
