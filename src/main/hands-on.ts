import { toolWork } from './acceptance.ts'
import { classifyCommand } from './dispatch.ts'
import { commandOf, lookAnswer } from './look-only.ts'
import { newWork } from './new-work.ts'

/** Claude 这一步是不是真动了手：改了东西、跑了测试或派了活。只读文件、只查看的不算。 */
export function handsOn(tool: string, input: Record<string, unknown>, { dir, home, look }: { dir: string; home: string; look?: boolean }): boolean {
  const command = commandOf(input)
  const answer = lookAnswer(tool, input, home), denied = answer !== undefined && 'deny' in answer, sent = newWork(tool, input) !== undefined
  // 只看的时候会改东西的都被拦下，没真的做。
  if (look) return sent && !denied
  if (sent || tool !== 'Bash' && command === undefined) return sent || denied
  // toolWork 只记谁改了代码，提交和推送不在里面。
  return toolWork(tool, input, dir).agents.length > 0 || command !== undefined &&
    (classifyCommand(command) === 'test' || /\bgit\s+(?:-[Cc]\s+\S+\s+)*(?:add|commit|push)\b/u.test(command))
}
