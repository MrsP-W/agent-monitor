import { execFile } from 'node:child_process'
import { readdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { writeFileAtomic } from '../shared/atomic-write/index.ts'

const run = promisify(execFile)
/** 问系统有哪些程序最多等多久。平常几十毫秒；几家助手一起跑满时会超过一两秒，等不到就会把做完的上线记成不清楚。 */
export const psWait = 10_000
export async function leaderStamp(pid: number) {
  const { stdout } = await run('/bin/ps', ['-p', String(pid), '-o', 'pgid=,lstart='], { env: { LC_ALL: 'C' }, timeout: psWait })
  const row = /^(\d+)\s+(.+)$/u.exec(stdout.trim())
  return row && Number(row[1]) === pid ? row[2] : undefined
}

export async function stopGroup(pid: number) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return
  try { process.kill(-pid, 'SIGTERM') } catch { return }
  for (let i = 0; i < 40; i++) {
    await delay(50)
    try { process.kill(-pid, 0) } catch { return }
  }
  try { process.kill(-pid, 'SIGKILL') } catch { /* 已退出。 */ }
}

export function sameLeader(record: unknown, pid: number, stamp: string | undefined) {
  return pid > 1 && Number.isSafeInteger(pid) && !!stamp && !!record && typeof record === 'object' &&
    'pid' in record && record.pid === pid && 'stamp' in record && record.stamp === stamp
}

export async function rememberGroup(store: string, pid: number) {
  const stamp = await leaderStamp(pid)
  if (!stamp) throw new Error('无法核对预览进程组')
  const file = join(store, pid + '.json')
  await writeFileAtomic(file, JSON.stringify({ pid, stamp }), { mode: 0o600, dirMode: 0o700 })
  return file
}

export async function reapPreviews(store: string) {
  const files = await readdir(store).catch(() => [])
  await Promise.all(files.map(async name => {
    if (!/^[1-9]\d{0,8}\.json$/u.test(name)) return
    const file = join(store, name), pid = parseInt(name, 10)
    try {
      const record: unknown = JSON.parse(await readFile(file, 'utf8'))
      const stamp = await leaderStamp(pid).catch(error => {
        // 没有这个进程时清理旧记录，系统查询暂时不可用时留到下次核对。
        if (error.code !== 1) throw error
        return undefined
      })
      if (sameLeader(record, pid, stamp)) await stopGroup(pid)
      await rm(file, { force: true })
    } catch { /* 无法核实身份时不发信号。 */ }
  }))
}
