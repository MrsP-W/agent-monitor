import { execFile } from 'node:child_process'

export type Version = [mode: number, blob: string]
export type Change = [path: string, before: Version | null, after: Version | null]
export interface Snapshot {
  identity: string
  head: string
  files: [string, Version][]
  ignored: string[]
  nested: string[]
}

// 随主进程一起打包。系统 Python 的 dir_fd 能按已打开的目录逐级操作，
// 不用先检查路径、再让写文件的调用重新跟随一遍路径里的链接。
const helper = String.raw`
import ctypes, hashlib, json, os, secrets, stat, subprocess, sys, tempfile, time

os.umask(0o077)
root, repo, phase = sys.argv[1:]
# 子进程已经进入项目。取磁盘上的实际位置，快捷路径和原目录只算一处。
if phase != 'restore':
    root = os.getcwd()
deadline = time.monotonic() + 4.9
directory = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW

def fail(reason):
    print(json.dumps(dict(error=reason)))
    sys.exit()

def remaining():
    left = deadline - time.monotonic()
    if left <= 0:
        fail('保存超过了 5 秒')
    return left

def command(*args, project=False):
    private = [] if project else ['--git-dir='+repo, '--work-tree='+root]
    return ['/usr/bin/git', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', *private, *args]

def git(*args, data=b'', project=False, output=subprocess.PIPE):
    result = subprocess.run(command(*args, project=project), input=data, stdout=output, timeout=remaining())
    if result.returncode and not (project and result.returncode == 1):
        fail('项目记录读不完整' if project else '没有存好项目文件')
    return result.stdout

class Nested(Exception):
    pass

def parent(path, create=False):
    parts = path.split('/')
    if any(p.lower() in ('', '.', '..', '.git') or '\0' in p for p in parts):
        raise ValueError()
    fd = os.dup(base)
    try:
        for index, part in enumerate(parts[:-1]):
            if create:
                try:
                    os.mkdir(part, dir_fd=fd)
                except FileExistsError:
                    pass
            child = os.open(part, directory, dir_fd=fd)
            os.close(fd)
            fd = child
            try:
                os.stat('.git', dir_fd=fd, follow_symlinks=False)
            except FileNotFoundError:
                continue
            if phase == 'restore':
                raise ValueError()
            raise Nested('/'.join(parts[:index+1]))
        return fd, parts[-1]
    except BaseException:
        os.close(fd)
        raise

def blob(data):
    return hashlib.sha1(b'blob %d\0' % len(data) + data).hexdigest()

# 大文件在独立库内按内容存放。先按块算摘要，同一份内容前后只留一次。
large = os.path.join(repo, 'large')
threshold = 128*1024
limit = 900*1024*1024
clone = getattr(ctypes.CDLL(None), 'fclonefileat', None)

def copy_blocks(source, dest=None):
    digest = hashlib.sha256()
    while True:
        block = source.read(512*1024)
        if not block:
            return 'L'+digest.hexdigest()
        digest.update(block)
        if dest:
            dest.write(block)

def keep(source, oid):
    if os.path.exists(os.path.join(large, oid)):
        return
    folder = os.open(large, directory)
    try:
        if clone and clone(source.fileno(), folder, oid.encode(), 0) == 0:
            return
        source.seek(0)
        with open(os.open(oid, os.O_CREAT|os.O_EXCL|os.O_WRONLY, 0o600, dir_fd=folder), 'wb') as dest:
            if copy_blocks(source, dest) != oid:
                raise ValueError()
    finally:
        os.close(folder)

def read(fd, name, budget):
    try:
        info = os.stat(name, dir_fd=fd, follow_symlinks=False)
    except FileNotFoundError:
        return None, None, 0
    if stat.S_ISLNK(info.st_mode):
        data = os.readlink(os.fsencode(name), dir_fd=fd)
        mode = 0o120000
    elif stat.S_ISREG(info.st_mode):
        if info.st_size > budget:
            if phase == 'restore':
                raise ValueError()
            fail('项目文件太大')
        mode = stat.S_IMODE(info.st_mode)
        source = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
        try:
            if not os.path.samestat(info, os.fstat(source)):
                raise ValueError()
            if info.st_size >= threshold:
                with os.fdopen(source, 'rb', closefd=False) as f:
                    oid = copy_blocks(f)
                    if phase in ('before','after'):
                        keep(f, oid)
                current = os.fstat(source)
                if info.st_size != current.st_size or info.st_mtime_ns != current.st_mtime_ns:
                    raise ValueError()
                return [mode, oid], None, info.st_size
            data = os.read(source, info.st_size + 1)
            if len(data) != info.st_size:
                raise ValueError()
        finally:
            os.close(source)
    else:
        raise ValueError()
    return [mode, blob(data)], data, len(data)


def capture():
    info = git('rev-parse', '--show-toplevel', '--git-path', 'info/exclude', '--verify', '--quiet', 'HEAD', project=True).decode().splitlines()
    if not info or info[0] != root:
        fail('这个文件夹没有独立的项目记录')
    if phase == 'before':
        subprocess.run(['/usr/bin/git','init','--quiet','--bare','--template=',repo], check=True, timeout=remaining())
    listing = ['ls-files','--others','--exclude-standard','-z']
    if os.path.lexists(info[1]):
        if not stat.S_ISREG(os.lstat(info[1]).st_mode):
            fail('项目的忽略规则读不完整')
        listing.append('--exclude-from='+info[1])
    paths = git(*listing).split(b'\0')[:-1]
    nested = {p[:-1].decode() for p in paths if p.endswith(b'/')}
    paths = [p for p in paths if not p.endswith(b'/')]
    if len(paths) > 30000:
        fail('项目里的文件太多')
    # 只保留被忽略路径的摘要，避免忽略规则变化时把原有文件误当成新建。
    excluded = git(*listing, '--ignored', '--directory').split(b'\0')[:-1]
    ignored = [hashlib.sha256(p.rstrip(b'/')).hexdigest() for p in excluded]
    files = []
    # 不走用户项目的暂存区、属性转换或钩子，直接按字节交给独立库。
    if phase != 'preview':
        os.makedirs(large, exist_ok=True)
        writer = subprocess.Popen(command('-c','core.compression=0','fast-import','--quiet','--done'), stdin=subprocess.PIPE, bufsize=256*1024)
        stream = writer.stdin
        stream.write(('commit refs/heads/'+phase+'\ncommitter Monitor <local@localhost> 1 +0000\ndata 0\n\n').encode())
    previous, fd = None, None
    budget = limit
    for raw in paths:
        remaining()
        path = raw.decode()
        folder, _, name = path.rpartition('/')
        if folder != previous:
            try:
                child, name = parent(path)
            except Nested as nested_folder:
                nested.add(str(nested_folder))
                continue
            if fd is not None:
                os.close(fd)
            previous, fd = folder, child
        version, data, size = read(fd, name, budget)
        if not version:
            raise ValueError()
        files.append((path, version))
        budget -= size
        if phase != 'preview' and data is not None:
            mode = version[0]
            kind = b'120000' if mode == 0o120000 else b'100755' if mode & 0o111 else b'100644'
            quoted = raw.replace(b'\\',b'\\\\').replace(b'"',b'\\"').replace(b'\n',b'\\n')
            stream.write(b'M '+kind+b' inline "' + quoted + b'"\ndata %d\n' % len(data))
            stream.write(data)
            stream.write(b'\n')
    if phase != 'preview':
        stream.write(b'\ndone\n')
        stream.close()
        if writer.wait(timeout=remaining()):
            fail('没有存好项目文件')
    ignored.extend(hashlib.sha256(p.encode()).hexdigest() for p in nested)
    print(json.dumps(dict(identity=identity, head=info[2] if len(info)>2 else '', files=files, ignored=ignored, nested=sorted(nested))))

def restore():
    request = json.load(sys.stdin)
    changes = request['changes']
    if request['identity'] != identity:
        fail('项目文件夹换过了')
    ids = [before[1] for _, before, _ in changes if before and not before[1].startswith('L')]
    # 只在内存中记录各文件的位置，按需从独立库解包。
    result = tempfile.TemporaryFile(dir=repo)
    git('cat-file','--batch',data=''.join(i+'\n' for i in ids).encode(),output=result)
    result.seek(0)
    content = {}
    for oid in ids:
        found, kind, size = result.readline().split()
        if kind != b'blob' or found.decode() != oid:
            raise ValueError()
        content[oid] = (result.tell(), int(size))
        result.seek(int(size)+1, 1)

    def small(oid):
        offset, size = content[oid]
        result.seek(offset)
        data = result.read(size)
        if blob(data) != oid:
            raise ValueError()
        return data

    applied = []
    for path, before, after in changes:
        try:
            fd, name = parent(path, after is None)
            try:
                if not before:
                    if read(fd, name, limit)[0] == after:
                        os.unlink(name, dir_fd=fd)
                        applied.append(path)
                    continue
                mode, oid = before
                temp = '.monitor-'+secrets.token_hex(12)
                if mode == 0o120000:
                    os.symlink(small(oid), temp, dir_fd=fd)
                else:
                    out = os.open(temp, os.O_CREAT|os.O_EXCL|os.O_WRONLY, 0o600, dir_fd=fd)
                try:
                    if mode != 0o120000:
                        with os.fdopen(out, 'wb') as f:
                            if oid.startswith('L'):
                                if len(oid) != 65 or not all(c in '0123456789abcdef' for c in oid[1:]):
                                    raise ValueError()
                                with open(os.path.join(large, oid), 'rb') as source:
                                    if copy_blocks(source, f) != oid:
                                        raise ValueError()
                            else:
                                f.write(small(oid))
                            f.flush()
                            os.fchmod(f.fileno(), mode)
                    if after is None:
                        os.link(temp, name, src_dir_fd=fd, dst_dir_fd=fd, follow_symlinks=False)
                    elif read(fd, name, limit)[0] == after:
                        os.replace(temp, name, src_dir_fd=fd, dst_dir_fd=fd)
                    else:
                        continue
                    applied.append(path)
                finally:
                    try:
                        os.unlink(temp, dir_fd=fd)
                    except FileNotFoundError:
                        pass
            finally:
                os.close(fd)
        except (OSError, ValueError):
            continue
    print(json.dumps(applied))

try:
    base = os.open('/', directory)
    for part in root.strip('/').split('/'):
        child = os.open(part, directory, dir_fd=base)
        os.close(base)
        base = child
    info = os.fstat(base)
    identity = str(info.st_dev)+':'+str(info.st_ino)
    if phase == 'restore':
        restore()
    else:
        capture()
except subprocess.TimeoutExpired:
    fail('保存超过了 5 秒')
`

export function projectFiles(dir: string, repo: string, phase: 'before' | 'after' | 'preview'): Promise<Snapshot>
export function projectFiles(dir: string, repo: string, phase: 'restore', input: { identity: string; changes: Change[] }): Promise<string[]>
export function projectFiles(dir: string, repo: string, phase: string, input?: object): Promise<Snapshot | string[]> {
  return new Promise((resolve, reject) => {
    const child = execFile('/usr/bin/python3', ['-I', '-B', '-S', '-c', helper, dir, repo, phase], {
      cwd: dir, maxBuffer: 32 * 1024 * 1024, timeout: phase === 'restore' ? 60_000 : 5000, killSignal: 'SIGKILL',
      env: { PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1' },
    }, (error, output) => {
      if (error) return reject(new Error(error.killed ? '保存超过了 5 秒' : '无法读取或保存项目文件'))
      try {
        const result = JSON.parse(output)
        if (result.error) reject(new Error(result.error))
        else resolve(result)
      } catch { reject(new Error('项目文件记录不完整')) }
    })
    child.stdin!.on('error', () => {}).end(JSON.stringify(input))
  })
}
