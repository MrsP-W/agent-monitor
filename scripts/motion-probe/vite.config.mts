import { existsSync, realpathSync, rmSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { defineConfig, type Plugin } from 'vite'

const root = resolve(import.meta.dirname, '../..'), build = join(root, 'build')
/** 打包前要清空输出目录，所以只许放在 build/ 里以 motion- 开头的一层，也不许是链接；写成别处就停下，不去清源码。 */
export function outputOf(wanted: string) {
  const out = resolve(root, wanted)
  if (!/^motion-[\w-]+$/u.test(relative(build, out))) throw new Error(`输出目录只能是 build/motion-某某，现在是「${wanted}」`)
  for (const path of [build, out]) if (existsSync(path) && realpathSync(path) !== join(realpathSync(root), relative(root, path))) throw new Error(`输出目录不能是链接：${path}`)
  return out
}
/** 命令行也能改输出目录，所以在全部设置合并完以后再核对，打包开始时只清核对过的那一个。Vite 自带的清空一律不用。 */
const guard: Plugin = {
  name: 'motion-probe-output', apply: 'build',
  configResolved({ root: base, build }) { outputOf(resolve(base, build.outDir)); if (build.emptyOutDir) throw new Error('不用 --emptyOutDir：打包时会自己清') },
  buildStart() { rmSync(outputOf(resolve(this.environment.config.root, this.environment.config.build.outDir)), { recursive: true, force: true }) },
}

// 只在本机看效果和量帧率，不进成品。依赖目录在工作树里是链接，要按真实位置放行，别的上级目录不放。
export default defineConfig({ root: import.meta.dirname, base: './', plugins: [guard], server: { port: 5199, strictPort: true, fs: { allow: [root, realpathSync(join(root, 'node_modules'))] } },
  build: { outDir: resolve(root, process.env.MOTION_OUT ?? 'build/motion-probe'), emptyOutDir: false, sourcemap: false } })
