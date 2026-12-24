import { expect, it } from 'vitest'
import { newWork } from '../../src/main/new-work.ts'

it.each([
  ['Agent', 'helper'], ['Task', 'helper'], ['Workflow', 'helper'], ['mcp__agent-bridge__dispatch', 'delegate'], ['mcp__agent-bridge__ask', 'delegate'],
])('工具 %s 会开始新的活', (tool, expected) => { expect(newWork(tool, { prompt: '查一下' })).toBe(expected) })

it.each(['Edit', 'Write', 'Read', 'TaskStop', 'TaskOutput', 'WebSearch', 'mcp__agent-bridge__job_status', 'mcp__agent-bridge__list_jobs', 'mcp__agent-bridge__cancel_job'])('工具 %s 不算', tool => {
  // 参数里带着派活的字也不算：只看真要跑的命令。
  expect(newWork(tool, { content: 'codex-worker /repo "修"' })).toBeUndefined()
})

it('不只 Bash 会跑命令：盯着看的 Monitor 和别的带命令的工具，照样认得出派活', () => {
  for (const tool of ['Monitor', 'mcp__shell__run']) expect([newWork(tool, { command: 'codex-worker /repo "修"' }), newWork(tool, { command: 'tail -f 日志' })]).toEqual(['delegate', undefined])
})

it.each([
  'codex-worker /repo "修一下"', 'agy-worker /repo "修一下"', 'agy-ask --read /repo "查"', 'agy-ask --research "查资料"', 'codex-review --goal "x" /repo',
  'cd /repo && ~/bin/codex-worker --read /repo "查"', '$HOME/bin/codex-worker --read /repo "查"', '"$HOME/bin/codex-worker" --read /repo "查"', '\\codex-worker /repo "修"',
  'pnpm test; agy-ask --read /repo "查"', 'pnpm test || codex-worker /repo "修"', 'echo 开始\ncodex-worker /repo "修"', '# 先派\ncodex-worker /repo "修"',
  'codex-worker /repo "$(cat <<\'EOF\'\n修一下\nEOF\n)"', 'A=1 B="x y" codex-worker --read /repo "查"', '>/tmp/a.log 2>&1 codex-worker /repo "修"',
  'for d in a b; do codex-worker --read $d "查"; done', 'if true; then agy-ask --read . "查"; fi', '! codex-worker /repo "修"', '(cd /repo && codex-worker --read . "查") &', '{ codex-worker /repo "修"; }', 'go() { codex-worker /repo "修"; }; go',
  // 套了一层、两层的。
  'nohup codex-worker /repo "修一下" &', 'nohup codex-worker --read /repo "查" > /tmp/a.log 2>&1 &', 'nohup ~/bin/codex-review --goal "x" /repo', 'nohup 2>/dev/null codex-worker --read /repo "查"',
  'timeout 60 agy-ask --read /repo "查"', 'timeout -k 5 60 agy-ask --read /repo "查"', 'timeout --signal=KILL 10m codex-worker --read /repo "查"', 'gtimeout 60 agy-ask --read /repo "查"',
  'command agy-ask --read /repo "查"', 'exec codex-worker --read /repo "查"', 'time codex-worker --read /repo "查"', 'time -p codex-worker /repo "修"', 'nice -n 5 codex-worker --read /repo "查"', 'caffeinate -i codex-worker --read /repo "查"',
  'env agy-ask --read /repo "查"', 'env X=1 codex-worker --read /repo "查"', 'env -u X -i Y=2 codex-worker --read /repo "查"', 'nohup env X=1 timeout 60 codex-worker --read /repo "查"',
  "bash -lc 'codex-worker --read /repo \"查\"'", "zsh -c 'cd /repo && agy-ask --read . \"查\"'", "/bin/sh -c 'codex-review /repo'", "bash -l -c 'codex-worker /repo x'", "bash -o pipefail -c 'codex-worker /repo x | tee a'",
  "nohup bash -lc \"nohup codex-worker --read /repo \\\"查\\\"\" &", "bash -c \"bash -c 'codex-worker /repo x'\"", "eval 'codex-worker /repo x'", 'bash ~/bin/codex-worker --read /repo "查"', "bash <<'EOF'\ncd /repo\ncodex-worker --read . x\nEOF", 'bash -s <<< "codex-worker /repo x"',
  '$(which codex-worker) --read /repo "查"', '"$(command -v agy-ask)" --read /repo "查"', '`which codex-worker` --read /repo "查"', 'nohup $(which codex-worker) /repo "修"',
  'W=~/bin/codex-worker; $W --read /repo "查"', 'W=$(which codex-worker) && nohup "${W}" --read /repo "查"', 'export W=codex-review\n$W /repo',
  'xargs codex-worker --read < a', "printf 'a\\nb' | xargs -n 1 codex-worker --read", "ls | xargs -I {} codex-worker --read {} '查'", "ls | xargs -0 -P4 -I{} sh -c 'agy-ask --read {} 查'",
  'out=$(codex-worker --read /repo "查")', 'echo "结果：$(agy-ask --read /repo "查")"', 'echo `codex-worker --read /repo x`', 'diff <(codex-worker --read a x) <(codex-worker --read b x)',
  // 不经派活脚本，直接起一个助手。
  'codex exec "修一下"', 'codex -m gpt e "修"', 'nohup codex exec - < a.md', 'codex review --base main', 'claude -p "查一下"', 'cat a.md | claude --print', '~/.local/bin/claude -p x', 'agy --mode plan --print "查"', 'agy -p "查"',
])('这条命令会开始新的活：%s', command => { expect(newWork('Bash', { command })).toBe('delegate') })

it.each([
  'pnpm test', 'agent-quota 常规', 'kit search 锁', '', '   ',
  // 只是提到名字：查找、看说明、写提交说明，都是手上的活。
  'rg codex-worker src', 'nohup rg codex-worker src', 'grep -rn "codex-worker --read" . | head', 'cat ~/bin/codex-worker', 'which codex-worker', 'command -v codex-worker', 'ls -l $(which codex-worker)', 'echo "用 codex-worker 派活"', "echo 'x; codex-worker y'",
  'git commit -m "改 codex-worker 的说明"', 'git commit -m "第一行\ncodex-worker 改了说明"', "git commit -m 'nohup codex-worker 也认得出'", "git commit -F - <<'EOF'\ncodex-worker：换了写法\nnohup codex-worker 也算\nEOF",
  "cat > 说明.md <<'EOF'\ncodex-worker /repo x\nEOF", 'git commit -m "$(cat <<\'EOF\'\ncodex-worker 改了说明\nEOF\n)"', 'git add codex-worker # codex-worker x', 'pnpm test # 然后; codex-worker x', 'git log --grep codex-worker; git status', "bash -c 'rg codex-worker src'", 'xargs rg codex-worker < a',
  'codex --version', 'codex login status', 'claude --version', 'claude mcp list', 'agy --version', 'rg "claude -p" src',
  // 没写完的命令也不能出错。
  'echo "没写完', "echo '没写完", 'echo $(没写完', 'cat <<EOF', 'echo \\',
])('这条命令不算：%s', command => { expect(newWork('Bash', { command })).toBeUndefined() })

it('没有命令、命令不是字，不算也不出错', () => {
  expect(newWork('Bash', {})).toBeUndefined()
  expect(newWork('Bash', { command: 1 })).toBeUndefined()
})
