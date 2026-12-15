import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'

it('regenerates the 5.7.2 schemas, credential metadata and offline model descriptors', () => {
  const dir = mkdtempSync(join(tmpdir(), 'monitor-model-data-'))
  try {
    const module = join(dir, 'catalog.mjs')
    const schemas = join(dir, 'model-schemas.json')
    execFileSync(process.execPath, ['--import', 'tsx/esm', 'scripts/generate-model-data.mts', module, schemas])
    const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
    expect(sha256(readFileSync(schemas))).toBe('d5b2d07cddb90e9b16c1084765c22feec2f3f6860cc3b8548c39f6a2574fa552')
    const declaration = readFileSync(module, 'utf8').split('\n')[0]!
    expect(declaration.startsWith('const catalog = ')).toBe(true)
    expect(sha256(declaration.slice('const catalog = '.length))).toBe('286a23c235b5b7329ad01d4dbd7d29e9fed3574121aed0d7e305cce44384a12f')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
