import { expect, it } from 'vitest'
import { hideSecrets } from '../../src/main/doing.ts'

const H = '[已隐藏]'
it('汇报里的密码、密钥只遮掉值，前后的话一字不动', () => {
  for (const [raw, shown] of [
    ['后台密码是 abc123，登录后就能看。', `后台密码是 ${H}，登录后就能看。`],
    ['后台密码是 sunshine。', `后台密码是 ${H}。`],
    ['管理员密码已改成 Qwer!234。首页也改好了。', `管理员密码已改成 ${H}。首页也改好了。`],
    ['密码：abc123。另外首页改好了', `密码：${H}。另外首页改好了`],
    ['**密码**：`abc123`', `**密码**：\`${H}\``],
    ['密码「hunter」不变', `密码「${H}」不变`],
    // 名字后面带着括号说明的。
    ['API 密钥（临时）：DemoOnly12345', `API 密钥（临时）：${H}`],
    ['后台密码(新的): sunshine', `后台密码(新的): ${H}`],
    ['密码（测试环境）是 abc123。', `密码（测试环境）是 ${H}。`],
    ['**令牌【只读】**：`芝麻开门`', `**令牌【只读】**：\`${H}\``],
    ['密码（abc123）：xyz789', `密码（${H}）：${H}`],
    ['密码（必填）：至少 8 位', '密码（必填）：至少 8 位'],
    ['申请密钥（要用户本人办）：没有它就不能上线', '申请密钥（要用户本人办）：没有它就不能上线'],
    ['账号 admin / 密码 abc123', `账号 admin / 密码 ${H}`],
    ['密码：\n```\nabc123\n```\n完', `密码：\n\`\`\`\n${H}\n\`\`\`\n完`],
    ['验证码是 482913', `验证码是 ${H}`],
    ['the password is hunter2.', `the password is ${H}.`],
    ['The password is sunshine. Done', `The password is ${H}. Done`],
    ['password set to Sunshine', `password set to ${H}`],
    ['登录密码设置为 sunshine', `登录密码设置为 ${H}`],
    ['密码重置为 sunshine。', `密码重置为 ${H}。`],
    ['新密码改成了 abc123', `新密码改成了 ${H}`],
    ['登录密码设置为 芝麻开门', `登录密码设置为 ${H}`],
    ['新密码改成了芝麻开门，记着', `新密码改成了${H}，记着`],
    ['密码：春天abc123', `密码：${H}`],
    ['密码是「芝麻开门」', `密码是「${H}」`],
    ['the password is spring', `the password is ${H}`],
    ['the password is king.', `the password is ${H}.`],
    ['the password is required2026', `the password is ${H}`],
    ['| 账号 | 密码 |\n|---|---|\n| admin | sunshine（请保密） |\n| 乙 | 芝麻开门（已改） |\n| 丙 | 必填，8-20 位 |', `| 账号 | 密码 |\n|---|---|\n| admin | ${H} |\n| 乙 | ${H} |\n| 丙 | 必填，8-20 位 |`],
    ['| 项 | 值 |\n|---|---|\n| 登录密码 | 芝麻开门 |\n| 后台口令 | sunshine（请保密） |\n| 密码 | 登录时要填 |', `| 项 | 值 |\n|---|---|\n| 登录密码 | ${H} |\n| 后台口令 | ${H} |\n| 密码 | 登录时要填 |`],
    ['管理员密码修改为 test123。', `管理员密码修改为 ${H}。`],
    ['密码变更为 sunshine', `密码变更为 ${H}`],
    ['密码调整成芝麻开门了', `密码调整成${H}`],
    ['登录密码设置为 `芝麻开门`', `登录密码设置为 \`${H}\``],
    ['密码是“你好 世界”，记着', `密码是“${H}”，记着`],
    ['「密码」是「芝麻开门」', `「密码」是「${H}」`],
    ['「密码」：芝麻开门', `「密码」：${H}`],
    ['`密码`：`hunter`', `\`密码\`：\`${H}\``],
    ['{"密码": "芝麻 开门"}', `{"密码": "${H}"}`],
    ['{"password": "芝麻开门", "名字": "甲"}', `{"password": "${H}", "名字": "甲"}`],
    ['后台密码是内容!2026。', `后台密码是${H}。`],
    ['| 项 | 值 |\n|---|---|\n| 密码 | 内容,2026 |', `| 项 | 值 |\n|---|---|\n| 密码 | ${H} |`],
    ['密码：信息,开心9', `密码：${H},开心9`],
    ['密码是「信息!保密#1」', `密码是「${H}」`],
    ['后台密码是每天开心123', `后台密码是${H}`],
    ['新密码改成了每天开心888', `新密码改成了${H}`],
    ['密码是「信息保密789」', `密码是「${H}」`],
    ['| 账号 | 密码 |\n|---|---|\n| 甲 | 每天开心123 |', `| 账号 | 密码 |\n|---|---|\n| 甲 | ${H} |`],
    ['密码《我爱北京》', `密码《${H}》`],
    ['the password is 芝麻开门', `the password is ${H}`],
    ['password was changed to 芝麻开门。', `password was changed to ${H}。`],
    ['password：芝麻开门', `password：${H}`],
    ['| 账号 | 密码 |\n|---|---|\n甲 | hunter22', `| 账号 | 密码 |\n|---|---|\n甲 | ${H}`],
    ['账号 | 密码 | 说明\n---|---|---\n| 甲 | 芝麻开门 | 首页 |', `账号 | 密码 | 说明\n---|---|---\n| 甲 | ${H} | 首页 |`],
    ['| 命令 | 密码 |\n|---|---|\n| a \\| b | sunshine |', `| 命令 | 密码 |\n|---|---|\n| a \\| b | ${H} |`],
    ['| 账号 | 密码 |\n|---|---|\n| 甲 | ab | cd |', `| 账号 | 密码 |\n|---|---|\n| 甲 | ${H} | ${H} |`],
    ['密码更新为-Blue2026', `密码更新为${H}`],
    ['the password is -Blue2026', `the password is ${H}`],
    ['| 账号 | 密码 |\n|---|---|\n| admin | 芝麻开门 |\n| 乙 | 至少 8 位 |', `| 账号 | 密码 |\n|---|---|\n| admin | ${H} |\n| 乙 | 至少 8 位 |`],
    ['| 项 | 值 |\n|---|---|\n| 登录密码 | sunshine |\n| 密码 | 必填 |', `| 项 | 值 |\n|---|---|\n| 登录密码 | ${H} |\n| 密码 | 必填 |`],
    ['PASSWORD="春天 abc123"', `PASSWORD="${H}"`],
    ['abc123 是后台密码', `${H} 是后台密码`],
    ['令牌 = tok_9f8e7d6c', `令牌 = ${H}`],
    ['curl -u admin:abc123 http://localhost:5173/', `curl -u ${H} http://localhost:5173/`],
    ['| 账号 | 密码 |\n|---|---|\n| admin | abc123 |\n\n| 页面 | 说明 |', `| 账号 | 密码 |\n|---|---|\n| admin | ${H} |\n\n| 页面 | 说明 |`],
  ] as const) {
    expect(hideSecrets(raw), raw).toBe(shown)
    expect(hideSecrets(shown), '再遮一遍不变').toBe(shown)
  }
  const key = 'sk-' + 'a1b2c3d4e5f6g7h8', link = 'postgres://root:abc123@db/x'
  expect(hideSecrets(`用的是 ${key} 和 ${link}`)).not.toMatch(/a1b2|abc123/u)
})

it('很长的内容也马上遮完', () => {
  const start = performance.now()
  for (const text of ['密码' + '*'.repeat(100_000), '密码：'.repeat(30_000), 'mysql '.repeat(3000), '密码改成' + '春天'.repeat(30_000), '| 密码 |\n|---|\n| ' + '没有'.repeat(30_000) + '甲 |', '| 密码 |\n|---|\n' + ('| ' + '没有'.repeat(18) + '甲 |\n').repeat(200)]) hideSecrets(text)
  expect(performance.now() - start).toBeLessThan(2000)
})

it('只是提到密码的、网址、路径、编号和用量照原样', () => {
  for (const text of ['密码「显示」按钮改好了', '密码改为每日轮换', '密码改为每周轮换', '密码改为每30天轮换', '密码改为「每周自动轮换」', '| 项 | 密码 |\n|---|---|\n| 说明 | 每月更换 |', '要不要把密码改成定期更换？', '密码是敏感信息', '密码改成短信登录', '密钥改成环境变量读取', '「密码」改为「每月轮换」', '点「密码」和「登录」都没反应', '点"密码"和"登录"都没反应', '点“密码”和“登录”', '"密码"栏旁边加"显示"', '「密码」是「必填」', '「密码」改成「必填」了', '密码是「必填」', '密码「加密保存」', '密码修改为至少 8 位', '密码修改页面改好了', 'password was reset by admin', '| 密码 | 说明 |\n|---|---|\n必填 | 登录时要填',
    'The password is required.', 'The password is mandatory.', '密码设置为 8 位以上', '密码设置页改好了', '密码改成加密保存了', '密码是用户自己设的', '密码：见下面', 'the password was changed', '密码框改成点一下才显示', '| password | string |', 'password is not set', 'the password was changed yesterday', 'The password is hashed with bcrypt', '密码是必填项，忘记密码也能点。', '密码：至少 8 位，要有数字', '密码：8-20 位', '密码是 6 位数字', '密码用 bcrypt 加密，密码用 sha256 存', '「忘记密码」按钮改成蓝色',
    '打开 http://localhost:5173/login 看', '改了 src/pages/login.tsx 和 /w/价目表.html', '提交 4a2136bd1f0c9e7d8a6b5c4d3e2f1a0b9c8d7e6f', 'Token 用量：12000，token：12000', '快捷键 key：Enter', '电话 13800000000 放在页脚']) expect(hideSecrets(text), text).toBe(text)
})
