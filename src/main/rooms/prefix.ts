import { hash } from 'node:crypto'
import { postOf, reviewerFor, reviewRule } from '../../shared/room-posts.ts'
import type { ItemState } from '../../shared/rooms.ts'
import type { Book, Seat } from './store.ts'

// 只给英文状态名时，岗位会把 need 当成「需要做」，用户那边就多出不用他管的「等你」。新增状态要在这里写明意思。
const meanings: Record<ItemState, string> = {
  need: '只在要用户决定或动手时用', work: '在做', wait: '等前一步', plan: '没开始', hold: '搁置', done: '做完', dropped: '取消',
}

const instructions = [
  '给用户看的回答先用一句话说结论，再分点写，只有几项并列对比时才用表格，小标题用 ##，不写寒暄和过程，不用表情符号，路径和命令只在用户需要时写。',
  '要请别人接着做，在结论里写 @名字。用过工具时，只看最后一次用工具之后的点名。有先后顺序时只 @ 下一位，只是提到别人时不加 @。比如「@小李 请补上说明，做完请小王核对」。',
  '改项目里的文件用自带的改文件工具，不用命令改。只有要改代码又可能和别人撞上时，才另开工作树。',
  '需要记事项或问用户时，在回答末尾单独写以下代码块。事项可只写 add 或 set，负责人写岗位名或 me（用户），状态可选 ' +
    Object.entries(meanings).map(([state, meaning]) => state + meaning).join('、') + '，标错的用 set 改正。',
  '```事项', '{"add":[{"title":"标题","detail":"说明","state":"need","owner":"me"}],"set":[{"id":"事项编号","state":"work","owner":"岗位名"}]}', '```',
  '```提问', '{"text":"问题","options":["选项一","选项二"]}', '```',
].join('\n')

export function prefix(book: Book, seat: Seat) {
  const { room, charter, items } = book.data
  // 岗位可能改过名或换过助手，按群里现有的名字交接，避免照着旧章程点错人。
  const reviews = room.members.filter(m => m.kind === 'backend').map(writer => {
    const reviewer = reviewerFor(writer, room.members)
    return writer.name + '写完后' + (reviewer ? '请「' + reviewer.name + '」审。' : '请用户安排另一家把关。')
  })
  const fixed = [instructions, '群名：' + room.name, '你的岗位：' + seat.member,
    ...room.members.map(m => m.name + '：' + (m.duty || postOf(m)?.duty || '协作')), ...charter ? [charter] : [],
    ...reviews.length ? ['审查以本群当前分工为准。' + reviewRule, ...reviews] : []].join('\n')
  const list = items.filter(i => i.state !== 'done' && i.state !== 'dropped').slice(-30)
    .map(i => [i.id, i.title, i.state, i.owner].join(' | ')).join('\n')
  const delivered = { fixed: hash('sha256', fixed), items: hash('sha256', list) }
  const previous = seat.session && seat.past === undefined ? seat.delivered : undefined
  const header = previous?.fixed === delivered.fixed ? '' : fixed
  // 清单变空也要告诉岗位，免得继续照旧清单做。
  const tasks = previous?.items === delivered.items ? '' : list ? '\n本群未完成事项（编号 | 标题 | 状态 | 负责人）\n' + list
    : previous ? '\n本群未完成事项：无' : ''
  return { header, tasks, delivered }
}
