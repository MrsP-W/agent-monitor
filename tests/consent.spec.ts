import { expect, it } from 'vitest'
import { digestOf } from '../src/shared/consent.ts'

it('字段先后不同、存盘再读回来，都还是同一份', () => {
  const seen = { site: 'https://example.com', steps: [{ say: '上线', run: 'a' }], from: undefined }
  expect(digestOf(seen)).toMatch(/^[0-9a-f]{64}$/u)
  expect(digestOf({ steps: [{ run: 'a', say: '上线' }], site: 'https://example.com' })).toBe(digestOf(seen))
  expect(digestOf(JSON.parse(JSON.stringify(seen)))).toBe(digestOf(seen))
})

it('算法定死：换了算法，以前同意过的会全部作废', () => {
  // printf '{"a":{"c":"字","d":2},"b":[1]}' | shasum -a 256
  expect(digestOf({ b: [1], a: { d: 2, c: '字' } })).toBe('705538fcb70eca3f14eaec656bbb70ac4497e08de85a8a115a9653b93850ab0d')
})

it('改一个字、换列表先后、多一项、挪到别的层，都不是同一份', () => {
  const base = { a: ['x', 'y'], b: { c: '1' } }
  const others = [{ a: ['x', 'z'], b: { c: '1' } }, { a: ['y', 'x'], b: { c: '1' } }, { a: ['x', 'y', ''], b: { c: '1' } }, { a: ['x', 'y'], b: { c: 1 } }, { a: ['x', 'y'], b: {}, c: '1' }]
  expect(new Set([base, ...others].map(digestOf)).size).toBe(6)
})

it('没有内容可看就不给摘要，不会拿空的当同意', () => { expect(() => digestOf(undefined)).toThrow() })
