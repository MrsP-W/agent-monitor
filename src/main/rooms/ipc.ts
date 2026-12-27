import { isAbsolute } from 'node:path'
import { types } from 'node:util'
import { maxGroupFileBytes, maxGroupFiles, maxGroupText } from '../../shared/dispatch.ts'
import { itemStates, type RoomDraft, type RoomMember, type RoomSend, type RoomsBridge } from '../../shared/rooms.ts'
import { uuid } from '../chat-cli.ts'
import { record } from '../committee-proposal.ts'

const fields = (value: object, ...allowed: string[]) => Object.keys(value).every(k => allowed.includes(k))
const text = (s: unknown, max = maxGroupText): s is string => typeof s === 'string' && s.length <= max && !s.includes('\0')
const name = (s: unknown): s is string => text(s, 80) && !!s.trim()
const id = (s: unknown): s is string => text(s, 256) && !!s && !s.includes('/')
const optionalId = (s: unknown) => s === undefined || id(s)
const list = (a: unknown, max: number, valid: (item: unknown) => boolean): a is unknown[] =>
  Array.isArray(a) && a.length <= max && [...a].every(item => valid(item))
const agent = (value: unknown) => ['claude', 'codex', 'antigravity', 'gemini'].some(a => a === value)
const access = (value: unknown) => value === 'ask' || value === 'edits' || value === 'all'
const recipient = (value: unknown) => list(value, 2, text) && name(value[0]) && agent(value[1])
const member = (m: unknown): m is RoomMember => record(m) && fields(m, 'name', 'kind', 'agent', 'model', 'effort', 'duty', 'readOnly') &&
  (m.readOnly === undefined || m.readOnly === true) &&
  name(m.name) && ['lead', 'ui', 'backend', 'review', 'copy', 'test', 'research', 'other'].some(k => k === m.kind) &&
  agent(m.agent) &&
  [m.model, m.effort].every(v => v === undefined || text(v, 80) && /^(?:[\w][\w.-]*)?$/u.test(v)) &&
  (m.duty === undefined || text(m.duty))
const reply = (r: unknown) => record(r) && (r.mode === 'member' ? fields(r, 'mode', 'name') && name(r.name)
  : fields(r, 'mode') && (r.mode === 'mentions' || r.mode === 'all'))
function draft(d: unknown, partial: boolean): d is RoomDraft {
  return record(d) && fields(d, 'name', 'dir', 'access', 'phone', 'members', 'reply') &&
    (partial && !('name' in d) || text(d.name, 40) && !!d.name.trim()) &&
    (partial && !('dir' in d) || text(d.dir, 4096) && isAbsolute(d.dir)) &&
    (partial && !('access' in d) || access(d.access)) &&
    (partial && !('phone' in d) || typeof d.phone === 'boolean') &&
    (partial && !('members' in d) || list(d.members, 32, member)) &&
    (partial && !('reply' in d) || reply(d.reply))
}
function message(m: unknown): m is RoomSend {
  return record(m) && fields(m, 'key', 'thread', 'id', 'text', 'reply', 'files', 'retry', 'shown') &&
    uuid(m.key) && id(m.thread) && uuid(m.id) && text(m.text) && optionalId(m.reply) && optionalId(m.retry) &&
    record(m.shown) && fields(m.shown, 'to', 'access', 'dir') && list(m.shown.to, 100, recipient) &&
    access(m.shown.access) && text(m.shown.dir, 4096) && isAbsolute(m.shown.dir) &&
    (m.files === undefined || list(m.files, maxGroupFiles, uuid)) && (!!m.text.trim() || Array.isArray(m.files) && m.files.length > 0)
}

const failed = { state: 'failed' }
export function roomCall(rooms: RoomsBridge | undefined, action: string, args: unknown[]) {
  const [key, a, b, c] = args, n = args.length
  const one = n === 1, two = n === 2, three = n === 3
  switch (action) {
    case 'room-list': return rooms && !n ? rooms.list() : null
    case 'room-models': return rooms && !n ? rooms.models() : null
    case 'room-pick-folder': return rooms && !n ? rooms.pickFolder() : null
    case 'room-create': return rooms && one && draft(key, false) ? rooms.create(key) : failed
    case 'room-update': return rooms && two && uuid(key) && draft(a, true) ? rooms.update(key, a) : failed
    case 'room-remove': return !!rooms && one && uuid(key) && rooms.remove(key)
    case 'room-read': return rooms && (two || three || n === 4) && uuid(key) && id(a) && optionalId(b) && optionalId(c)
      ? rooms.read(key, a, b as string | undefined, c as string | undefined) : null
    case 'room-changed-files': return rooms && two && uuid(key) && uuid(a) ? rooms.changedFiles(key, a) : null
    case 'room-preview-undo': return rooms && two && uuid(key) && uuid(a) ? rooms.previewUndo(key, a) : null
    case 'room-undo': return rooms && three && uuid(key) && uuid(a) && uuid(b) ? rooms.undo(key, a, b) : null
    case 'room-steps': return rooms && two && uuid(key) && id(a) ? rooms.steps(key, a) : []
    case 'room-find': return rooms && three && uuid(key) && id(a) && text(b) && b.trim() ? rooms.find(key, a, b) : []
    case 'room-seen': return rooms && two && uuid(key) && id(a) ? rooms.seen(key, a) : null
    case 'room-send': return rooms && one && message(key) ? rooms.send(key) : failed
    case 'room-stop': return !!rooms && (two || three) && uuid(key) && id(a) && optionalId(b) && rooms.stop(key, a, b as string | undefined)
    case 'room-answer': return !!rooms && three && uuid(key) && uuid(a) && text(b) && rooms.answer(key, a, b)
    case 'room-compact': return !!rooms && two && uuid(key) && id(a) && rooms.compact(key, a)
    case 'room-new-thread': return rooms && one && uuid(key) ? rooms.newThread(key) : null
    case 'room-rename-thread': return !!rooms && three && uuid(key) && id(a) && text(b, 40) && rooms.renameThread(key, a, b)
    case 'room-close-thread': return !!rooms && n === 4 && uuid(key) && id(a) && typeof b === 'boolean' && typeof c === 'boolean' && rooms.closeThread(key, a, b, c)
    case 'room-items': return rooms && one && uuid(key) ? rooms.items(key) : []
    case 'room-set-item': return !!rooms && three && uuid(key) && uuid(a) && record(b) && fields(b, 'state', 'owner') &&
      (!('state' in b) || itemStates.some(s => s === b.state)) && (!('owner' in b) || name(b.owner)) &&
      rooms.setItem(key, a, b)
    case 'room-comment': return rooms && three && uuid(key) && uuid(a) && record(b) && fields(b, 'id', 'text') && uuid(b.id) && text(b.text)
      ? rooms.comment(key, a, { id: b.id, text: b.text }) : failed
    case 'room-attach': return rooms && two && uuid(key) && record(a) && fields(a, 'name', 'bytes') &&
      text(a.name, 255) && !!a.name && !a.name.includes('/') && types.isUint8Array(a.bytes) && a.bytes.byteLength <= maxGroupFileBytes
      ? rooms.attach(key, { name: a.name, bytes: a.bytes }) : null
    case 'room-preview': return rooms && one && uuid(key) ? rooms.preview(key) : null
    case 'room-open-file': return !!rooms && one && uuid(key) && rooms.openFile(key)
    default: return null
  }
}
