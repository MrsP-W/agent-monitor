#!/bin/zsh
# 以设备号和 inode 关联两次快照，轮转和新建文件也计入增长量。
set -eu
python3 - "$@" 3<&0 <<'PY'
import json
import math
import os
import sys
import time
from pathlib import Path

synchronized = sys.argv[1:2] == ['--sync']
duration = float(sys.argv[1]) if len(sys.argv) > 1 and not synchronized else 120
if not math.isfinite(duration) or duration <= 0:
    sys.exit('采样秒数必须大于零')
home = Path.home()
roots = [Path(arg).expanduser() for arg in sys.argv[2:]] or [
    home / '.claude/projects', Path(os.getenv('CODEX_HOME') or home / '.codex') / 'sessions',
    home / '.codex/sessions', Path(os.getenv('XDG_CONFIG_HOME') or home / '.config') / 'codex/sessions',
    home / '.gemini/antigravity/brain', home / '.gemini/antigravity-cli/brain',
]

def snapshot():
    files = {}
    for root in set(roots):
        for path in root.rglob('*.jsonl'):
            try:
                info = path.stat()
            except FileNotFoundError:
                continue
            files[info.st_dev, info.st_ino] = (info.st_size, str(path))
    return files

control = os.fdopen(3) if synchronized else None
if control:
    print('就绪', file=sys.stderr, flush=True)
    if control.readline().strip() != '开始':
        sys.exit('采样已取消')
start = time.time()
before = snapshot()
if control:
    if control.readline().strip() != '结束':
        sys.exit('采样缺少结束信号')
    control.close()
else:
    time.sleep(duration)
end = time.time()
after = snapshot()
rows = []
for identity, (size, path) in after.items():
    growth = size - before.get(identity, (0, None))[0]
    if growth > 0:
        rows.append({'path': path, 'size': size, 'addedBytes': growth})
print(json.dumps({'start': start, 'end': end, 'addedBytes': sum(r['addedBytes'] for r in rows),
                  'files': rows}, ensure_ascii=False, indent=2))
PY
