# 已安装应用的性能采样

在 macOS 使用 Node.js 24 或更高版本、zsh 和 Python 3。从仓库根目录运行。先完全退出已安装的 Agent 监控台，再用下面的命令启动。打开监控窗口，保持要复测的工作负载。

```sh
app="/Applications/Agent 监控台.app"
exe=$(/usr/libexec/PlistBuddy -c 'Print CFBundleExecutable' "$app/Contents/Info.plist")
"$app/Contents/MacOS/$exe" --inspect=127.0.0.1:9339 --remote-debugging-address=127.0.0.1 --remote-debugging-port=9338 &
probe_pid=$!
```

以下命令采样 120 秒，输出到一个新目录。第一个参数是秒数，第二个是结果目录。省略目录时会新建带时间戳的目录。显式目录中已有任一结果文件时会在连接应用前退出。从第三个参数起可显式列出要统计增长量的日志根目录，含空格的路径须加引号。默认扫描 Claude projects、常用 Codex sessions 和两个 Antigravity brain 目录。额外授权或配置指定的目录应显式列出。若启动时换了端口，给采样命令设置相应的 `MAIN_PORT` 和 `RENDERER_PORT`。

```sh
out=$(mktemp -d)
node scripts/perf-probe/run.mjs 120 "$out"
node scripts/perf-probe/top.mjs "$out/main.cpuprofile" 20
node scripts/perf-probe/top.mjs "$out/renderer.cpuprofile" 20
```

| result.json 字段 | 口径 |
| --- | --- |
| probe.read、probe.readBytes | 主进程 Node 文件描述符 read 的调用数与实际返回字节，含页缓存命中和授权目录读取。物理磁盘 I/O 需用系统工具测量。 |
| probe.hashBytes | SHA-256 输入字节，含流式摘要和单次调用 crypto.hash 的字节与字符串输入。按发现扫描 contentGeneration、窗口分片 readListedWindow、其他来源 other 汇总。后台卡片校验计入 other，重叠摘要分别计入。 |
| probe.invoke、probe.send | 按通道记录调用次数、请求和响应或推送的 JSON UTF-8 字节估算。invoke 另记累计耗时（毫秒）。 |
| sampling | 综合采样发出开始、结束信号以及主进程计数器实际起止的 Unix 毫秒时间。 |
| growth | 收到同一对信号时开始遍历目录，start 和 end 为两次遍历开始的 Unix 秒。统计指定根下所有 `*.jsonl`，包括未列入监控清单的文件及同时存在的两种 Antigravity transcript。报告两次文件大小快照的正增量之和，按设备号与 inode 去重。新文件计全部大小，采样中先写后删的字节无法由端点快照还原。 |
| rendererMetricsDelta、probe.heap | 渲染进程性能计数器的前后差和主进程结束时的内存用量。 |

两个 cpuprofile 文件可以导入 DevTools。top.mjs 按 V8 采样的函数自身耗时排序，第二个参数控制行数。采样会给受测进程增加开销，比较版本时保持相同的窗口状态、秒数和日志根目录。

也可以单独运行 `node scripts/perf-probe/hashsrc.mjs 30` 或 `scripts/perf-probe/grow.sh 30 "$HOME/.claude/projects"`。综合采样已包含这两项。

测完在启动应用的同一终端执行下面的命令。两次 lsof 都没有输出即表示端口已经关闭。之后可按平常方式重新打开应用。

```sh
kill -TERM "$probe_pid"
wait "$probe_pid"
lsof -nP -iTCP:9339 -sTCP:LISTEN
lsof -nP -iTCP:9338 -sTCP:LISTEN
```

## 冷启动

`coldstart.mjs` 不需要先退出正在用的监控台：它用临时配置目录另起一份已装应用，关掉提醒、不连 hub，窗口全透明、不抢焦点、不接收点击，但仍按前台窗口运行。每次记录从启动到事件列表出现第一条会话的毫秒数，以及启动后指定秒数内主进程、渲染进程和其余子进程的 CPU 秒数，最后给出中位数。测完自动退出并删除临时目录，调试端口 9339 随之关闭。

```sh
node scripts/perf-probe/coldstart.mjs 5 90 "$(mktemp -d)/cold.json"
```

第四个参数可换成待测的 .app 路径。比较版本时在同样的负载下各跑 5 次，取中位数。
