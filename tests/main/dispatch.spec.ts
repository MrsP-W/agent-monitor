import { describe, expect, it } from 'vitest'
import { classifyCommand } from '../../src/main/dispatch.ts'

describe('classifyCommand', () => {
  it('classifyCommand 准确区分 test、read 与 command', () => {
    expect(classifyCommand('pnpm typecheck')).toBe('test')
    expect(classifyCommand('pnpm run type-check')).toBe('test')
    expect(classifyCommand('npx vue-tsc --noEmit')).toBe('test')
    expect(classifyCommand('pnpm exec vue-tsc --noEmit')).toBe('test')
    expect(classifyCommand('pnpm run type-check | tail -5')).toBe('test')
    expect(classifyCommand('cd /w && npx vue-tsc --noEmit')).toBe('test')
    expect(classifyCommand('npm run build && npm test')).toBe('test')
    expect(classifyCommand('npm test')).toBe('test')
    expect(classifyCommand('pytest -q')).toBe('test')
    expect(classifyCommand('jest src/a.spec.ts')).toBe('test')
    expect(classifyCommand('pnpm lint')).toBe('test')
    expect(classifyCommand('pnpm check')).toBe('test')
    expect(classifyCommand('cat src/main.ts')).toBe('read')
    expect(classifyCommand("sed -n '1,20p' src/main.ts")).toBe('read')
    expect(classifyCommand('rg -n dispatch src/')).toBe('read')
    expect(classifyCommand('git diff main...HEAD')).toBe('read')
    expect(classifyCommand('git status && ls -la')).toBe('read')
    expect(classifyCommand('cat a > b')).toBe('command')
    expect(classifyCommand("sed -i '' 's/a/b/' x")).toBe('command')
    expect(classifyCommand('pnpm build')).toBe('command')
    expect(classifyCommand('npm run build')).toBe('command')
    expect(classifyCommand('npm run build:app')).toBe('command')
    expect(classifyCommand('npm run build | tail -5')).toBe('command')
  })

  it('构建、只是查看的命令不算检查，参数里提到检查的名字也不算', () => {
    for (const command of ['npm run build --workspace vue-tsc', 'npm run build -- --mode type-check', 'npm run build']) expect(classifyCommand(command), command).toBe('command')
    for (const command of ['git grep vue-tsc', 'cat check.sh', 'rg "npm test" docs']) expect(classifyCommand(command), command).toBe('read')
    for (const command of ['npm run build && npm test', 'npm test | tail -5', 'pnpm run type-check', 'npx vue-tsc --noEmit', 'bash scripts/check.sh']) expect(classifyCommand(command), command).toBe('test')
  })
})
