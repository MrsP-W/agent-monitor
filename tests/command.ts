import { linkSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'agent-monitor-commands-')), files = new Map<string, string>()
const clean = () => rmSync(dir, { recursive: true, force: true })
process.once('exit', clean)
// vitest 用完会直接发信号结束进程，走不到 exit。
process.once('SIGTERM', () => { clean(); process.kill(process.pid, 'SIGTERM') })

/**
 * 放一个假的命令。macOS 第一次运行新写的可执行文件，要先排队做安全扫描，一次一两秒，几边同时测时能等上好几秒，
 * 用例就会超时。所以同一个测试进程里，内容相同的共用一个文件（硬链接），只扫一次。
 * 共用的文件只读：要换内容就再调一次，要改权限就先删掉、写一份自己的，不能原地改。
 * 被测代码靠文件编号和改动时间认程序的，几个假命令的内容要写得不一样，否则会被当成同一个。
 */
export function command(path: string, text: string) {
  let file = files.get(text)
  if (!file) {
    file = join(dir, String(files.size))
    writeFileSync(file, text, { mode: 0o555 })
    files.set(text, file)
  } else if ((statSync(file).mode & 0o777) !== 0o555) throw new Error('前面有测试改了共用假命令的权限，后面的都会受影响。要改权限，先删掉它，再写一份自己的文件。')
  rmSync(path, { force: true })
  linkSync(file, path)
}
