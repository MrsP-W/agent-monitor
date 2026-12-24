import { createHash } from 'node:crypto'

/**
 * 他点头时看到的那一份内容的摘要：点的时候重新算，对不上就作废。所有要他同意的地方都走这里。
 * 对象先按键名排好，存盘再读回来、字段换了先后，都还是同一份。
 * 只给后台用：界面拿到的是算好的摘要，不引用这个文件，打包时就不会带进 node:crypto。
 */
export function digestOf(value: unknown): string {
  const text = JSON.stringify(value, (_key, item: unknown) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : 1)) : item)
  return createHash('sha256').update(text).digest('hex')
}
