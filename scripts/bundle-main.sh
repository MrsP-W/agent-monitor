#!/bin/bash
set -euo pipefail
stage="$1"
appdir="$2"
# 根据同一组构建入口生成发布脚本和许可核对所需的模块清单。
node --import tsx/esm scripts/generate-model-data.mts "$stage/catalog.mjs" "$appdir/model-schemas.json"
bundle() {
  local entry="$1" name
  shift
  name="$(basename "$entry" .ts)"
  node_modules/.bin/esbuild "$entry" --bundle --platform=node --format=cjs "$@" \
    --outfile="$appdir/$name.cjs" --metafile="$stage/$name.meta.json"
}
bundle src/shared/model-resolver.ts --alias:@earendil-works/pi-ai/providers/all="$stage/catalog.mjs" --external:./openai-completions.js --external:./openai-responses.js --external:./anthropic-messages.js --external:./google-generative-ai.js --tsconfig-raw='{"compilerOptions":{"alwaysStrict":false}}'
bundle src/main/main.ts --external:electron
bundle src/main/preload.ts --external:electron
bundle src/main/monitor-usage-worker.ts --tsconfig-raw='{"compilerOptions":{"alwaysStrict":false}}'
bundle src/main/float-preload.ts --external:electron
