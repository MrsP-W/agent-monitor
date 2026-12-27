import { botKinds, roomPosts, posts, postOf } from '../../shared/room-posts.ts'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, readFile, readdir, realpath, rename, rm } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { writeFileAtomic } from '../../shared/atomic-write/index.ts'
import { accessNames, agentNames, botAccess, effortNames, followDefault, type Bot, type Proposal, distinctNames, projectBots, projectRole, type CommitteeCase } from '../../shared/committee.ts'
import { isAgyReviewModel, maxGroupFileBytes, permitOptions, type GroupMessage } from '../../shared/dispatch.ts'
import type { SavedDraft } from '../../shared/project.ts'
import type { RoomAsked, RoomFile, RoomMember, RoomStep, RoomTurn } from '../../shared/rooms.ts'
import { record } from '../committee-proposal.ts'
import { draftId, DraftStore } from '../draft-store.ts'
import { withDescription } from '../permit.ts'
import { groupId } from '../project-store.ts'
import { putRecord, readIndex, readRoom, type GroupEntry } from '../record-quiet.ts'
import { Book, privateFile, projectPath, thread } from './store.ts'

const bullets = (lines: string[]) => lines.length ? lines.map(line => '- ' + line).join('\n') : '无'
function projectMembers(bots: readonly Bot[]): RoomMember[] {
  return bots.map(({ kind, name, duty, agent, model, effort, write }) =>
    ({ kind: posts[kind].kind, name, duty, agent, ...(model && { model, effort }), ...write === false && { readOnly: true } }))
}

function charter(p: Proposal, members: readonly RoomMember[]) {
  const research = members.find(m => m.kind === 'research' && m.agent === posts.research.agent)
  return `本项目以「产品说明.md」为依据。\n岗位分工\n${staffing(p.bots, research)}\n本期不做\n${bullets(p.skip)}`
}

/** 几个岗位各由谁、用什么模型、能不能改文件、职责是什么，一个一行。 */
function duties(bots: readonly Bot[]) {
  return bullets(bots.map(bot => {
    if (!projectRole(bot)) return `${bot.name}（${agentNames[bot.agent]}，${followDefault}，${accessNames[botAccess(bot)]}）：${bot.duty}`
    const model = bot.modelName && bot.modelName !== bot.model ? `${bot.modelName}（${bot.model}）` : bot.model
    const effort = bot.effort && `，思考强度 ${effortNames[bot.effort as keyof typeof effortNames] ?? bot.effort}`
    return `${bot.name}（${agentNames[bot.agent]}，模型 ${model}${effort}，${accessNames[botAccess(bot)]}）：${bot.duty}`
  }))
}

function staffing(bots: readonly Bot[], research: RoomMember | undefined) {
  return duties(bots) + (research ? `\n- ${research.name}（Gemini）：${research.duty || posts.research.duty}` : '')
}

const missing = (e: unknown) => (e as NodeJS.ErrnoException).code === 'ENOENT'
/** 读盘出错的，下次还能再试；内容本来就坏了的，再试也一样，跳过它，别的照搬。 */
const passing = (e: unknown) => !missing(e) && typeof (e as NodeJS.ErrnoException).code === 'string'
const skipped = (file: string, error: unknown) => console.error('搬旧群时跳过了', file, error)
const child = (id: unknown): id is string => typeof id === 'string' && !!id && id !== '.' && id !== '..' && !/[\/\0]/u.test(id)

// 原来的群编号可能包含文件夹名。先固定新编号，再写临时目录，整群写完才让应用看得到。
function roomKey(old: string) {
  const s = createHash('sha256').update(old).digest('hex')
  return [s.slice(0, 8), s.slice(8, 12), s.slice(12, 16), s.slice(16, 20), s.slice(20, 32)].join('-')
}

async function membersOf(path: string, models: unknown, item?: CommitteeCase) {
  const bots = item && projectBots(item)
  if (bots?.length) return projectMembers(distinctNames(bots))
  const members: RoomMember[] = roomPosts.map(post => ({ ...post }))
  const text = await readFile(path, 'utf8').catch(error => { if (!missing(error)) throw error })
  let roles: unknown
  try { roles = text === undefined ? {} : JSON.parse(text).roles } catch { /* 下面按默认分工 */ }
  if (!record(roles)) { skipped(path, '分工记录不完整'); return members }
  for (const kind of botKinds) {
    const id = projectRole({ kind, agent: posts[kind].agent })!
    const choice = roles[id] ?? (record(models) && (kind === 'lead' || kind === 'ui') ? models[kind] : undefined)
    if (!record(choice) || typeof choice.model !== 'string') continue
    if (kind === 'review' && isAgyReviewModel(choice.model)) continue
    const member = members.find(m => postOf(m) === posts[kind])!
    const agent = member.agent
    const suffix = agent === 'antigravity' && /-(low|medium|high|xhigh|max)$/u.exec(choice.model)
    const model = suffix ? choice.model.slice(0, -suffix[0].length) : choice.model
    const effort = suffix ? suffix[1] : choice.effort
    member.model = model
    if (typeof effort === 'string') member.effort = effort
  }
  return members
}

async function filesOf(dir: string, book: Book) {
  const files = new Map<string, RoomFile>()
  for (const id of await readdir(dir).catch(error => { if (!missing(error)) throw error; return [] })) {
    const folder = join(dir, id)
    let file: RoomFile, data: Buffer
    try {
      if (!child(id) || !(await lstat(folder)).isDirectory()) throw new Error('附件位置不对')
      const name = (await readdir(folder)).find(n => !/.\.[0-9a-f]{12}\.tmp$/u.test(n))
      if (!name) throw new Error('附件不见了')
      const source = join(folder, name), info = await lstat(source)
      if (!info.isFile() || info.size > maxGroupFileBytes) throw new Error('附件格式或大小不对')
      file = { id, name, size: info.size, kind: /\.(png|jpe?g|webp|gif)$/iu.test(name) ? 'image' : 'file' }
      data = await readFile(source)
    } catch (error) {
      if (passing(error)) throw error
      skipped(folder, error)
      continue
    }
    await writeFileAtomic(book.filePath(file), data, privateFile)
    files.set(id, file)
    book.data.files.push(file)
  }
  return files
}

function speaker(members: RoomMember[], from: string, post?: string) {
  const names = members.filter(m => m.agent === from)
  return (names.find(m => m.name === post || m.kind === post) ?? names[0])?.name ?? from
}

function body(row: GroupMessage, members: RoomMember[]) {
  const lines = [row.text]
  if (row.goal) lines.push('目标：' + row.goal)
  for (const task of row.tasks ?? []) lines.push(speaker(members, task.from, task.post) + '：' + task.text)
  if (row.permit) lines.push('请求使用 ' + row.permit.tool)
  if (row.decided) lines.push(row.decided.question + '：' + row.decided.choice)
  for (const result of row.results ?? []) lines.push(result.name + '：' + result.target)
  return lines.filter(Boolean).join('\n')
}

function pastWork(row: GroupMessage, files: Map<string, RoomFile>) {
  const lines: string[] = [], steps: RoomStep[] = []
  const shots = new Map<string, string>()
  const pictures = (refs: GroupMessage['shots']) => {
    if (Array.isArray(refs)) for (const shot of refs) {
      if (typeof shot?.id === 'string') shots.set(shot.id, shot.name)
    }
  }
  const parts = row.work?.parts
  if (Array.isArray(parts)) for (const part of parts) {
    if (typeof part?.say === 'string' && part.say) lines.push(part.say)
    pictures(part?.shots)
    if (!Array.isArray(part?.steps)) continue
    for (const step of part.steps) {
      if (typeof step?.text !== 'string' || !['say', 'read', 'edit', 'test', 'command'].includes(step.kind)) continue
      const { at, kind, text, note, ok, cut, unsure } = step
      if (kind === 'say') { lines.push(text); continue }
      const state = cut || unsure || ok === undefined ? 'unknown' : ok ? 'ok' : 'failed'
      steps.push({ at, kind, text: note ? note + '：' + text : text, state })
    }
  }
  pictures(row.shots)
  const attached: RoomFile[] = []
  for (const [id, name] of shots) {
    const file = files.get(id)
    if (file) attached.push(file)
    else lines.push('（没能找回图片：' + name + '）')
  }
  return { lines, steps, attached }
}

async function history(dir: string, book: Book, key: string, topic: string, files: Map<string, RoomFile>) {
  const path = join(dir, groupId(key) + '.jsonl')
  const lines = await readFile(path, 'utf8').catch(error => { if (!missing(error)) throw error; return '' })
  const kept = new Map<string, GroupMessage>()
  let broken = 0
  for (const [i, line] of lines.split('\n').entries()) {
    if (!line.trim()) continue
    try {
      const row: GroupMessage & { pictured?: string } = JSON.parse(line)
      if (!row.id || typeof row.id !== 'string' || !Number.isFinite(row.at) || typeof row.text !== 'string' ||
        !['me', 'claude', 'codex', 'antigravity', 'gemini'].includes(row.from) ||
        !['say', 'plan', 'report', 'ask', 'summary', 'note', 'failed', 'stopped', 'status'].includes(row.kind) ||
        [row.tasks, row.results, row.files, row.options].some(list => list !== undefined && !Array.isArray(list)) ||
        row.tasks?.some(t => typeof t?.text !== 'string' || typeof t.from !== 'string') ||
        row.results?.some(r => typeof r?.name !== 'string' || typeof r.target !== 'string') ||
        row.files?.some(f => typeof f?.id !== 'string') || row.options?.some(o => typeof o !== 'string') ||
        row.permit && (typeof row.permit.tool !== 'string' || typeof row.permit.detail !== 'string')) throw new Error('消息不完整')
      // 时间可能相同或倒退。撤回只删这行以前的原话，同号再发是新的一句。
      if (typeof row.withdraws === 'string') kept.delete(row.withdraws)
      else if (typeof row.pictured === 'string') {
        // 旧版在回答写完以后才截图，另加一行指向原回答。
        const answer = kept.get(row.pictured)
        if (answer && Array.isArray(row.shots)) answer.shots = row.shots
      } else kept.set(row.id, row)
    } catch (error) { broken++; skipped(path + ':' + (i + 1), error) }
  }
  const answers = new Map<string, string>()
  for (const row of kept.values()) if (row.from === 'me' && row.answer) answers.set(row.answer, row.text)
  const rows = [...kept.values()].sort((a, b) => a.at - b.at)
  let notice = ''
  for (const [index, row] of rows.entries()) {
    const { at, from, kind, permit } = row
    if (kind === 'ask' && permit) {
      const marker = '它说是为了：'
      const start = row.text.indexOf(marker)
      if (start >= 0) {
        permit.detail = withDescription(permit.detail, row.text.slice(start + marker.length))
        row.text = row.text.slice(0, start)
      }
    }
    const id = book.rows.has(row.id) ? randomUUID() : row.id
    const text = body(row, book.room.members)
    if (from === 'me') {
      const attached = (row.files ?? []).flatMap(f => files.get(f.id) ?? [])
      const lost = (row.files ?? []).filter(f => !files.has(f.id)).map(f => f.name).join('、')
      book.add(topic, { type: 'post', id, at, text: lost ? [text, `（附件在旧版里就已经不见了：${lost}）`].filter(Boolean).join('\n') : text, ...attached.length && { files: attached }, ...row.tap === 'phone' && { phone: true } }, [])
      continue
    }
    // 监控台报进度后紧接的回答一起显示，保留进度原文。
    const next = rows[index + 1]
    if (kind === 'status' && !row.decided && !row.work && !row.shots?.length && next?.from === from && next.kind === 'say') {
      notice = '监控台：' + text + '\n\n'
      continue
    }
    const member = kind === 'status' ? '监控台' : speaker(book.room.members, from, row.post)
    const state = kind === 'failed' || kind === 'stopped' ? kind : 'done'
    const { lines, steps, attached } = pastWork(row, files)
    const turn: RoomTurn = { type: 'turn', id, at, text: notice + [...lines, text].filter(Boolean).join('\n\n'), member, agent: from,
      state, steps: steps.slice(-5), stepCount: steps.length, ...attached.length && { files: attached } }
    notice = ''
    if (kind === 'ask') {
      const asked: RoomAsked = { id, at, kind: permit ? 'permit' : 'question', text: row.text,
        options: row.options ?? (permit ? [...permitOptions] : []), ...permit && { detail: permit.detail } }
      const answer = answers.get(row.id)
      if (answer !== undefined) asked.answer = answer
      turn.asked = [asked]
    }
    const saved = book.add(topic, turn)
    if (steps.length) saved.steps = Object.fromEntries(steps.entries())
  }
  if (broken) {
    const message = `旧记录中有 ${broken} 行读不出来，已跳过。`
    const last = book.history(topic).at(-1)?.entry
    if (last?.type === 'turn') last.text += '\n\n' + message
    else book.add(topic, { type: 'turn', id: randomUUID(), at: last?.at ?? 0, member: '监控台',
      agent: 'claude', text: message, state: 'done', steps: [], stepCount: 0 })
  }
  return rows.findLast(row => row.kind === 'plan' && row.goal)?.goal
}

function restoreDrafts(book: Book, attachments: Map<string, Map<string, RoomFile>>, saved: Awaited<ReturnType<DraftStore['read']>>) {
  const topics = new Map([...attachments.keys()].map((key, i) => [key, book.room.threads[i]!]))
  const copied = new Set<string>(), sent = new Set<string>()
  for (const { entry } of book.rows.values()) {
    if (entry.type !== 'handoff') for (const file of entry.files ?? []) sent.add(file.id)
  }
  const add = (key: string, root: string, text: string, refs: (string | RoomFile)[], id?: string) => {
    const target = topics.has(key) ? key : root, topic = topics.get(target)
    if (!topic || id && book.rows.has(id)) return
    const files = attachments.get(target)!, lost: string[] = []
    const draft = topic.draft ?? { text: '' }
    if (id && copied.has(id)) text = ''
    for (const ref of refs) {
      // 旧输入框只记文件名，同一话题有同名文件时不能猜是哪一份。信件有确切编号。
      let file: RoomFile | undefined
      if (typeof ref === 'string') {
        const matches = [...files.values()].filter(f => f.name === ref && !sent.has(f.id))
        if (matches.length === 1) file = matches[0]
      } else file = files.get(ref.id)
      if (!file) lost.push(typeof ref === 'string' ? ref : ref.name)
      else if (!draft.files?.some(f => f.id === file.id)) (draft.files ??= []).push(file)
    }
    if (text && id) copied.add(id)
    if (lost.length) text = [text, '（没能找回附件：' + lost.join('、') + '）'].filter(Boolean).join('\n')
    if (text) draft.text = [draft.text, text].filter(Boolean).join('\n\n')
    if (draft.text || draft.files?.length) topic.draft = draft
  }
  for (const key of topics.keys()) {
    if (saved.broken.some(row => row.id === draftId(`say:${key}`))) skipped('say:' + key, '草稿读不出来')
    const draft = saved.drafts.find(row => row.place === 'say:' + key)?.value as SavedDraft | undefined
    if (!draft) continue
    const target = draft.aim?.key ?? key
    const letter = draft.letter && saved.letters.find(l => l.id === draft.letter && l.key === target)
    const names = draft.files.filter(name => !letter || !letter.files?.some(f => f.name === name))
    add(target, key, draft.text, names, draft.letter)
  }
  for (const letter of saved.letters) if (topics.has(letter.root)) add(letter.key, letter.root, letter.text, letter.files ?? [], letter.id)
}

/** 交回这次没搬成的群名。旧记录一直留着，下次打开再搬。 */
export async function migrate(root: string): Promise<string[]> {
  root = await realpath(root)
  const store = join(root, 'rooms'), marker = join(store, 'migrated.json'), dir = join(root, 'groups')
  if (await lstat(marker).catch(error => { if (!missing(error)) throw error })) return []
  const index = await readIndex(root, skipped).catch(error => skipped(dir, error))
  if (!index) return ['旧群']
  const cases = new Map<string, CommitteeCase>()
  const committee = join(root, 'committee')
  const folders = await readdir(committee, { withFileTypes: true }).catch(error => {
    if (missing(error)) return []
    skipped(committee, error)
  })
  if (!folders) return ['旧群']
  for (const entry of folders) {
    if (!entry.isDirectory() || entry.name === 'drafts') continue
    const file = join(root, 'committee', entry.name, 'case.json')
    try {
      const item: CommitteeCase = JSON.parse(await readFile(file, 'utf8'))
      const a = item.approved as (CommitteeCase['approved'] & { key?: string })
      if (!a?.key || !a.key.startsWith('dir:')) continue
      if (item.id !== entry.name || typeof a.name !== 'string' || a.key !== 'dir:' + a.dir) throw new Error('立项记录不完整')
      const bots = distinctNames(projectBots(item))
      if (item.proposal) charter({ ...item.proposal, bots: [...bots] }, projectMembers(bots))
      cases.set(a.key, item)
      index[a.key] ??= { dir: a.dir, added: a.name }
    } catch (error) {
      skipped(file, error)
      if (!missing(error) && (error as NodeJS.ErrnoException).code) return ['旧群']
    }
  }
  const saved = await new DraftStore(root).read().catch(error => skipped(join(root, 'drafts'), error))
  if (!saved) return ['旧群']
  const config = join(root, 'phone.json')
  let phone: unknown
  try { phone = JSON.parse(await readFile(config, 'utf8')) }
  catch (error) {
    if (!missing(error) && !(error instanceof SyntaxError)) { skipped(config, error); return ['旧群'] }
  }
  const projects = record(phone) && Array.isArray(phone.projects) ? phone.projects : []
  const dirs = projects.flatMap(p => record(p) && typeof p.dir === 'string' ? [p.dir] : [])
  const registered = new Set<string>()
  for (const dir of dirs) {
    const path = await realpath(dir).catch(() => undefined)
    if (path) registered.add(projectPath(path))
  }
  // 还有别的群要重试时，已搬过的群即使被删除也不能搬回来。
  const progress = join(store, 'moved.json')
  const moved = new Set<string>(JSON.parse(await readFile(progress, 'utf8').catch(error => {
    if (!missing(error)) throw error
    return '[]'
  })))
  const temp = join(store, '.migrating')
  const entries = Object.entries(index)
  for (const [, info] of entries) {
    if (info.thing?.parent.startsWith('dir:')) index[info.thing.parent] ??= { dir: info.thing.parent.slice(4) }
  }
  const left: string[] = []
  for (const [old, info] of Object.entries(index)) {
    if (info.thing || info.removing) continue
    const key = roomKey(old), item = cases.get(old)
    try {
      if (moved.has(key)) continue
      if (await lstat(join(store, key)).catch(error => { if (!missing(error)) throw error })) {
        moved.add(key)
        continue
      }
      const path = await realpath(info.dir).catch(error => { if (!missing(error)) throw error })
      const members = await membersOf(join(dir, groupId(old) + '.roles.json'), info.models, item)
      const lead = members.find(m => m.kind === 'lead') ?? members[0]!
      const book = Book.create(temp, { key, name: info.added ?? item?.approved?.name ?? basename(info.dir), dir: path ?? info.dir,
        members, reply: { mode: 'member', name: lead.name }, phone: !!path && registered.has(projectPath(path)), access: 'ask',
        threads: [], ...item && { caseId: item.id } })
      book.data.readOnly = [...new Set(members.filter(m => m.readOnly).map(m => m.kind))]
      book.data.old = {}
      if (item?.proposal) book.data.charter = charter({ ...item.proposal, bots: [...distinctNames(projectBots(item))] }, members)
      await rm(book.path, { recursive: true, force: true })
      const topics: [string, GroupEntry][] = [[old, info], ...entries.filter(([, e]) => e.thing?.parent === old)]
      const attachments = new Map<string, Map<string, RoomFile>>()
      for (const [source, { thing }] of topics) {
        const topic = thread(thing?.openedAt ?? 0, thing?.title ?? '主群')
        if (thing) topic.id = source
        book.room.threads.push(topic)
        const files = await filesOf(join(dir, 'files', groupId(source)), book)
        attachments.set(source, files)
        const start = book.data.sequence
        const goal = await history(dir, book, source, topic.id, files)
        book.data.old[topic.id] = book.data.sequence === start ? 0 : book.data.sequence
        // 旧版另开的事先用原话起名，有分工后才换成目标。
        if (thing && thing.title !== goal) topic.auto = true
      }
      restoreDrafts(book, attachments, saved)
      const all = [...book.rows.values()].sort((a, b) => a.entry.at - b.entry.at)
      for (const row of all) if (row.entry.type !== 'handoff') book.latest(row.thread, row.entry, row.entry.at)
      for (const t of book.room.threads) t.unread = false
      await book.save()
      const check = await readRoom(temp, key)
      if (check.rows.size !== book.rows.size || check.data.files.length !== book.data.files.length) throw new Error('搬好的消息或附件数量不对')
      await rename(book.path, join(store, key))
      moved.add(key)
    } catch (error) {
      left.push(info.added ?? basename(info.dir))
      console.error('旧群没搬完，下次打开再试', old, error)
    }
  }
  await rm(temp, { recursive: true, force: true })
  if (left.length) await putRecord(progress, [...moved])
  else {
    await putRecord(marker, { version: 1 })
    await rm(progress, { force: true })
  }
  return left
}
