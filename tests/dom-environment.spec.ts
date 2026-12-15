// @vitest-environment jsdom
/// <reference types="vitest/jsdom" />
import { expect, it } from 'vitest'

it.each(['localStorage', 'sessionStorage'] as const)('uses jsdom’s %s in renderer tests', key => {
  expect(globalThis[key], '请检查 vitest.config.mts 的 execArgv 是否在支持 Web Storage 的 Node 上传入 --no-webstorage')
    .toBe(jsdom.window[key])
})
