import { join } from 'node:path'

/** 一段 Claude 会话的子 Agent 日志：直接派的在 subagents 下，工作流派的再深两层（workflows/wf_编号）。总览、项目用量和群用量共用。 */
export async function subagentLogs(session: string, list: (dir: string) => Promise<string[]>): Promise<{ dir: string; name: string }[]> {
  const root = join(session, 'subagents'), workflows = join(root, 'workflows')
  const direct = await list(root)
  const runs = direct.includes('workflows') ? (await list(workflows)).filter(name => name.startsWith('wf_')).map(name => join(workflows, name)) : []
  const logs: { dir: string; name: string }[] = []
  for (const [dir, names] of [[root, direct] as const, ...await Promise.all(runs.map(async run => [run, await list(run)] as const))]) {
    for (const name of names) if (/^agent-[^/\\]+\.jsonl$/iu.test(name)) logs.push({ dir, name })
  }
  return logs
}
