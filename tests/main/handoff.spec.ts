import { expect, it } from 'vitest'
import { handoff } from '../../src/main/handoff.ts'

it('长话和背景让位给其他未完事的目标清单', () => {
  const brief = handoff([
    { id: 'a', at: 1, from: 'me', kind: 'say', text: '查首页' },
    { id: 'b', at: 2, from: 'me', kind: 'say', text: '查登录', task: 'new' },
    { id: 'c', at: 3, from: 'me', kind: 'say', text: '查报表', task: 'new' },
    { id: 'd', at: 4, from: 'claude', kind: 'note', text: '背景'.repeat(3000) },
    { id: 'e', at: 5, from: 'me', kind: 'say', text: '导出' + '细节'.repeat(3000), task: 'c' },
  ], { dir: '/项目' })
  expect(Array.from(brief).length).toBeLessThanOrEqual(3000)
  expect(brief).toContain('其他还没做完的事：\n- 查首页\n- 查登录')
  expect(brief).toContain('现在这件事的目标：查报表')
  expect(brief).toContain('总指挥：导出')
  expect(brief).toContain('…（后面略，原文见群记录）')
})

it('总指挥自己点停的，交接时说清是停下、没做完，不说卡住', () => {
  const say = (id: string, from: 'me' | 'codex', kind: 'say' | 'stopped' | 'failed', text: string, more = {}) => ({ id, at: Number(id), from, kind, text, ...more })
  const text = (more = {}, kind: 'stopped' | 'failed' = 'stopped') => handoff([say('1', 'me', 'say', '改查询'), say('2', 'codex', kind, '停在半路', more)], { dir: '/项目' })
  expect(text({ byMe: true })).toContain('总指挥自己点了停下，不是出错，没做完')
  expect(text({ byMe: true })).not.toContain('卡在')
  expect(text({}, 'failed')).toContain('卡在')
})

it.each([
  ['要不要把 a!=b 改成 a===b？改了更清楚。', '要不要把 a!=b 改成 a===b？'], ['把 example.com/list?page=2 删掉吗？没人用了。', '把 example.com/list?page=2 删掉吗？'],
  ['保留 foo?.bar 这种写法吗？', '保留 foo?.bar 这种写法吗？'], ['「删除？」这个按钮去掉吗？', '「删除？」这个按钮去掉吗？'], ['「先删？还是先留？」这句删掉吗？都行。', '「先删？还是先留？」这句删掉吗？'],
])('交接里同意过什么写完整，不断在半截：%s', (text, question) => {
  const brief = handoff([
    { id: 'a', at: 1, from: 'me', kind: 'say', text: '改查询' }, { id: 'b', at: 2, from: 'claude', kind: 'ask', text, options: ['可以'] },
    { id: 'c', at: 3, from: 'me', kind: 'say', text: '可以', answer: 'b' },
  ], { dir: '/项目' })
  expect(brief).toContain('拍板：' + question + ' → 可以\n')
})
