/** 群里「看效果」的数据：把项目在这台电脑上跑起来，直接看做出来的样子。key 是群或另开的事的 key，和 DispatchBridge 里的一样。 */

/** web 网页项目，嵌在面板里看；app 桌面应用，在它自己的窗口里看；script 跑一次就完的脚本，看输出和生成的文件。 */
export type PreviewKind = 'web' | 'app' | 'script'
/** 启动走到哪一步，按先后。 */
export const previewSteps = ['check', 'prepare', 'open'] as const
export type PreviewStep = typeof previewSteps[number]
/** 没跑起来的原因：missing 少装了东西；port 位置被别的程序占着；crash 一启动就出错退出；timeout 等太久没有动静；unknown 认不出来。 */
export type PreviewFailure = 'missing' | 'port' | 'crash' | 'timeout' | 'unknown'
/** 脚本最近一次跑的结果。files 只带名字，按序号打开。 */
export interface PreviewOutput { at: number; text: string; files: string[] }
export type PreviewSnapshot = { kind: PreviewKind; /** 只有脚本有；从没跑过时为空。 */ output?: PreviewOutput } & (
  | { state: 'idle' }
  | { state: 'starting'; step: PreviewStep }
  /** url 只有网页有；页面换了一版时地址跟着变，面板会重新打开。 */
  | { state: 'running'; url?: string }
  /** detail 是原始报错的最后一段。 */
  | { state: 'failed'; why: PreviewFailure; detail: string }
)

export interface PreviewBridge {
  /** 这一份是什么项目、现在跑没跑；文件夹不在了、认不出怎么跑时为 null。 */
  read(key: string): Promise<PreviewSnapshot | null>
  /** 状态有变化时叫一声，由界面重新 read。返回取消订阅。 */
  onChange(listener: (key: string) => void): () => void
  /** 跑起来；桌面应用是打开它，脚本是跑一次。只登记、马上返回，进展走 onChange。 */
  start(key: string): Promise<boolean>
  stop(key: string): Promise<boolean>
  /** 用系统默认程序打开脚本生成的第几个文件。 */
  openFile(key: string, index: number): Promise<boolean>
  /** 截下窗口里这一块现在的样子（PNG），随意见一起发回去；坐标是窗口网页区的 CSS 像素。只截正在跑的网页面板，截不到时为 null。 */
  capture(key: string, rect: { x: number; y: number; width: number; height: number }): Promise<Uint8Array | null>
}

/** 画面上被点的那个地方。 */
export interface PreviewSpot {
  /** 在哪一页：给页面自己认的地址，和给人看的名字。 */
  page: string
  pageName: string
  /** 页面里认得出它的路径，页面变窄、滚动、改过以后还靠它找。 */
  path: string
  /** 给人看的名字，比如「「加入购物车」按钮」。 */
  what: string
  /** 点在它里面的哪个位置，左上角是 0、右下角是 1。 */
  dx: number
  dy: number
}
/** 面板发给页面的话。 */
export type PreviewAsk = { preview: 'ask' } & (
  /** 打开或关掉「写意见」：打开时点页面不会真的点下去，只回报点了哪里。 */
  | { type: 'picking'; on: boolean }
  /** 要跟踪的位置。页面一滚动、变宽变窄或换页，就重新回报它们在哪。 */
  | { type: 'track'; spots: { id: string; spot: PreviewSpot }[] }
  /** 换到那一页，并滚到看得见它。 */
  | { type: 'show'; spot: PreviewSpot }
)
/** 页面回给面板的话。坐标是页面自己的像素，从看得见的左上角算起。 */
export type PreviewTell = { preview: 'tell' } & (
  | { type: 'ready' }
  | { type: 'picked'; spot: PreviewSpot }
  /** 不在这一页、或已经找不到的是 null。 */
  | { type: 'places'; places: Record<string, { x: number; y: number } | null> }
  /** 焦点在页面里时按了 Esc。 */
  | { type: 'escape' }
)
