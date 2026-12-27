import { expect, it } from 'vitest'
import { zh } from '../../src/renderer/workbench/locales/workbench.ts'
import { countText, dayText, firstSentence, modelName, spanText, type DispatchText } from '../../src/renderer/workbench/monitor/dispatch-view.ts'

const t: DispatchText = (key, params) => zh[key].replace(/\{(\w+)\}/gu, (_, name) => String(params?.[name]))
const now = new Date(2026, 11, 17, 15).getTime()
const min = 60_000

it.each([
  ['把 a!=b 改成 a===b。再测', '把 a!=b 改成 a===b。'], ['打开 example.com/list?page=2 看看；再说', '打开 example.com/list?page=2 看看；'], ['foo?.bar 报错', 'foo?.bar 报错'],
  ['「保留？」这个按钮改成「留下」', '「保留？」这个按钮改成「留下」'], ['Use v1.2. Then test', 'Use v1.2.'],
])('第一句不断在半截：%s', (text, first) => {
  expect(firstSentence(text)).toBe(first)
})

it.each([
  '改 user_name 字段', '改 src/main/foo_bar.ts 的开头', 'npm run test_unit', '改 __init__.py 的开头', '改 src/_parts_/a.ts 的开头', '删 src/*.ts、tests/*.ts', '看 src/**/*.ts、tests/**/*.ts', '删 *.log、*.tmp 两种', '算 2*3*4 和 2**3、4**5', '传 *args 和 **kwargs', '改 _layout.tsx、_app.tsx 两页',
])('文件名、路径、命令里的下划线和星号不是记号，原样留着：%s', text => {
  expect(firstSentence(text)).toBe(text)
})

it.each([
  ['打算先改**结算**这块', '打算先改结算这块'], ['**目标：**API 先通', '目标：API 先通'], ['跑 `npm run test_unit` 看看', '跑 npm run test_unit 看看'], ['改 `__init__` 和 `**` 两处', '改 __init__ 和 ** 两处'],
  ['~~旧的~~ 不要了', '旧的 不要了'], ['先看 _样子_，再看 *深色*。', '先看 样子，再看 深色。'], ['***都要***，**改 `foo_bar`**', '都要，改 foo_bar'], ['**改 user_name** 字段', '改 user_name 字段'],
  ['```ts\nconst a_b = 1', 'ts'], ['***\n改 user_name', '改 user_name'],
])('成对包着字的记号去掉：%s', (text, first) => {
  expect(firstSentence(text)).toBe(first)
})

it('原话取第一句，去掉标题和粗体记号', () => {
  expect(firstSentence('## 打算先改 **结算**。然后再测\n第二行')).toBe('打算先改 结算。')
})

it('模型编号写成好认的名字', () => {
  expect(['gpt-6.3-astra', 'gemini-4-neon-high', 'claude-opus-5-5-high', ''].map(modelName)).toEqual(['GPT-6.3 Astra', 'Gemini 4 Neon', 'Claude Opus 5.5', ''])
})

it('时长写成几分、几小时几分', () => {
  expect([spanText(20_000, t), spanText(41 * min, t), spanText(72 * min, t), spanText(1439 * min, t), spanText(71 * 60 * min, t)]).toEqual(['不到 1 分钟', '41 分钟', '1 小时 12 分钟', '23 小时 59 分钟', '2 天 23 小时'])
})

it('群清单里的时间：今天写几点几分，昨天写「昨天」，更早写日期', () => {
  expect([now - 5 * min, new Date(2026, 11, 17, 0, 1).getTime(), new Date(2026, 11, 16, 23, 59).getTime(), new Date(2026, 11, 15, 23, 59).getTime(), new Date(2026, 11, 8, 12).getTime()].map(at => dayText(at, now, t)))
    .toEqual(['14:55', '00:01', '昨天', '12/15', '12/8'])
})

it('上下文大小：一万以上写几点几万，整数万不带小数', () => {
  expect([0, 8_200, 9_999, 10_000, 21_000, 149_960, 150_000, 363_400, 1_000_000].map(countText)).toEqual(['0', '8200', '9999', '1万', '2.1万', '15万', '15万', '36.3万', '100万'])
})
