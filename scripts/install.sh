#!/bin/bash
set -eu
src="$(cd "$(dirname "$0")" && pwd -P)"
if [[ $# -gt 1 ]]; then echo '用法：install.sh ["成品路径.app" | --rollback]' >&2; exit 2; fi
version="$(cat "$src/../version")"
input="${1:-${OUTPUT_DIR:-$src/../out/$version}/${APP_NAME:-Agent 监控台.app}}"
exec /usr/bin/python3 "$src/install-macos.py" "${MONITOR_APPLICATIONS_DIR:-/Applications}" "$input"
