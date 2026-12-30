import { realpathSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { defineConfig } from 'vite'

const root = resolve(import.meta.dirname, '../..'), build = join(root, 'build')
/** 打包前会清空输出目录，所以只许放在 build/ 里以 motion- 开头的一层；写成别处就停下，不去清源码。 */
export function outputOf(wanted = 'build/motion-probe') {
  const out = resolve(root, wanted)
  if (!/^motion-[\w-]+$/u.test(relative(build, out))) throw new Error(`MOTION_OUT 只能写成 build/motion-某某，现在是「${wanted}」`)
  return out
}

// 只在本机看效果和量帧率，不进成品。依赖目录在工作树里是链接，要按真实位置放行，别的上级目录不放。
export default defineConfig({ root: import.meta.dirname, base: './', server: { port: 5199, strictPort: true, fs: { allow: [root, realpathSync(join(root, 'node_modules'))] } }, build: { outDir: outputOf(process.env.MOTION_OUT), emptyOutDir: true, sourcemap: false } })
