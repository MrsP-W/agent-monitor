/** 一件活「做到什么算完」：开工前列出来，做完逐条核对，每条附证据。 */

/** 谁核对的：monitor 是监控台自己跑检查、截图、读文件；me 是总指挥亲眼看过；其余是没有动手做这件活的那一家。 */
export type Checker = 'monitor' | 'me' | 'claude' | 'codex' | 'antigravity'
/** 一条证据。text 用看得懂的话写它说明了什么；原始内容收在 raw 里，点开才看。 */
export type Proof = { text: string; by: Checker; at: number } & (
  /** 跑过的测试或检查，raw 是命令和输出末尾。 */
  | { kind: 'test'; raw: string }
  /** 页面截图。 */
  | { kind: 'shot'; image: string }
  /** 文件里的内容，raw 是那一段。 */
  | { kind: 'file'; name: string; raw: string }
  /** 接口返回的内容。 */
  | { kind: 'reply'; raw: string }
  /** 总指挥自己看过后点的。 */
  | { kind: 'seen' }
)
/**
 * 一条标准。做到和没做到都必须有证据，没有证据只能是没法核对。
 * open 还没核对；checking 正在核对；met 做到了；unmet 没做到；unsure 没法核对，why 说清差什么。
 */
export type Criterion = { id: string; text: string; /** 对应立项书里的哪一条成功标准，没经过委员会的没有。 */ from?: string } & (
  | { state: 'open' | 'checking' }
  | { state: 'met'; proof: [Proof, ...Proof[]] }
  | { state: 'unmet'; why: string; proof: [Proof, ...Proof[]] }
  /** retry：不是看不出，是当时没人能核对，下次收尾再核对一次。 */
  | { state: 'unsure'; why: string; retry?: true }
)
