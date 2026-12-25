/**
 * Standard-library fragment embedded in the verification transport. The
 * verification helper never invokes project code on the host. Keep
 * platform-specific imports inside the Linux path.
 */
export const probePython = String.raw`
def _review_clean(value):
    import re
    text = re.sub(r'\x1b\[[0-?]*[ -/]*[@-~]|[\x00-\x08\x0b-\x1f\x7f]', '', value)
    text = re.sub(r'(?is)-----BEGIN [^-\n]*PRIVATE KEY-----.*?(?:-----END [^-\n]*PRIVATE KEY-----|\Z)', '[hidden]', text)
    # No unbounded .* backtracking on arbitrary test output. Drop whole matching
    # lines before persistence, even when the match crosses the preview cutoff.
    sensitive = re.compile(
        r'(?i)\bbearer\s+|(?:api[_-]?key|auth(?:orization)?|cookie|password|passwd|secret|token|credential|private[_-]?key)["\x27\s]*[:=]'
        r'|://[^\s/]+@|(?:sk-|gh[pousr]_|github_pat_|AKIA|ASIA|eyJ|d(?:cli|dev|web)_)[a-zA-Z0-9._-]{8,}')
    return '\n'.join('[hidden]' if len(line)>16384 or sensitive.search(line) else line
                     for line in text.split('\n'))

_REVIEW_RUNTIME = ('/usr/bin','/usr/lib','/usr/lib64','/bin','/lib','/lib64')

def _review_overlaps(paths):
    from pathlib import Path
    for d in _REVIEW_RUNTIME:
        runtime = Path(d).resolve()
        for path in paths:
            current = Path(path).resolve()
            if current==runtime or runtime in current.parents or current in runtime.parents:
                return True
    return False

def _review_argv(root, language, bindings=None, direct=None):
    # Nothing from the host home, project, daemon state, network, or SSH agent.
    args = ['/usr/bin/bwrap','--unshare-user','--disable-userns','--unshare-pid',
            '--unshare-net','--unshare-ipc','--unshare-uts','--die-with-parent',
            '--new-session','--clearenv','--cap-drop','ALL']
    for d in _REVIEW_RUNTIME:
        args += ['--ro-bind-try', d, d]
    for name,fd in (bindings or {}).items():
        args += ['--ro-bind','/proc/self/fd/'+str(fd),'/shared/'+name]
    if root is None:
        args += ['--dir','/input']
        for path,fd in (direct or {}).items():
            args += ['--ro-bind','/proc/self/fd/'+str(fd),'/input/'+path]
    else:
        args += ['--ro-bind',str(root),'/input']
    args += ['--proc','/proc','--dev','/dev',
             '--size','268435456','--tmpfs','/work','--size','67108864','--tmpfs','/tmp',
             '--chdir','/work','--remount-ro','/']
    for k,v in [('PATH','/usr/bin:/bin'),('HOME','/work'),('TMPDIR','/tmp'),
                ('LANG','C.UTF-8'),('OPENBLAS_NUM_THREADS','1')]:
        args += ['--setenv',k,v]
    # Put inputs on the module path after isolated startup. The target's
    # sitecustomize.py must not run before the reviewer's first statement.
    bootstrap = 'import sys;sys.path.append("/input");exec(compile(sys.stdin.buffer.read(),"<check>","exec"))'
    # This marker separates runner setup failure from a test failing normally.
    return args + ['--','/bin/sh','-c','test -x "$1" && echo VERIFY_STARTED && exec "$@"','verify'] + (
        ['/usr/bin/python3','-B','-I','-c',bootstrap] if language=='python' else ['/bin/sh','-es'])

def _review_run(root, job, script, language, timeout, bindings, direct=None):
    import os, resource, select, subprocess, time
    def limit():
        for kind, cap in [(resource.RLIMIT_CORE,0),(resource.RLIMIT_CPU,timeout+1),
                          (resource.RLIMIT_AS,2<<30),(resource.RLIMIT_FSIZE,64<<20),
                          (resource.RLIMIT_NOFILE,256),(resource.RLIMIT_NPROC,128)]:
            hard = resource.getrlimit(kind)[1]
            n = cap if hard==resource.RLIM_INFINITY else min(cap,hard)
            resource.setrlimit(kind,(n,n))
    def blocked(reason):
        return dict(state='blocked',reason=reason)
    if (job/'cancel').exists():
        return blocked('cancelled')
    argv = _review_argv(root,language,bindings,direct)
    fds = set(bindings.values()) | set((direct or {}).values())
    try:
        # The check body is passed through an anonymous descriptor, never a
        # shell interpolated argument, script file, or recorded command line.
        with os.fdopen(os.memfd_create('check'), 'w+b') as src:
            src.write(script)
            src.seek(0)
            proc = subprocess.Popen(argv, cwd='/', env={}, stdin=src,
                stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                start_new_session=True, close_fds=True, pass_fds=tuple(fds), preexec_fn=limit)
    except (OSError, subprocess.SubprocessError):
        return blocked('isolation_unavailable')
    try:
        deadline = time.monotonic() + timeout
        log = bytearray()
        while True:
            if (job/'cancel').exists():
                return blocked('cancelled')
            if time.monotonic() >= deadline:
                return blocked('timeout')
            if not select.select([proc.stdout],[],[],0.1)[0]:
                continue
            chunk = os.read(proc.stdout.fileno(),16384)
            if not chunk:
                if proc.poll() is not None:
                    break
                time.sleep(0.02)
                continue
            log.extend(chunk)
            if len(log)>262144:
                return blocked('output_limit')
        if not log.startswith(b'VERIFY_STARTED\n'):
            return blocked('isolation_unavailable')
        if proc.returncode < 0:
            return blocked('interrupted')
        body = _review_clean(log.split(b'\n',1)[1].decode('utf-8','replace'))
        return dict(state='done',exitCode=proc.returncode,output=body)
    finally:
        # Killing bwrap tears down the PID namespace and its descendants.
        if proc.poll() is None:
            proc.kill()
        proc.wait()
        proc.stdout.close()

`;

export const executorPython =
  probePython +
  String.raw`
def _indexed_review(root,manifest,job,script,lang,secs,stack,grants):
    # A directory bind would grant more files than the host authorized.
    # Keep the same O_RDONLY handles open from pre-check through execution.
    direct,pins={},[]
    try:
        root=directory(root)
        for item in manifest["files"]:
            database=item["path"] in manifest.get("databases",[])
            virtual=relative(item["path"],database)
            folder,rel=grants.get(virtual,(root,virtual))
            folder=directory(folder)
            if database: sidecars(folder/rel)
            _,meta=entry(folder,rel)
            f=stack.enter_context(opened(folder,rel,meta))
            before=stamp(os.fstat(f.fileno()))
            require(meta.st_size==item["size"] and before==stamp(meta))
            h=hashlib.sha256()
            for chunk in iter(lambda:f.read(1<<20),b""):
                if (job/"cancel").exists():
                    return dict(state="blocked",reason="cancelled")
                require(f.tell()<=meta.st_size)
                h.update(chunk)
            require(h.hexdigest()==item["sha256"] and stamp(os.fstat(f.fileno()))==before)
            f.seek(0)
            direct[virtual]=f.fileno()
            pins.append((folder,rel,f,before,database))
        aliases={name:direct[path] for name,path in manifest["aliases"].items()}
        for folder,rel,f,before,database in pins:
            if database: sidecars(folder/rel)
        result=_review_run(None,job,script,lang,secs,aliases,direct)
        # Drop all output if any source changed, even if the model script
        # returned success and a later writer restored the original bytes.
        for folder,rel,f,before,database in pins:
            if database: sidecars(folder/rel)
            _,meta=entry(folder,rel)
            require(before==stamp(meta)==stamp(os.fstat(f.fileno())))
        return result
    except (Refuse,OSError):
        return dict(state="blocked",reason="snapshot_stale")

def execute_review(base, request, manifest):
    import hashlib, json, os, re, signal, sys, tempfile, time
    def blocked(reason):
        return dict(state='blocked',reason=reason)
    def now():
        return int(time.time()*1000)
    key, op = request.get('checkId'),request.get('op')
    lang, secs = request.get('language'),request.get('timeoutSec')
    code = request.get('script')
    if (not isinstance(key,str) or not re.fullmatch(r'[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}',key)
        or op not in ('run','poll','cancel')):
        return blocked('invalid_check')
    if op=='run':
        if (lang not in ('python','sh') or type(secs)!=int or not 1<=secs<=600 or
            not isinstance(code,str) or not code.strip() or '\0' in code):
            return blocked('invalid_check')
        try:
            script = code.encode('utf-8')
        except UnicodeError:
            return blocked('invalid_check')
        if len(script)>12288:
            return blocked('invalid_check')
        spec = dict(scriptHash=hashlib.sha256(script).hexdigest(),
                    language=lang,timeoutSec=secs,digest=manifest['digest'])
    if request.get('digest') and op!='cancel' and request['digest']!=manifest['digest']:
        return blocked('snapshot_invalid')
    if sys.platform!='linux' or not hasattr(os,'memfd_create'):
        return blocked('isolation_unavailable')
    grants=request.get('_grants',{})
    if op=='run' and _review_overlaps([base,request.get('root',base),*[folder for folder,_ in grants.values()]]):
        return blocked('isolation_unavailable')
    import fcntl
    checks = base / 'checks'
    job = checks / key
    for path in (checks,job):
        path.mkdir(mode=0o700,exist_ok=True)
        if (path.is_symlink() or not path.is_dir() or path.stat().st_uid!=os.geteuid()
            or path.stat().st_mode & 0o077):
            return blocked('invalid_check')
    started, receipt, cancelled = job/'started.json',job/'result.json',job/'cancel'
    for path in (started,receipt,cancelled,job/'lock'):
        if path.is_symlink() or (path.exists() and (not path.is_file() or path.stat().st_nlink!=1)):
            return blocked('invalid_check')
    if (job/'sql-id').exists() or (job/'sql-cancel').exists():
        return blocked('check_conflict')
    def seal(path, data):
        fd, tmp = tempfile.mkstemp(dir=job)
        with os.fdopen(fd,'w',encoding='utf-8') as f:
            json.dump(data,f,ensure_ascii=False)
            f.flush()
            os.fsync(f.fileno())
            os.fchmod(f.fileno(),0o400)
        os.replace(tmp,path)
        directory = os.open(job,os.O_DIRECTORY|os.O_RDONLY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    def read(path):
        return json.loads(path.read_text(encoding='utf-8'))
    def summary():
        result = read(receipt)
        data = result.get('output','').encode('utf-8')
        if len(data)>16384:
            result['output'] = data[:16368].decode('utf-8','ignore')+'\n[truncated]'
        return result
    if started.exists() and op!='cancel':
        old = read(started)['spec']
        if old['digest']!=manifest['digest'] or (lang and old['language']!=lang) or (op=='run' and old!=spec):
            return blocked('check_conflict')
    if receipt.exists():
        return summary()
    if op=='cancel':
        os.close(os.open(cancelled,os.O_WRONLY|os.O_CREAT|os.O_NOFOLLOW|os.O_NONBLOCK,0o600))
    # The detached supervisor holds the same open-file description until the
    # receipt is sealed. A lost SSH acknowledgement can never launch it twice.
    lock = os.open(job/'lock',os.O_RDWR|os.O_CREAT|os.O_NOFOLLOW,0o600)
    try:
        try:
            fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except BlockingIOError:
            return dict(state='running')
        if receipt.exists():
            return summary()
        if started.exists() or cancelled.exists():
            err = blocked('cancelled' if cancelled.exists() else 'interrupted')
            seal(receipt,dict(err,ended=now()))
            return summary()
        if op=='poll':
            return blocked('check_not_found')
        start = now()
        seal(started,dict(spec=spec,started=start))
        if os.fork():
            return dict(state='running',started=start)
        try:
            os.setsid()
            signal.signal(signal.SIGHUP,signal.SIG_IGN)
            # Detach inherited SSH, broker and logging pipes.
            with open(os.devnull,'r+b') as null:
                for fd in (0,1,2):
                    os.dup2(null.fileno(),fd)
            for fd in map(int,os.listdir('/proc/self/fd')):
                if fd>2 and fd!=lock:
                    try:
                        os.close(fd)
                    except OSError:
                        pass
            try:
                from contextlib import ExitStack
                with ExitStack() as stack:
                    bindings = {}
                    for item in manifest.get("large",[]):
                        cache,keyhash=shared_cache(base),item["sha256"]
                        _,meta=entry(cache,keyhash)
                        f=stack.enter_context(opened(cache,keyhash,meta))
                        require(meta.st_uid==os.geteuid() and not meta.st_mode & 0o277 and meta.st_size==item["size"])
                        digest=hashlib.sha256()
                        for chunk in iter(lambda:f.read(1<<20),b""):
                            digest.update(chunk)
                        require(digest.hexdigest()==keyhash)
                        f.seek(0)
                        bindings[item["name"]]=f.fileno()
                    if manifest.get("version")==2:
                        outcome = _indexed_review(Path(request["root"]),manifest,job,script,lang,secs,stack,grants)
                    else:
                        outcome = _review_run(base/'input',job,script,lang,secs,bindings)
            except Refuse:
                outcome = blocked('snapshot_invalid')
            except Exception:
                outcome = blocked('execution_error')
            if cancelled.exists():
                outcome = blocked('cancelled')
            seal(receipt,dict(outcome,started=start,ended=now()))
        finally:
            os._exit(0)
    except (OSError,ValueError):
        return blocked('execution_error')
    finally:
        os.close(lock)
`;
