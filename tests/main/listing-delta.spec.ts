import { expect, it } from 'vitest'
import { createListingDecoder, createListingEncoder, type ListedLog, type ListingReply } from '../../src/main/listing-delta.ts'

type Health = { claude: string }

function random(seed: number) {
  return () => {
    seed = (seed * 1103515245 + 12345) % 2147483648
    return seed / 2147483648
  }
}

function log(path: string, size: number, identity = 'i0'): ListedLog {
  return { path, product: 'claude', identity, size, stamp: String(size) }
}

it('没有变化时只回版本号，删除、改写、换序都能拼回', () => {
  const encoder = createListingEncoder()
  const decoder = createListingDecoder<Health>()
  const health = { claude: 'ok' }
  const a = log('/a', 1), b = log('/b', 2), c = log('/c', 3)
  const first = encoder.encode([a, b, c], health, decoder.revision)
  expect(first).toHaveProperty('files')
  expect(decoder.apply(first)).toEqual({ revision: first.revision, files: [a, b, c], health })
  const same = encoder.encode([a, b, c], health, decoder.revision)
  expect(same).not.toHaveProperty('order')
  expect(same).not.toHaveProperty('files')
  expect(decoder.apply(same)).toMatchObject({ files: [a, b, c] })
  const grown = log('/b', 9)
  const changed = encoder.encode([c, grown], { claude: 'error' }, decoder.revision)
  expect(changed).toMatchObject({ order: [2, grown] })
  expect(decoder.apply(changed)).toMatchObject({ files: [c, grown], health: { claude: 'error' } })
})

it('一次性回复不改变双方版本，之后仍可只发变化', () => {
  const encoder = createListingEncoder()
  const decoder = createListingDecoder<Health>()
  decoder.apply(encoder.encode([log('/a', 1)], null, decoder.revision))
  expect(decoder.apply({ files: [], health: null })).toEqual({ files: [], health: null })
  const next = encoder.encode([log('/a', 1), log('/b', 1)], null, decoder.revision)
  expect(next).toHaveProperty('base')
  expect(decoder.apply(next)).toMatchObject({ files: [log('/a', 1), log('/b', 1)] })
})

it('断档、乱序、迟到和丢失的回复随机组合下，拼出的清单始终是主进程发过的某一版，且不旧于已应用的版本', () => {
  for (let seed = 1; seed <= 200; seed++) {
    const next = random(seed)
    const encoder = createListingEncoder()
    const decoder = createListingDecoder<Health>()
    const sent = new Map<number, readonly ListedLog[]>()
    let files: ListedLog[] = []
    let counter = 0
    for (let round = 0; round < 40; round++) {
      // 日志变化：新增、追加、删除、换代、换序。
      const roll = next()
      if (roll < 0.3 || !files.length) files = [...files, log('/f' + counter++, 1)]
      else if (roll < 0.5) files = files.map((file, at) => at === Math.floor(next() * files.length) ? log(file.path, file.size + 1, file.identity) : file)
      else if (roll < 0.65) files = files.filter((_, at) => at !== Math.floor(next() * files.length))
      else if (roll < 0.75) files = files.map((file, at) => at === 0 ? log(file.path, 1, 'i' + round) : file)
      else if (roll < 0.85) files = [...files].reverse()
      // 同时发出几次请求，回复以随机顺序到达，部分丢失。
      const pending = Array.from({ length: 1 + Math.floor(next() * 3) }, () => {
        const reply = encoder.encode([...files], { claude: 'r' + round }, decoder.revision)
        if (reply.revision !== undefined) sent.set(reply.revision, reply && 'files' in reply ? reply.files : files.slice())
        return reply
      })
      pending.sort(() => next() - 0.5)
      for (const reply of pending) {
        if (next() < 0.2) continue
        const before = decoder.revision ?? 0
        let result = decoder.apply(reply)
        if (result === 'resync') {
          const full = encoder.encode([...files], { claude: 'r' + round }, undefined)
          sent.set(full.revision!, files.slice())
          result = decoder.apply(full)
        }
        expect(result).not.toBe('resync')
        const applied = decoder.revision!
        expect(applied).toBeGreaterThanOrEqual(before)
        expect((result as Exclude<typeof result, 'resync'>).files).toEqual(sent.get(applied))
      }
    }
    // 静止后再取一次，一定与当前日志完全一致，删掉的一条也不剩。
    let last = decoder.apply(encoder.encode([...files], { claude: 'end' }, decoder.revision))
    if (last === 'resync') last = decoder.apply(encoder.encode([...files], { claude: 'end' }, undefined))
    expect(last).toEqual({ revision: decoder.revision, files, health: { claude: 'end' } })
  }
})

it('伪造或损坏的下标要求整份重新同步', () => {
  const decoder = createListingDecoder<Health>()
  decoder.apply({ revision: 1, files: [log('/a', 1)], health: null })
  for (const order of [[5], [-1], [0.5]]) {
    const reply: ListingReply<Health> = { revision: 2, base: 1, order, health: null }
    expect(decoder.apply(reply)).toBe('resync')
  }
  expect(decoder.revision).toBe(1)
})
