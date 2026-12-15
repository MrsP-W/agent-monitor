#!/bin/bash
# 按路径退出旧进程，按应用自身的标识和路径确认启动。
set -eu
if [[ "$1" == open ]]; then /usr/bin/open "$2"; fi
exec /usr/bin/osascript -l JavaScript - "$@" <<'JXA'
ObjC.import('AppKit')
function monitors(identifier) {
  const apps = identifier === undefined ? $.NSWorkspace.sharedWorkspace.runningApplications
    : $.NSRunningApplication.runningApplicationsWithBundleIdentifier(identifier)
  return Array.from({ length: Number(apps.count) }, (_, i) => apps.objectAtIndex(i))
}
function bundlePath(app) {
  const url = app.bundleURL
  return url && !url.isNil() ? ObjC.unwrap(url.URLByResolvingSymlinksInPath.path) : undefined
}
function waitFor(condition, message) {
  const deadline = Date.now() + 30000
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error(message)
    $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.1))
  }
}
function run([action, path, identifier]) {
  if (action === 'running') {
    const paths = new Set()
    // 首次安装时，带版本号的旧包可能从其他目录运行，标识也可能与候选包不同。
    for (const app of monitors()) {
      const candidate = bundlePath(app)
      if (!candidate) continue
      if (ObjC.unwrap(app.bundleIdentifier) === identifier) {
        paths.add(candidate)
      } else if (/\/Agent 监控台(?: v\d+\.\d+\.\d+)?\.app$/.test(candidate)) {
        const bundle = $.NSBundle.bundleWithURL(app.bundleURL)
        const info = bundle && !bundle.isNil() && bundle.infoDictionary
        const name = (info && !info.isNil() && ObjC.unwrap(info.objectForKey('CFBundleName'))) ||
          ObjC.unwrap(app.localizedName)
        if (/^Agent 监控台(?: v\d+\.\d+\.\d+)?$/.test(name)) paths.add(candidate)
      }
    }
    return JSON.stringify(Array.from(paths))
  }
  if (action === 'open') {
    waitFor(() => monitors(identifier).some(app => !app.isTerminated && app.isFinishedLaunching && bundlePath(app) === path),
            '监控台未能从指定位置完成启动：' + path)
    return
  }
  if (action !== 'quit') throw new Error('未知操作：' + action)
  for (const app of monitors()) {
    if (bundlePath(app) !== path) continue
    if (!app.isTerminated && !app.terminate) throw new Error('无法退出监控台，请从菜单选择“退出”。')
    waitFor(() => app.isTerminated, '监控台尚未退出。')
  }
}
JXA
