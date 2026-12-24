"""Publish a monitor bundle with a recoverable, same-volume directory exchange."""
import ctypes
from datetime import datetime
import fcntl
import json
import os
from pathlib import Path
import platform
import plistlib
import re
import shutil
import subprocess
import sys

SOURCE = Path(__file__).resolve().parent
NAME = 'Agent 监控台.app'
KEEP_BACKUPS = 3


def identity(path):
    try:
        return path.lstat().st_ino
    except FileNotFoundError:
        return None


def exchange(left, right):
    rename = ctypes.CDLL(None, use_errno=True).renamex_np
    rename.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint]
    if rename(os.fsencode(left), os.fsencode(right), 0x00000002):  # Darwin RENAME_SWAP
        raise OSError(ctypes.get_errno(), f'无法原子交换 {left} 和 {right}')


def check_arch(bundle):
    with (bundle / 'Contents/Info.plist').open('rb') as handle:
        name = plistlib.load(handle).get('CFBundleExecutable')
    if not isinstance(name, str) or not name or Path(name).name != name:
        raise ValueError('Info.plist 缺少有效的主程序文件名。')
    executable = bundle / 'Contents/MacOS' / name
    if not executable.is_file() or not os.access(executable, os.X_OK):
        raise ValueError(f'缺少可运行的主程序：{name}')
    arch = platform.machine()
    if arch == 'x86_64' and subprocess.check_output(
        ['/usr/sbin/sysctl', '-in', 'sysctl.proc_translated'], text=True
    ).strip() == '1':
        arch = 'arm64'
    if subprocess.run(['/usr/bin/lipo', executable, '-verify_arch', arch]).returncode:
        raise ValueError(f'主程序不支持本机架构 {arch}，请使用对应的成品。')


class Installation:
    def __init__(self, apps, backups, lock):
        self.target = apps / NAME
        self.backups = backups
        self.pending = backups / '.pending'
        self.slot = self.pending / NAME
        self.record = self.pending / 'transaction.json'
        self.lock = lock

    def run(self, args, **kwargs):
        # A surviving copy or launch helper must finish before another installer can recover.
        return subprocess.run(args, check=True, pass_fds=(self.lock,), **kwargs)

    def control(self, action, bundle, **kwargs):
        if action == 'quit':
            return self.run([SOURCE / 'install-app-control.sh', action, bundle], **kwargs)
        with (Path(bundle) / 'Contents/Info.plist').open('rb') as handle:
            identifier = plistlib.load(handle).get('CFBundleIdentifier')
        if not isinstance(identifier, str) or not identifier.strip():
            raise ValueError(f'应用缺少有效的 CFBundleIdentifier：{bundle}')
        return self.run([SOURCE / 'install-app-control.sh', action, bundle, identifier], **kwargs)

    def running(self, *bundles):
        # 新旧标识共用一把单实例锁：按每个读得出标识的包各查一遍，取并集；标识读不出的包跳过。
        paths, readable = set(), False
        for bundle in bundles:
            try:
                result = self.control('running', bundle, capture_output=True, text=True)
            except (OSError, ValueError, plistlib.InvalidFileException):
                continue
            readable = True
            paths |= {Path(path).resolve() for path in json.loads(result.stdout)}
        if not readable:
            raise ValueError('读不出任何一个应用的 CFBundleIdentifier：' + '、'.join(map(str, bundles)))
        return paths

    def recover_legacy(self):
        stage = self.target.parent / '.agent-monitor-install'
        if not stage.exists():
            return
        if not self.target.exists():
            backups = sorted(p / NAME for p in self.backups.iterdir()
                             if re.fullmatch(r'\d{8}-\d{6}', p.name) and (p / NAME).is_dir())
            if backups:
                backups[-1].rename(self.target)
                self.control('open', self.target)
        shutil.rmtree(stage)

    def recover(self):
        reopened = None
        if not self.pending.exists():
            return
        if self.record.exists():
            state = json.loads(self.record.read_text())
            old, new = state['old'], state['new']
            locations = (identity(self.target), identity(self.slot))
            if locations not in ((new, old), (old, new), (None, new), (None, old), (old, None)):
                raise RuntimeError(f'安装目录与恢复记录不符，请检查 {self.pending}')
            # 中断可能发生在换回文件之后；此时正式路径上仍可能运行失败的新版进程。
            quit_error = None
            try:
                self.control('quit', self.target)
            except (OSError, subprocess.CalledProcessError) as error:
                quit_error = error
            if locations == (new, old):
                if old is None:
                    self.target.rename(self.slot)
                else:
                    exchange(self.target, self.slot)
            elif old is not None and locations == (None, old):
                self.slot.rename(self.target)
            if quit_error is not None:
                raise RuntimeError('已恢复安装前的文件。请确认监控台已退出，再运行安装脚本。') from quit_error
            candidates = ([self.target] if old is not None else []) + list(map(Path, state['previous']))
            reopened = next((path for path in candidates if path.is_dir()), None)
            reopen_error = None
            if reopened is not None:
                try:
                    if locations != (new, old):
                        # 交换前中断时，其他目录的进程可能还持有单实例锁。
                        for path in sorted(self.running(reopened) - {reopened, self.target}):
                            self.control('quit', path)
                    self.control('open', reopened)
                except (OSError, ValueError, plistlib.InvalidFileException, subprocess.CalledProcessError) as error:
                    reopen_error = error
            # 文件已经换回，打不开旧版也要结清记录，否则以后每次安装都会先卡在这里。
            self.record.unlink()
            shutil.rmtree(self.pending)
            if reopen_error is not None:
                raise RuntimeError(f'已恢复安装前的文件，但没能重新打开，请手动打开：{reopened}') from reopen_error
            return reopened
        shutil.rmtree(self.pending)
        return reopened

    def saved(self, p):
        app = p / NAME
        try:
            return (re.fullmatch(r'\d{8}-\d{6}(-\d{6})?', p.name)
                    and not p.is_symlink() and p.is_dir() and not app.is_symlink() and app.is_dir())
        except OSError as error:
            print(f'跳过无法读取的备份 {p}：{error}', file=sys.stderr)
            return False

    def install(self, source=None):
        self.recover_legacy()
        self.recover()
        if source is None:
            backups = sorted(p for p in self.backups.iterdir() if self.saved(p))
            if not backups:
                raise ValueError(f'没有可以装回的旧版备份：{self.backups}')
            source = backups[-1] / NAME
        rollback = source.is_relative_to(self.backups)
        if not source.is_dir():
            raise ValueError(f'找不到成品，请先构建：{source}')
        self.pending.mkdir(mode=0o700)
        opening = False
        try:
            self.run(['/usr/bin/ditto', source, self.slot])
            self.run([SOURCE / 'smoke-test', *(['--backup'] if rollback else []), self.slot])
            check_arch(self.slot)
            old = identity(self.target)
            installed = self.target if old is not None else self.slot
            to_quit = self.running(*dict.fromkeys([installed, self.slot]))
            if old is not None:
                to_quit.add(self.target)
            previous = [str(path) for path in sorted(to_quit - {self.target, source}) if path.is_dir()]
            state = {'old': old, 'new': identity(self.slot), 'previous': previous}
            temp = self.record.with_suffix('.tmp')
            temp.write_text(json.dumps(state))
            temp.rename(self.record)
            for bundle in sorted(to_quit):
                self.control('quit', bundle)
            if old is None:
                self.slot.rename(self.target)
            else:
                exchange(self.slot, self.target)
            opening = True
            self.control('open', self.target)
            opening = False
            if old is not None:
                backup = self.backups / datetime.now().strftime('%Y%m%d-%H%M%S-%f')
                self.pending.rename(backup)
                (backup / self.record.name).unlink()
                print(f'{"换下来的版本" if rollback else "旧版"}已备份到：{backup}')
            else:
                self.record.unlink()
                self.pending.rmdir()
        except (Exception, KeyboardInterrupt) as error:
            reopened = self.recover()
            if opening:
                if reopened is not None:
                    raise RuntimeError('旧版启动失败，已换回并重新打开原来的版本。' if rollback
                                       else '新版启动失败，已回退并重新打开旧版。') from error
                raise RuntimeError(('旧版' if rollback else '新版') + '启动失败，已撤销本次安装。') from error
            raise
        print(f'已安装并打开：{self.target}')
        try:
            self.prune(backup if old is not None else None)
        except OSError as error:
            # 新版已装好，清理旧备份失败不能让安装报失败或触发回滚。
            print(f'未能清理旧备份：{error}', file=sys.stderr)

    def prune(self, current):
        # 本次刚生成的备份一定保留，不受时钟回拨影响；其余按名字（安装时间）保留最新的。
        others = sorted(p for p in self.backups.iterdir() if p != current and self.saved(p))
        for old in others[:max(0, len(others) - (KEEP_BACKUPS - (current is not None)))]:
            # 只删安装器放进去的应用包，用户另存在同目录的文件保留；一份删不掉不影响其余。
            try:
                shutil.rmtree(old / NAME)
                store = old / '.DS_Store'
                if [x.name for x in old.iterdir()] == [store.name] and not store.is_symlink():
                    store.unlink()
                if not any(old.iterdir()):
                    old.rmdir()
            except OSError as error:
                print(f'未能清理旧备份 {old}：{error}', file=sys.stderr)


def main():
    apps = Path(sys.argv[1]).resolve()
    backups = apps / '.agent-monitor-backups'
    backups.mkdir(exist_ok=True)
    lock = os.open(backups, os.O_RDONLY)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX)
        Installation(apps, backups, lock).install(None if sys.argv[2] == '--rollback' else Path(sys.argv[2]).resolve())
    finally:
        os.close(lock)


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, RuntimeError, subprocess.CalledProcessError) as error:
        sys.exit(f'安装失败：{error}')
