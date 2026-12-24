import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir, userInfo } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ChatCli } from '../../src/main/chat-cli.ts'
import * as loginShell from '../../src/main/login-shell-environment.ts'

let home: string
beforeEach(async () => { home = await realpath(await mkdtemp(join(tmpdir(), 'login-shell-'))) })
afterEach(async () => { vi.restoreAllMocks(); await rm(home, { recursive: true, force: true }) })

it.runIf(process.platform === 'darwin')('上线、退回的步骤拿到登录终端里的全部变量，值里有换行也不会串，GIT_ 开头的不带', async () => {
  const lines = ['echo 打开终端时的提示', 'export DEPLOY_TOKEN="两行\nPATH=/假的"', 'export GIT_DIR=/别的仓库 GIT_WORK_TREE=/别处', 'export EMPTY=', 'export PATH=/我的命令:$PATH', 'not_exported=1']
  // 登录名用的是哪种终端都一样。
  for (const name of ['.zshrc', '.bash_profile', '.profile']) await writeFile(join(home, name), lines.join('\n') + '\n')
  const env = await new ChatCli(home, { PATH: '/usr/bin:/bin', SSH_AUTH_SOCK: '/tmp/钥匙', GIT_AUTHOR_NAME: '别人' }).terminalEnvironment() ?? {}
  expect(env).toMatchObject({ HOME: home, DEPLOY_TOKEN: '两行\nPATH=/假的', EMPTY: '', SSH_AUTH_SOCK: '/tmp/钥匙' })
  expect(env.PATH!.split(':')).toEqual(expect.arrayContaining(['/我的命令', '/usr/bin', '/bin']))
  expect(Object.keys(env).filter(key => key.startsWith('GIT_') || /^(?:_|PWD|OLDPWD|SHLVL|not_exported|DISABLE_AUTO_UPDATE|ZSH_TMUX_.*)$/u.test(key))).toEqual([])
}, 30_000)

it('登录终端取不到时返回空，不拿平常那几项凑数', async () => {
  vi.spyOn(loginShell, 'terminalVariables').mockResolvedValue(undefined)
  vi.spyOn(loginShell, 'probeLoginShell').mockResolvedValue({ inspected: true, values: { PATH: '/我的命令' } })
  expect(await new ChatCli(home, { SECRET: '不带' }).terminalEnvironment()).toBeUndefined()
})

it.runIf(process.platform === 'darwin')('登录终端开得太慢：返回空，不换别的终端凑一份缺变量的', async () => {
  for (const name of ['.zshrc', '.bash_profile', '.profile', '.config/fish/config.fish']) {
    await mkdir(dirname(join(home, name)), { recursive: true })
    // 只有他自己用的那种慢，换成别的马上就有回答。
    await writeFile(join(home, name), userInfo().shell!.endsWith(name === '.zshrc' ? 'zsh' : name === '.bash_profile' ? 'bash' : name === '.profile' ? '/sh' : 'fish') ? 'sleep 30\n' : 'export SITE_DIR=/srv\n')
  }
  const source = { PATH: '/usr/bin:/bin', DSH_DESKTOP_LOGIN_SHELL_TIMEOUT_MS: '1500' }
  expect(await loginShell.terminalVariables(home, source)).toBeUndefined()
  expect(await new ChatCli(home, source).terminalEnvironment()).toBeUndefined()
}, 30_000)

it('取全部变量默认最多等 30 秒，平常那几项还是 10 秒', () => {
  expect(loginShell.resolveDesktopLoginShellConfig({}).timeoutMs).toBe(10_000)
  expect(loginShell.resolveDesktopLoginShellConfig({}, 30_000).timeoutMs).toBe(30_000)
})
