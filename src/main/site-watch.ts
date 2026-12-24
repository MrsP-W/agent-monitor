import { randomUUID } from 'node:crypto'
import { net } from 'electron'
import type { PatrolView, ProjectAnswer } from '../shared/project.ts'
import type { Patrol, ProjectStore } from './project-store.ts'

const minute = 60_000
/** 平时隔多久看一次；失败一次后隔多久再看；隔多久没看成就算「没查」。 */
const every = 10 * minute, again = minute, lapse = 25 * minute

/** 网站给的答复。own 是监控台自己把 http 换成了 https，还没碰到网站；silent 是一直没回应。 */
export type Answer = { status: number; to?: string; own?: true } | { error: string } | 'silent'
/** ok 打得开；down 打不开；unknown 没查成。why 写给他看，不带句号。 */
export type Reach = { state: 'ok'; why?: string } | { state: 'unknown'; why?: string } | { state: 'down'; why: string }

/** 这几种是这台电脑断网、换网络、睡着了，说明不了网站的情况。 */
const offline = /ERR_(?:INTERNET_DISCONNECTED|NETWORK_CHANGED|NETWORK_IO_SUSPENDED)/u
/** 代理软件没开，或代理自己有问题，还没轮到网站。 */
const proxy = /ERR_(?:MANDATORY_)?PROXY_/u
/** 代理开着、没连上网站。网站挂了也是这样报（实测过），所以算打不开，不然走代理的人永远等不到提醒。 */
const through = /ERR_(?:TUNNEL|SOCKS)_CONNECTION_/u
const host = (url: string) => new URL(url).hostname.replace(/^www\./u, '')

export function judge(answer: Answer, url: string): Reach {
  if (answer === 'silent') return { state: 'down', why: '等了 15 秒没有回应' }
  if ('error' in answer) {
    if (offline.test(answer.error)) return { state: 'unknown' }
    if (proxy.test(answer.error)) return { state: 'unknown', why: '这台电脑的代理连不上' }
    if (through.test(answer.error)) return { state: 'down', why: '经过这台电脑的代理连不上网站' }
    return { state: 'down', why: /ERR_NAME_/u.test(answer.error) ? '找不到这个网址' : /ERR_(?:CERT|SSL)_/u.test(answer.error) ? '网站的安全证书有问题' : '连不上网站' }
  }
  const { status, to, own } = answer
  if (own) return { state: 'unknown', why: '网址要改成 https:// 开头才能查' }
  // 只有代理会给出 407：网站自己这样答，系统会当成报错，到不了这里（实测过）。
  if (status === 407) return { state: 'unknown', why: '这台电脑的代理要先登录' }
  if ((status >= 200 && status < 400) || status === 401) {
    if (to === undefined || new URL(to).origin === new URL(url).origin) return { state: 'ok' }
    // 不跟过去看，那边挂了这里也不知道：告诉他该填哪个。
    return { state: 'ok', why: host(to) === host(url) ? `会转到 ${new URL(to).origin} 开头的网址，填那个才看得准` : '转到了另一个网址' }
  }
  return { state: 'down', why: status >= 500 ? `网站自己出错了（${status}）` : status === 404 ? '网站上没有这个页面（404）' : `网站不让访问（${status}）` }
}

type Gap = Patrol['gaps'][number]
/** 刚认定打不开，要提醒；刚恢复，群里要记一笔。 */
export type News = { kind: 'down'; why: string } | { kind: 'up'; since: number; until: number; gaps: Gap[] }

/** 失败过一次、还没再看的。 */
const doubt = ({ last, outage }: Patrol) => last?.state === 'down' && !outage

/** 把一次结果记进 patrol。woke 是刚打开或刚醒：网络可能还没连好，这次失败只算第一次。 */
export function settle(patrol: Patrol, reach: Reach, at: number, woke = false): News | undefined {
  // 电脑的时间往回调过，原来记的几点对不上了：这次当第一次看，正在报的那次改从现在算起。
  if (patrol.last && at < patrol.last.at) {
    delete patrol.last
    patrol.gaps = patrol.gaps.filter(gap => gap.to <= at)
    if (patrol.outage) patrol.outage.since = Math.min(patrol.outage.since, at)
  }
  const { last } = patrol, seen = last && (last.state === 'unknown' ? last.from ?? last.at : last.at)
  if (reach.state === 'unknown') {
    patrol.last = { at, ...reach, from: seen ?? at }
    return undefined
  }
  const missed = seen !== undefined && at - seen > lapse
  if (missed) patrol.gaps = [...patrol.gaps, { from: seen, to: at }].slice(-50)
  const before = patrol.outage
  if (reach.state === 'ok') {
    patrol.last = { at, ...reach }
    if (patrol.log.at(-1)?.state !== 'ok') patrol.log.push({ at, state: 'ok' })
    if (!before) return undefined
    delete patrol.outage
    return { kind: 'up', since: before.since, until: at, gaps: patrol.gaps.filter(gap => gap.to > before.since) }
  }
  const second = doubt(patrol) && !woke && !missed
  // 他自己点得比一分钟还快：不算第二次，last 不动，一分钟后那次照常。
  if (second && at - last!.at < again) return undefined
  patrol.last = { at, ...reach }
  if (!second) return undefined
  patrol.outage = { id: randomUUID(), since: last!.at, told: at }
  patrol.log.push({ at: last!.at, state: 'down', why: reach.why })
  return { kind: 'down', why: reach.why }
}

/** 看完这次，再等多久看下一次。at 是这次的时间，settle 之后 last 不会比它晚，所以最多等 10 分钟、也不会是 0。 */
const wait = (patrol: Patrol, at: number) => doubt(patrol) ? patrol.last!.at + again - at : every

const clock = (at: number) => { const time = new Date(at); return `${String(time.getHours()).padStart(2, '0')}:${String(time.getMinutes()).padStart(2, '0')}` }
const dated = (at: number) => { const time = new Date(at); return `${time.getMonth() + 1}月${time.getDate()}日 ${clock(at)}` }

/** 实际去访问的写法。拦请求那边看到的「|」已经换成 %7C，这里不先换，自己的访问会被自己拦下。 */
function address(text: string) {
  const url = new URL(text)
  url.pathname = url.pathname.replaceAll('|', '%7C')
  return url.href
}

/** 整个监控台只有这里替他访问网站：只问一声，不跟着跳转、不带登录信息，收到响应头就断开。signal 中断时没有答复。 */
function ask(url: string, signal: AbortSignal): Promise<Answer | undefined> {
  return new Promise(resolve => {
    const request = net.request({ url, method: 'GET', redirect: 'manual', credentials: 'omit' })
    // 网站允许存页面时，不写这一句会拿存下来的旧页面作答：网站已经挂了还说打得开。
    request.setHeader('Cache-Control', 'no-cache')
    const end = (answer?: Answer) => { clearTimeout(timer); signal.removeEventListener('abort', stop); resolve(answer); request.abort() }
    const stop = () => end(), timer = setTimeout(() => end('silent'), 15_000)
    signal.addEventListener('abort', stop)
    // 不听 close：请求一发完它就来了，这时网站还没答复。
    request.on('response', reply => end({ status: reply.statusCode }))
    request.on('redirect', (status, _method, to, headers) => end({ status, to, ...(headers['non-authoritative-reason'] && { own: true as const }) }))
    request.on('error', error => end({ error: error.message }))
    request.end()
  })
}

/** 「去查一下」要开的那件只看不改的事。id 一次故障一个，当首条消息的编号；thing 是已经开了的那件。 */
export interface Question { id: string; text: string; thing?: string }

export interface SiteWatchOptions {
  store: Pick<ProjectStore, 'read' | 'update'>
  /** 现在有哪些立项项目的群。 */
  keys(): readonly string[]
  /** 弹系统提醒，归「Agent 失败时提醒」。 */
  remind(key: string, text: string): void
  /** 群里记一笔。 */
  post(key: string, text: string): void
  changed(key: string): void
  recoveredText(since: number, until: number): string
}

/** 每 10 分钟看一眼他填的网址打不打得开。 */
export class SiteWatch {
  private readonly timers = new Map<string, NodeJS.Timeout>()
  private readonly going = new Map<string, { stop: AbortController; done: Promise<Reach | undefined> }>()
  /** 正在问的网址，一次一项；两个项目填了同一个网址也各算各的。 */
  private readonly asking = new Set<{ url: string }>()
  private readonly over = new AbortController()
  private started = false
  constructor(private readonly options: SiteWatchOptions) {}

  start() { this.started = true; this.wake() }

  /** 醒来先查一次。睡着时停在半路的那次不等了。 */
  wake() { if (this.started) for (const key of this.options.keys()) this.later(key, true) }

  /** 退出监控台：正在问的断开，不再访问。 */
  stop() {
    this.started = false
    this.over.abort()
    for (const key of [...this.timers.keys(), ...this.going.keys()]) this.halt(key)
  }

  /** 他点了「现在看一次」。没开巡检、没查成都返回 false。 */
  async now(key: string) {
    const reach = await this.check(key)
    return reach !== undefined && reach.state !== 'unknown'
  }

  /** 上线核实用：他填的网址现在打不打得开。没开巡检也能问，不记进巡检；没填网址为空。 */
  async reach(key: string): Promise<Reach | undefined> {
    const site = await this.site(key)
    return site && this.look(site.url, this.over.signal)
  }

  /** 默认会话拦请求时用。只放行自己正在问的那一个，页面和后台线程访问同一个网址仍然拦。 */
  allowsRequest(details: Electron.OnBeforeRequestListenerDetails) {
    return [...this.asking].some(item => item.url === details.url) && details.method === 'GET' && details.webContentsId === undefined &&
      !details.webContents && !details.frame && details.initiatorOrigin === undefined
  }

  /** 填网址、换网址、清掉（空串）、开关巡检。网址合不合规定由调用方先查。 */
  async set(key: string, url: string, on: boolean): Promise<ProjectAnswer> {
    try {
      if (on && (await this.options.store.read(key, 'patrol')).state === 'broken') return { state: 'blocked', why: '巡检记录读不出来，先从备份里取回来。' }
      const { outage } = await this.view(key), at = Date.now()
      let same = false, turned = false
      // 换了设置就换一个 at，记着别的 at 的巡检记录都不算数：下面那份没来得及存就断电，正在报的那次也已经了结。
      const saved = await this.options.store.update(key, 'settings', settings => {
        same = settings.site?.url === url
        turned = !same || settings.site?.on !== on
        if (url === '') delete settings.site
        else if (turned) settings.site = { url, on, at }
      })
      if (saved.state === 'broken') return { state: 'blocked', why: '存着的网址读不出来，先从备份里取回来。' }
      // 网址没动、只点了开或不开，就是答过「要不要巡检」；清掉以后重新填，再问一次。
      await this.options.store.update(key, 'patrol', patrol => {
        if (turned) fresh(patrol, at)
        if (url === '') delete patrol.asked
        else if (on || same) patrol.asked ??= at
      })
      if (outage && (!on || !same)) this.options.post(key, `${url === '' ? '网址清掉了' : same ? '巡检关掉了' : '网址换了'}，原来那次打不开不再跟。`)
      this.options.changed(key)
      return { state: 'ok' }
    } catch { return { state: 'failed', why: '没存上，再点一次试试。' } }
    finally { if (!this.over.signal.aborted) this.later(key, true) }
  }

  async view(key: string): Promise<PatrolView> {
    const site = await this.site(key), saved = await this.options.store.read(key, 'patrol')
    if (!site) return { on: false, gaps: [] }
    // 记录坏了，巡检就停着：写「没开」，不再问要不要开。
    if (saved.state === 'broken') return { site: site.url, on: false, asked: true, gaps: [] }
    const patrol = saved.state === 'ok' ? current(saved.value, site.at) : undefined, now = Date.now()
    return {
      site: site.url, on: site.on, ...(patrol?.asked !== undefined && { asked: true as const }),
      ...(patrol?.last && { last: { at: patrol.last.at, state: patrol.last.state, ...(patrol.last.why && { why: patrol.last.why }) } }),
      ...(patrol?.outage && { outage: { since: patrol.outage.since, why: whyDown(patrol), ...(patrol.outage.thing && { thing: patrol.outage.thing }) } }),
      // 每晚睡一次就多一段，全列出来会越来越长。
      gaps: patrol?.gaps.filter(gap => gap.to > now - 24 * 60 * minute).slice(-3) ?? [],
    }
  }

  /** 「去查一下」的内容：网址、几点开始、什么报错、最近一次上线是哪一版（version 是那一版的时间）。网站已经好了为空。 */
  async question(key: string, version?: number): Promise<Question | undefined> {
    const site = await this.site(key), saved = await this.options.store.read(key, 'patrol')
    if (!site?.on || saved.state !== 'ok') return undefined
    const patrol = current(saved.value, site.at), outage = patrol.outage
    if (!outage) return undefined
    // 第一行就是那件事的标题，不能一上来就是网址。
    const text = `网站打不开，查一下原因\n${site.url} 从 ${dated(outage.since)} 起打不开，报错是「${whyDown(patrol)}」。${version === undefined ? '还没有上线过。' : `最近一次上线的是 ${dated(version)} 的版本。`}只看不改，查清楚告诉我怎么办。`
    return { id: outage.id, text, ...(outage.thing && { thing: outage.thing }) }
  }

  /** 那件事开好了，记到这次故障上；这次已经了结就不记。 */
  async opened(key: string, id: string, thing: string) {
    let found = false
    await this.options.store.update(key, 'patrol', patrol => { if (patrol.outage?.id === id) { patrol.outage.thing = thing; found = true } })
    if (found) this.options.changed(key)
    return found
  }

  private async site(key: string) {
    if (!this.options.keys().includes(key)) return undefined
    const settings = await this.options.store.read(key, 'settings')
    return settings.state === 'ok' ? settings.value.site : undefined
  }

  private halt(key: string) {
    clearTimeout(this.timers.get(key)); this.timers.delete(key)
    this.going.get(key)?.stop.abort(); this.going.delete(key)
  }

  /** 没人等结果的那种查法；没存上的，下一次照常。 */
  private later(key: string, woke = false) { this.check(key, woke).catch(() => {}) }

  private check(key: string, woke = false): Promise<Reach | undefined> {
    const now = this.going.get(key)
    if (now && !woke) return now.done
    this.halt(key)
    const stop = new AbortController()
    const done = this.run(key, stop.signal, woke).finally(() => { if (this.going.get(key)?.stop === stop) this.going.delete(key) })
    this.going.set(key, { stop, done })
    return done
  }

  private async run(key: string, signal: AbortSignal, woke: boolean): Promise<Reach | undefined> {
    const site = await this.site(key)
    if (!site?.on || signal.aborted) return undefined
    let next: number | undefined = every
    try {
      const reach = await this.look(site.url, signal), at = Date.now()
      // 查的时候他换了网址或关掉了：这次的结果不算。
      if (!reach || (await this.site(key))?.at !== site.at || signal.aborted) return undefined
      let news: News | undefined
      const saved = await this.options.store.update(key, 'patrol', patrol => { news = settle(current(patrol, site.at), reach, at, woke) })
      // 记录坏了，这个项目的巡检停用。
      if (saved.state === 'broken') { next = undefined; return undefined }
      next = wait(saved.value, at)
      // 已经存下的就要说出去，哪怕存的时候电脑醒来或监控台要退出：记录里有了这一次，以后不会再报。
      if ((await this.site(key))?.at === site.at) { this.tell(key, news); this.options.changed(key) }
      return reach
    } finally {
      if (next !== undefined && !signal.aborted) this.timers.set(key, setTimeout(() => this.later(key), next))
    }
  }

  private tell(key: string, news: News | undefined) {
    if (news?.kind === 'down') this.options.remind(key, `网站打不开：${news.why}。从这台电脑打不开，也可能是这台电脑的网络有问题。`)
    if (news?.kind === 'up') this.options.post(key, this.options.recoveredText(news.since, news.until) + (news.gaps.length > 0 ? `其中 ${news.gaps.map(gap => `${clock(gap.from)} 到 ${clock(gap.to)}`).join('、')} 没查，那段时间说不准。` : ''))
  }

  private async look(text: string, signal: AbortSignal): Promise<Reach | undefined> {
    if (signal.aborted) return undefined
    if (!net.isOnline()) return { state: 'unknown' }
    const item = { url: address(text) }
    this.asking.add(item)
    try {
      const answer = await ask(item.url, signal), reach = answer && judge(answer, item.url)
      // 查到一半断了网，也会像网站打不开。
      return reach?.state === 'down' && !net.isOnline() ? { state: 'unknown' } : reach
    } finally { this.asking.delete(item) }
  }
}

/** 换网址、开关巡检以前的记录不算数。只比是不是同一次设置，不比先后：电脑的时间会往回调。直接改传进来的那一份。 */
const current = (patrol: Patrol, of: number) => patrol.of === of ? patrol : fresh(patrol, of)
/** 从头记起，只留「问过没有」。 */
function fresh(patrol: Patrol, of: number) {
  patrol.of = of
  delete patrol.last; delete patrol.outage
  patrol.gaps = []; patrol.log = []
  return patrol
}
/** 最近一次看到的报错；这会儿断着网，就用刚打不开时的。 */
const whyDown = ({ last, log }: Patrol) => (last?.state === 'down' ? last.why : undefined) ?? log.findLast(item => item.state === 'down')?.why ?? '连不上网站'
