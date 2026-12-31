import { credentialRanges, credentialValues, jwtTokens } from './explain-sensitive.ts'

const quotes = '"\'`“”‘’「」『』《》'

/** 写明了是密码的值，开头可以是横线这类符号。 */
const lead = String.raw`[-./?=]{0,2}`
/** 「password is required」这类说的是要求和状态，不是值。 */
const notValue = String.raw`(?!(?:now|set|reset|not|no|too|the|an?|in|on|at|to|as|by|for|from|only|also|still|always|never|required|mandatory|necessary|needed|optional|missing|empty|blank|null|undefined|wrong|invalid|valid|incorrect|correct|weak|strong|short|long|safe|unsafe|unchanged|same|different|default|visible|hidden|plain|plaintext|ok|okay|good|bad|fine|kept|sent|here|there|shown|read|written|unknown|unset|case|part|what|where|when|true|false|(?:hash|encrypt|mask|redact|expir|rotat|salt|shar|provid|configur|disabl|enabl|expect|us|check|validat|verifi|remov|delet|add|clear|leak|expos|limit|typ|enter|display|handl|trimm|stor|sav|chang|updat|generat|creat|confirm|reject|accept|protect|manag)ed|resetting|being|using|working|failing|pending|loading|showing)(?=$|[\s.,;:!?，。；：！？、）)]))`
const named = String.raw`(?:密码|口令|密钥|私钥|令牌|授权码|访问码|验证码|(?<![a-z\d])(?:password|passwd|passphrase|(?:api|access|private|secret)[ _-]?key)(?![a-z\d_]))`
/** explain-sensitive 认不出的命令写法：密码跟在短参数后面。 */
const flags = [
  // curl -u 名字:密码。用户编号、网址和 date -u +%H:%M 不算。
  /(?<![\w-])(?:-[a-z]*u|--(?:proxy-)?user)(?:\s+|=)?["']?(?!\d+:\d+(?!\S)|[a-z][a-z\d+.-]*:\/\/)[^\s"':)+][^\s"':]*:[^\s"']/iu,
  /(?<![\w-])(?:(?:mysql|mariadb)[\w-]*|mongo\w*|sshpass|7za?|login)\s(?:.{0,2000}?\s)?-p\s*["']?[^\s"'-]/u,
  /(?<![\w-])(?:redis-cli\s(?:.{0,2000}?\s)?-a|(?:un)?zip\s(?:.{0,2000}?\s)?-P)\s*["']?[^\s"'-]/u,
  /(?<![\w-])-p["']?(?=\S*[a-z])(?=\S*\d)(?!\d+:\d+)\S{4,}/u,
]
/** 整句都是说明词才算说明：每日轮换、敏感信息。值里只是带着「每天」「信息」的照样遮；英文标点后面紧跟着别的字的，可能是密码没完，也照样遮。 */
const told = String.raw`(?:每(?:\d{1,3}|[一二两三半])?个?[日天周月季年次]|定期|自动|轮换|轮流|更换|更新|敏感|机密|保密|信息|内容|环境变量|配置文件|短信|邮件|邮箱|扫码|指纹|读取|登录|验证|方式|的)+(?:了|一次)?(?=$|[。，；、！？）（」』》”’]|\s(?![\x21-\x7e])|[,;!?)("'${'`'}|]+(?:$|[\s。，；、！？）（」』》”’]))`

export const hidden = '[已隐藏]'
/** 密码这类词和它的值之间会夹着的字。换行只认冒号后面那一个，可以带着列表符号或代码框。 */
const joint = String.raw`(?:[ \t*_|:：=（(就是为叫用的修改变调整更换设置定更新重填写成输入到了已经也都先暂时统一]|\b(?:is|was|to|now|set|reset|changed|updated)\b)`
const nextLine = String.raw`(?:[:：][*_ \t]*\r?\n(?:[ \t]*${'`'}{3}\w*\r?\n)?[ \t>*+-]*)?`
/** 值是一串英文数字符号。「8-20 位」「6 个字符」这类说的是要求，不是值；加密办法的名字也不是。 */
const secret = String.raw`(?!\d+(?:[ \t]*[-~][ \t]*\d+)?[ \t]*[位个字次条天小分秒])(?!(?:sha|aes|md5|rsa|hmac|pbkdf|bcrypt|argon|scrypt)[\w-]*)[a-z\d!@#$%^&*_+~](?:(?!${'`'})[\x21\x23-\x26\x28-\x7b\x7d\x7e]){2,}`
const chinese = String.raw`(?:密码|口令|密钥|私钥|令牌|授权码|访问码|验证码)`
const remark = String.raw`[ \t]?[（(\[【](?:\[已隐藏\]|[^（）()\[\]【】\n]){1,30}[）)\]】]`
const opening = String.raw`["'${'`'}“‘「『《]`
/** 中文写的值：到标点、空格或行尾为止。写着要求、状态和界面的说明不算。 */
const hanWord = String.raw`(?![否不空错对什怎哪何谁你我他她用由从在有没跟和同这那给放存写另先后上下见已未无太很可需要]|[\p{Script=Han}]{0,24}(?:加密|哈希|明文|密文|隐藏|显示|可见|必填|选填|可选|必须|必要|至少|最多|不少于|不超过|自动|手动|随机|输入|点击|点一下|字符|数字|字母|[一二两三四五六七八九十]位|验证|登录|注册|找回|忘记|按钮|用户|默认|统一|单独|强度|长度|规则|过期|有效))[\p{Script=Han}][\p{Script=Han}\w!@#$%^&*+-]{1,29}(?=$|[\s。，,；;！!？?、）)(（」』》”’"'${'`'}|])`
const hanValue = `(?!${told})${hanWord}`
const hasLabel = new RegExp(`${named}|passcode|pwd|token|secret|key`, 'iu')
const values = [
  // 密码设置为 芝麻开门、密码是「芝麻开门」、the password is 芝麻开门。
  new RegExp(String.raw`(${named}${joint}{0,12}?(?:[是为叫成:：=]|[改换设定]到|\b(?:is|was|to)\b)了?[ \t*]{0,4}${opening}?)${hanValue}`, 'giu'),
  // 密码是 abc、密码改成了 abc、密码：abc。
  new RegExp(String.raw`(${chinese}${joint}{0,12}(?:[是为叫成:：=]了?)${joint}{0,12}${opening}?)${lead}${secret}`, 'giu'),
  // the password is abc：英文单词也可能就是密码，「is required」这类说明不算。
  new RegExp(String.raw`((?<![a-z\d])(?:password|passwd|passphrase|passcode|pwd)[ \t]+(?:is|was|(?:is[ \t]+)?(?:now|set[ \t]+to|changed[ \t]+to))[ \t]+)${notValue}${lead}${secret}(?<![.,;:!?])`, 'giu'),
  // 密码「abc」。
  new RegExp(String.raw`(${named}${joint}{0,12}${opening}\s*)${secret}`, 'giu'),
  // 密码 abc123：没写「是」，值里要有数字或符号才算。
  new RegExp(String.raw`(${named}${joint}{0,12}${nextLine}${opening}?)(?=[\x21-\x7e]*[\d!@#$%^&*+~])${secret}`, 'giu'),
  new RegExp(String.raw`((?<![a-z\d])(?:token|secret|key|pwd)(?![a-z\d_])${joint}{1,12}${opening}?)(?=[\x21-\x7e]*\d)(?=[\x21-\x7e]*[a-z])(?=[\x21-\x7e]{8})${secret}`, 'giu'),
  // 名字后面带括号说明的：密钥（临时）：abc、密码（新的）是 abc123。
  new RegExp(String.raw`(${named}${remark}[ \t*]{0,4}[:：=]${joint}{0,12}${opening}?)(?:${hanValue}|${notValue}${lead}${secret})`, 'giu'),
  new RegExp(String.raw`(${named}${remark}${joint}{0,12}${nextLine}${opening}?)(?=[\x21-\x7e]*[\d!@#$%^&*+~])${secret}`, 'giu'),
]
/** abc123 是密码。 */
const before = new RegExp(String.raw`(?=[\x21-\x7e]*\d)${secret}(?=["'${'`'}”’」』]?\s*[当作做是](?:成|为)?[\p{Script=Han}]{0,4}(?:密码|口令|密钥))`, 'giu')

/** 密码那一格里写的是要求或状态，不是密码。 */
const noValue = new RegExp(`^(?:[-—–/，,、；;（）()。]|\\[已隐藏\\]|(?:至少|最多|不少于|不超过|长度|要?满)?\\d+(?:[-~到至]\\d+)?(?:位|个字符?|字符?)(?:以上|以内|以下)?|要?(?:有|含|包含)?(?:大小写)?(?:字母|数字|符号)(?:和|加)?|必填|选填|可选|必须填?|(?:已|未|没|没有)(?:设置?|改|重置|填写?|加密|隐藏|变)|不变|见[上下][文方面]?|同上|(?:单独|另)(?:外)?发送?|(?:加密|哈希)(?:保存|存储)?|请?保密|隐藏|无|空|有|是|否|没有|不?需要|暂无|required|optional|n/a|none|null|yes|no)*$|^${told}$`, 'iu')
const ownLabel = new RegExp(String.raw`^[\s*${'`'}]*[\p{Script=Han}\w ]{0,8}${named}[\s*${'`'}：:]*$`, 'iu')
const wholeSecret = new RegExp(`^(?:${notValue}${lead}${secret}|${hanWord})$`, 'iu')
const fieldType = /^(?:string|text|varchar.*|char.*|number|int(?:eger)?|bool(?:ean)?|input|field|password|yes|n\/a|none)$/iu

/** 密码后面引号里的，整个就是值；只认开头的引号，「密码」和「登录」这样本身被引起来的名字不算；写着要求、状态，或引的是按钮、页面名字的不算。 */
const quoted = new RegExp(String.raw`((?<!["'${'`'}])${named}${joint}{0,12}(${opening}))([^\n${quotes}]{1,60})(?=[${quotes}](?!\s*(?:按钮|入口|页|链接|字样|提示|选项|一栏|这栏|那栏|框)))`, 'giu')

/** 名字自己带引号、后面写明了值的：「密码」是「芝麻开门」、"密码": "芝麻开门"、「密码」：芝麻开门。 */
const labeled = String.raw`[${quotes}]${named}[${quotes}]${joint}{0,12}?(?:[是为叫成:：=]|[改换设定]到)了?[ \t*]{0,4}`
const labeledQuoted = new RegExp(String.raw`(${labeled}${opening})([^\n${quotes}]{1,60})(?=[${quotes}])`, 'giu')
const labeledPlain = new RegExp(String.raw`(${labeled})(?:${hanValue}|${notValue}${lead}${secret})`, 'giu')

/** 表格里有一栏叫密码的，把那一栏的值遮住。行首的竖线写不写都行，多出来的格子算最后一栏的。 */
function hideColumns(text: string) {
  let columns: number[] = [], header: string[] = [], inside = false, width = Infinity
  return text.split('\n').map(line => {
    if (!line.includes('|')) { columns = []; header = []; inside = false; width = Infinity; return line }
    const cells = line.split(/(?<!\\)\|/u), first = cells[0]!.trim() ? 0 : 1
    if (cells.every(cell => /^[ \t\r:-]*$/u.test(cell))) {
      columns = header.flatMap((cell, index) => new RegExp(named, 'iu').test(cell) ? [index] : [])
      width = header.length - (header.at(-1)!.trim() ? 1 : 2)
      inside = true
      return line
    }
    header = first ? cells.slice(1) : cells
    // 密码单独占一栏的整格遮住；一行写一项的，遮「密码」后面那一格。
    return cells.map((cell, index) => {
      const value = cell.replace(/[*`\s]/gu, ''), said = value.split(/[（(，,；;]/u)[0]!, column = Math.min(index - first, width)
      if (columns.includes(column) ? value.length <= 40 && noValue.test(value) : !inside || !ownLabel.test(cells[index - 1] ?? '') || !wholeSecret.test(said) || noValue.test(value) || fieldType.test(said)) return cell
      return cell.replace(/[^\s*`](?:.*[^\s*`])?/u, hidden)
    }).join('|')
  }).join('\n')
}

/** 整块私钥：没写结尾的，后面那几行编码也算。 */
const keyBlock = /-----BEGIN (?:[A-Z\d]+ )*KEY(?: BLOCK)?-----(?:(?:(?!-----BEGIN )[\s\S])*?-----END (?:[A-Z\d]+ )*KEY(?: BLOCK)?-----|(?:(?:\s|\\[rn]|>)+[A-Za-z\d+/=]{16,})*)/gu
/** 汇报、派活详情给他看的原文：密码、密钥只遮掉值，前后的话一字不动。只是提到「密码」的不动。 */
export function hideSecrets(source: string): string {
  const text = source.replace(keyBlock, hidden)
  let out = '', after = 0
  for (const { start, value, end } of credentialRanges(text)) {
    const name = text.slice(start, value), raw = text.slice(value, end), said = raw.split(/[。！？、）」』”]/u)[0]!
    // 「密码：必填」「密码：8-20 位」是要求；「token：12000」是用量；光写 key 的多半是普通字段。
    if (!/[\x21-\x7e]{3,}/u.test(said) || /^\d+(?:\s*[-~]\s*\d+)?\s*[位个字次条天小分秒]/u.test(text.slice(value))
      || (/tokens?\W*$/iu.test(name) && /^[\d.,]+[kmw万]?$/iu.test(said))
      || (/(?<![a-z])key\W*$/iu.test(name) && !/(?:api|access|private|secret)[ _-]*key\W*$/iu.test(name) && !/^(?=.*\d).{8}/u.test(said))) continue
    const quote = /^\\?["'`]/u.exec(said)?.[0] ?? ''
    out += text.slice(after, value) + quote + hidden + (quote && said.endsWith(quote) ? quote : '')
    after = value + said.length
  }
  out = hideColumns(out + text.slice(after))
  // 编码数据可能整行没有空格，缺少标签时避免从每个字符回扫整段。
  if (hasLabel.test(out)) {
    out = out.replace(quoted, (all, before: string, _quote, value: string) => noValue.test(value.replace(/\s/gu, '')) ? all : before + hidden)
    out = out.replace(labeledQuoted, (all, before: string, value: string) => noValue.test(value.replace(/\s/gu, '')) ? all : before + hidden)
    out = out.replace(labeledPlain, `$1${hidden}`)
    for (const rule of values) out = out.replace(rule, `$1${hidden}`)
    if (/密码|口令|密钥/u.test(out)) out = out.replace(before, hidden)
  }
  for (const rule of flags) out = out.replace(new RegExp(rule.source + String.raw`[^\s"'${'`'}]*`, rule.flags + 'g'), hidden)
  for (const rule of credentialValues) out = out.replace(new RegExp(rule.source, rule.flags + 'g'), hidden)
  for (const [token] of [...jwtTokens(out)]) out = out.replaceAll(token, hidden)
  return out
}
