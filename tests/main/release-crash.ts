/** release.spec.ts 另起的程序：点头上线，然后等着被强制结束。when 是 gate 时，记好是哪个程序、还没放行就自己强制结束。 */
import { riskKinds } from '../../src/shared/project.ts'
import { ProjectStore } from '../../src/main/project-store.ts'
import { Releases } from '../../src/main/release.ts'
import { commandParts as split } from '../../src/main/observed-command.ts'

const { root, home, dir, online, key, when } = JSON.parse(process.argv[2]!) as Record<'root' | 'home' | 'dir' | 'online' | 'key' | 'when', string>
const store = new ProjectStore(root)
if (when === 'gate') {
  const update = store.update.bind(store)
  store.update = (async (...args: Parameters<typeof update>) => {
    const done = await update(...args)
    if (done.state === 'ok' && 'releases' in done.value && done.value.releases.some(item => item.process)) process.kill(process.pid, 'SIGKILL')
    return done
  }) as typeof store.update
}
const releases = new Releases({
  root, home, store, split, now: () => Date.now(), projects: async () => [key], project: async () => ({ dir, things: [] }), unmet: async () => undefined, changed: () => {},
  environment: async () => ({ PATH: process.env.PATH, HOME: home, ONLINE: online }),
  check: async (_project, sha, run) => ({ id: 'c', tree: sha, commands: run, at: 5, tookMs: 1, state: 'passed', tail: '' }),
  reach: async () => ({ state: 'ok' }), dependencies: async () => {},
})
setInterval(() => {}, 1000)
await releases.plan(key, 'release')
await new Promise(resolve => setTimeout(resolve, 100))
const plan = await releases.plan(key, 'release')
const answer = await releases.run(key, plan!.digest, riskKinds)
if (answer.state !== 'ok') throw new Error(JSON.stringify(answer))
