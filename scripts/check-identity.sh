#!/bin/bash
# 公开仓库里的提交只能署 GitHub 隐私邮箱。用法：check-identity.sh <git rev-list 参数…>，例如 origin/main..HEAD 或 --all。
# 只报提交编号和哪一栏不对，不打印邮箱本身，云端日志外人也看得到。
set -euo pipefail
[ $# -gt 0 ] || { echo "用法：check-identity.sh <提交范围>" >&2; exit 2; }
private='^[0-9]+\+[^@[:space:]]+@users\.noreply\.github\.com$'
# GitHub 网页上合并时，提交者固定写 GitHub 自己的地址，它不是个人邮箱。
github='^noreply@github\.com$'
bad=0
# 先取完再查：直接接在循环后面时，读取失败不会让脚本停下，一条没查也算通过。
rows="$(git log --format='%H%x09%ae%x09%ce' "$@")" || { echo "已拦下：读不到提交范围「$*」，一条提交都没查。请确认范围写对、基准分支已取到本机。" >&2; exit 1; }
while IFS=$'\t' read -r sha author committer; do
  [ -n "$sha" ] || continue
  [[ "$author" =~ $private ]] || { echo "已拦下：提交 ${sha:0:7} 的作者邮箱不是 GitHub 隐私邮箱。" >&2; bad=1; }
  [[ "$committer" =~ $private || "$committer" =~ $github ]] || { echo "已拦下：提交 ${sha:0:7} 的提交者邮箱不是 GitHub 隐私邮箱。" >&2; bad=1; }
done <<< "$rows"
if [ "$bad" -ne 0 ]; then
  cat >&2 <<'EOF'
怎么改：在本仓库运行 git config user.email "<编号>+<用户名>@users.noreply.github.com"（编号在 GitHub「Settings → Emails」里），
再用 git commit --amend --reset-author 或重新提交改正这些提交。不要用 GitHub 网页上的合并按钮或 gh pr merge：
账户没开「Keep my email addresses private」时，它们会用账户主邮箱署名。
EOF
  exit 1
fi
