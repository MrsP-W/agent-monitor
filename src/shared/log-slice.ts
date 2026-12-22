/** 窗口同时跟读几个会话的正文。对话栏显示几个由它推出来，单独放宽一边，多出来的会一直停在「正在读取」。 */
export const maxStreams = 32

/** 截到最后一个完整 UTF-8 字符的字节数，之后追加的字节可以补全被截断的字符。 */
export function completeUtf8Length(bytes: Uint8Array, length = bytes.length): number {
  let lead = length - 1
  while (lead >= 0 && (bytes[lead]! & 0xc0) === 0x80) lead--
  if (lead < 0) return length
  const byte = bytes[lead]!
  const expected = byte >= 0xf0 && byte <= 0xf4 ? 4 : byte >= 0xe0 && byte <= 0xef ? 3 : byte >= 0xc2 && byte <= 0xdf ? 2 : 1
  return length - lead < expected ? lead : length
}

/** 主进程交给窗口的一段日志：原始字节以完整字符结尾，窗口只解码一次。 */
export interface LogSlice {
  readonly data: Uint8Array
  readonly size: number
  /** data 的长度，即本段推进的字节数。 */
  readonly bytes: number
  readonly version: string
  readonly grew?: true
  readonly sizeBeforeGrowth?: number
}
