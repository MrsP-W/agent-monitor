#!/bin/bash
# Build and validate a local macOS bundle before publishing it in the output directory.
set -euo pipefail
src="$(cd "$(dirname "$0")" && pwd -P)"
root="$(cd "$src/.." && pwd -P)"
version="$(cat "$root/version")"
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "无效的版本号：$version" >&2; exit 1; }
out="${OUTPUT_DIR:-$root/out/$version}"
name="${APP_NAME:-Agent 监控台.app}"
[[ "$name" == *.app && "$name" != */* ]] || { echo "应用名称须为 .app 文件名：$name" >&2; exit 1; }
mkdir -p "$out"
out="$(cd "$out" && pwd -P)"
target="$out/$name"
if [[ -e "$target" || -L "$target" ]]; then echo "目标已存在，请选用新目录：$target" >&2; exit 1; fi
cd "$root"
node scripts/third-party-notices.mjs --check
stage="$(mktemp -d "$out/.monitor-build.XXXXXXXX")"
trap 'rm -rf "$stage"' EXIT
trap 'exit 1' HUP INT TERM
bundle="$stage/$name"
electron="$(dirname "$(node -p "require.resolve('electron/package.json')")")"
runtime="$electron/dist"
if [[ ! -d "$runtime/Electron.app" ]]; then
  # Fresh worktrees can share the cached release archive without installing Electron again.
  archive_name="$(node -p "'electron-v' + require(process.argv[1]).version + '-darwin-' + process.arch + '.zip'" "$electron/package.json")"
  cache="${electron_config_cache:-$HOME/Library/Caches/electron}"
  archives=("$cache/$archive_name" "$cache"/*/"$archive_name")
  archive=''
  for candidate in "${archives[@]}"; do
    if [[ -f "$candidate" ]]; then archive="$candidate"; break; fi
  done
  [[ -n "$archive" ]] || { echo "缺少本机 Electron 运行包：$archive_name" >&2; exit 1; }
  checksum="$(node -p 'require(process.argv[1])[process.argv[2]]' "$electron/checksums.json" "$archive_name")"
  (cd "$(dirname "$archive")" && printf '%s  %s\n' "$checksum" "$archive_name" | shasum -a 256 -c -)
  runtime="$stage/runtime"
  ditto -x -k "$archive" "$runtime"
fi
ditto "$runtime/Electron.app" "$bundle"
contents="$bundle/Contents"
plist="$contents/Info.plist"
/usr/bin/plutil -replace CFBundleIdentifier -string io.github.mrsp-w.agent-monitor "$plist"
/usr/bin/plutil -replace CFBundleName -string 'Agent 监控台' "$plist"
/usr/bin/plutil -replace CFBundleDisplayName -string 'Agent 监控台' "$plist"
/usr/bin/plutil -replace CFBundleShortVersionString -string "$version" "$plist"
/usr/bin/plutil -replace CFBundleVersion -string "$version" "$plist"
for key in NSMicrophoneUsageDescription NSSpeechRecognitionUsageDescription; do
  /usr/bin/plutil -replace "$key" -string '用于将立项时说的话转成文字，录音只在本机识别。' "$plist"
done

# 放在主程序旁，沿用监控台的 Info.plist 和最低系统版本。
swiftc -O -target arm64-apple-macosx13.0 -module-cache-path "$root/build/swift-cache" \
  "$root/src/main/native/group-speech.swift" -o "$contents/MacOS/group-speech"
/usr/bin/codesign --force --sign - "$contents/MacOS/group-speech"

appdir="$contents/Resources/app"
mkdir "$appdir"
node "$src/build-codex-session-tree.mjs" "$appdir/codex-session-tree.node"
node "$src/build-codex-session-tree.mjs" "$appdir/float-glass.node" float-glass.mm
cp "$root/resources/monitor-tray-template.png" "$appdir/tray-icon.png"
printf '{"name":"agent-monitor-local","version":"%s","main":"main.cjs"}\n' "$version" > "$appdir/package.json"
bash "$src/bundle-main.sh" "$stage" "$appdir"
pnpm exec vite build --configLoader native --config "$root/vite.config.mts" "$root/src/renderer" --outDir "$stage/web" --emptyOutDir
python3 - "$stage/web" "$appdir/renderer.html" <<'PY'
from pathlib import Path
import re
import sys

web = Path(sys.argv[1])
html = (web / 'index.html').read_text()
script = re.search(r'<script type="module" crossorigin src="/([^"]+)"></script>', html)
if not script:
    sys.exit('缺少页面脚本')
js = (web / script[1]).read_text().replace('</script', r'<\/script')
html = html[:script.start()] + html[script.end():]
def inline_style(match):
    css = (web / match[1]).read_text().replace('</style', r'<\/style')
    return '<style>' + css + '</style>'
html, count = re.subn(r'<link rel="stylesheet" (?:crossorigin )?href="/([^"]+)">', inline_style, html)
if not count:
    sys.exit('缺少页面样式表')
Path(sys.argv[2]).write_text(html.replace('</body>', '<script type="module">' + js + '</script></body>'))
PY
node_modules/.bin/esbuild src/float/float.ts --bundle --format=iife --outfile="$stage/float.js"
python3 - "$root" "$stage/float.js" "$appdir/float.html" <<'PY'
from base64 import b64encode
from pathlib import Path
import sys

root = Path(sys.argv[1])
html = (root / 'src/float/float.html').read_text()
for name in ('codex', 'claude', 'antigravity'):
    icon = b64encode((root / 'resources/float' / f'{name}.png').read_bytes()).decode()
    html = html.replace(f'__{name.upper()}__', 'data:image/png;base64,' + icon)
js = Path(sys.argv[2]).read_text().replace('</script', r'<\/script')
Path(sys.argv[3]).write_text(html.replace('</body>', '<script>' + js + '</script></body>'))
PY
cp -R "$root/resources/licenses" "$appdir/licenses"
cp "$root/LICENSE" "$root/licenses/Shigma-MIT" "$root/THIRD_PARTY_NOTICES" "$appdir/licenses/"
cp "$runtime/LICENSE" "$appdir/licenses/Electron-LICENSE"
cp "$runtime/LICENSES.chromium.html" "$appdir/licenses/Electron-LICENSES.chromium.html"
"$src/app-icon.sh" "$bundle" "${MONITOR_APP_ICON_DIR:-$root/resources/icon}"
# Check the staged IPC inventory before exercising its handlers and signed bundle.
cp "$root/tests/fixtures/monitor-ipc.json" "$root/tests/security-test.cjs" "$root/tests/model-settings.test.cjs" "$appdir/"
node -e 'const { requests, events, committeeActions, projectActions, dailyActions, roomActions } = require(process.argv[1])
if (new Set(requests).size !== 21 || new Set(events).size !== 11) throw Error("IPC 清单应包含 21 个请求和 11 个推送")
if (new Set(committeeActions).size !== 22 || !committeeActions.includes("committee-set-project-bot")) throw Error("请同步委员会的 22 个调度动作")
if (new Set(projectActions).size !== 5) throw Error("请同步立项以后的 5 个调度动作")
if (new Set(dailyActions).size !== 3) throw Error("请同步今日分工的 3 个调度动作")
if (new Set(roomActions).size !== 0 || !requests.includes("dispatch") || events.includes("group-changed")) throw Error("请保留调度通道并移除群聊动作和推送")' "$appdir/monitor-ipc.json"
node --test "$root/tests/network-boundary.test.cjs" "$appdir/security-test.cjs"
rm "$appdir/monitor-ipc.json" "$appdir/security-test.cjs" "$appdir/model-settings.test.cjs"
/usr/bin/codesign --force --deep --sign - "$bundle"
"$src/smoke-test" "$bundle"

# Passing the parent to mv -n also protects a bundle published by a concurrent build.
mv -n "$bundle" "$out/"
if [[ -e "$bundle" ]]; then echo "目标已存在，请选用新目录：$target" >&2; exit 1; fi
printf '已生成：%s\n' "$target"
