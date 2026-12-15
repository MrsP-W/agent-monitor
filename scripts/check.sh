#!/bin/bash
# 单路径检查成品及签名，双路径再与参考成品做静态对照。
set -eu
src="$(cd "$(dirname "$0")" && pwd -P)"
if [[ $# -gt 2 ]]; then echo '用法：check.sh ["成品路径.app" ["参考成品.app"]]' >&2; exit 2; fi
if [[ "$(uname -s)" == Darwin ]]; then
  node --test "$src/../tests/release-test.cjs"
fi
if [[ $# -ge 1 ]]; then
  "$src/smoke-test" "$1"
fi
if [[ $# -eq 2 ]]; then
  node "$src/compare-products.mjs" "$1" "$2"
fi
cd "$src/.."
node scripts/third-party-notices.mjs --check
pnpm run typecheck
pnpm exec vitest run
