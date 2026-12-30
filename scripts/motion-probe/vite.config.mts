import { defineConfig } from 'vite'

// 只在本机看效果和量帧率，不进成品。
export default defineConfig({ root: import.meta.dirname, base: './', server: { port: 5199, strictPort: true, fs: { allow: ['../..', '../../../..'] } }, build: { outDir: process.env.MOTION_OUT ?? '../../build/motion-probe', emptyOutDir: true, sourcemap: false } })
