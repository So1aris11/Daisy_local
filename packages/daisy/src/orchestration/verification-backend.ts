import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { deflateSync } from "node:zlib";
import { z } from "zod";
import { redact } from "../observe/redact.ts";
import { executorPython, probePython } from "./verification-executor.ts";
import { sqlPython } from "./verification-sql.ts";

export type VerificationRequest = {
  op: "freeze" | "compare" | "list" | "read" | "run" | "poll" | "cancel";
  root: string;
  stateDir: string;
  runId: string;
  taskId: string;
  reviewId: string;
  adaptive?: boolean;
  probeRuntime?: boolean;
  paths?: string[];
  /** Host-supplied original deliveries. A reviewer cannot extend this list. */
  deliveryPaths?: string[];
  /** Only before the first version is published. */
  resolveMissing?: boolean;
  inputs?: { name: string; path: string; sha256?: string }[];
  level?: "L1" | "L2" | "L3";
  runtime?: "python" | "sh" | "sql" | "read";
  digest?: string;
  path?: string;
  query?: string;
  metadataOnly?: boolean;
  offset?: number;
  checkId?: string;
  language?: "python" | "sh" | "sql";
  script?: string;
  timeoutSec?: number;
};
export type VerificationResult = {
  state: "running" | "done" | "blocked";
  sqlOnly?: boolean;
  digest?: string;
  files?: { path: string; sha256: string; size: number }[];
  gaps?: { path: string; reason: string }[];
  corrections?: { from: string; to: string }[];
  entries?: { path: string; kind: "file" | "directory"; size?: number }[];
  metadataOnly?: boolean;
  runtimeInfo?: {
    python: boolean;
    sh: boolean;
    sql: boolean;
    modules: string[];
  };
  text?: string;
  nextOffset?: number;
  exitCode?: number;
  output?: string;
  reason?: string;
  started?: number;
  ended?: number;
};

// One dependency-free implementation for the local host. Only the trusted helper
// runs outside the sandbox. User inputs are always data, never Python or sh text.
const snapshotPython = String.raw`
import base64, hashlib, json, os, re, shutil, stat, sys, tempfile, zlib
from pathlib import Path

class Refuse(Exception):
    pass

def require(value, reason="snapshot_invalid"):
    if not value:
        raise Refuse(reason)

def encode(data):
    return json.dumps(data, sort_keys=True, separators=(",", ":")).encode("ascii")

def sha(data):
    return hashlib.sha256(data).hexdigest()

def link(s):
    return stat.S_ISLNK(s.st_mode) or (os.name == "nt" and s.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT)

def directory(p, create=False, private=None):
    # Walk from the device root. Do not follow a workspace link into state,
    # or a link planted under a run id into another task.
    require(p.is_absolute())
    for item in [*reversed(p.parents), p]:
        require(item.name != "..")
        if create and not item.exists():
            try:
                item.mkdir(mode=0o700)
            except FileExistsError:
                pass
        meta = item.lstat()
        require(not link(meta) and stat.S_ISDIR(meta.st_mode))
        if private and os.name == "posix" and (item == private or private in item.parents):
            require(meta.st_uid == os.geteuid() and not meta.st_mode & 0o077, "snapshot_permissions")
    return p.resolve(strict=True)

def canonical(p):
    # Windows: expand 8.3 short names and actual case in the existing prefix
    # (C:\\Users\\SOLARI~1 -> C:\\Users\\Solaris11) so every equality, containment
    # and hash below sees one spelling. No link/reparse point may appear in
    # that prefix, so resolve() only normalises names. A not-yet-created tail
    # is kept as given; directory() still validates and creates it.
    require(p.is_absolute())
    existing, tail, missing = None, [], False
    for item in [*reversed(p.parents), p]:
        require(item.name != "..")
        if missing:
            tail.append(item.name)
            continue
        try:
            meta = item.lstat()
        except (FileNotFoundError, NotADirectoryError):
            missing = True
            tail.append(item.name)
            continue
        require(not link(meta), "snapshot_path")
        existing = item
    require(existing is not None)
    out = existing.resolve(strict=True)
    for name in tail:
        out = out / name
    return out

private_name = re.compile(
    r"^(?:\.env(?:\..*)?|\.(?:git|hg|svn|ssh|dsh|kimi|codex|claude|data|aws|gnupg|netrc|kube|config|docker|azure|npmrc|pypirc|git-credentials)|"
    r"id_(?:rsa|ed25519|ecdsa|dsa)(?:\..*)?|auth\.json|.*\.(?:key|pem|jks|p12|pfx|db|sqlite3?)(?:-wal|-shm)?|"
    r"(?:.*[._-])?(?:secrets?|credentials?|api[_-]?keys?|passwords?|access[_-]?token|private[_-]?key)(?:[._-].*)?)$", re.I)
private_data = re.compile(
    rb"-----BEGIN (?:[A-Z0-9 ]{1,64} )?PRIVATE KEY-----|\b(?:Bearer\s+[a-z0-9._~+/=-]{8,}|sk-[a-z0-9_-]{16,}|"
    rb"d(?:cli|dev|web)_[a-z0-9_-]{8,}|gh[pousr]_[a-z0-9]{20,}|github_pat_[a-z0-9_]{20,}|(?:AKIA|ASIA)[A-Z0-9]{16}\b)|"
    rb"""(?:api[_-]?key|password|passwd|access[_-]?token|private[_-]?key|client[_-]?secret)\s*['"]?\s*[:=]\s*['"]?[a-z0-9_./+-]{8,}""", re.I)

def db_name(value):
    return value.lower().endswith((".db",".sqlite",".sqlite3"))

def sidecars(path):
    for suffix in ("-wal","-shm","-journal"):
        try:
            Path(str(path)+suffix).lstat()
        except FileNotFoundError:
            continue
        raise Refuse("sqlite_sidecar")

def relative(value, database=False):
    require(isinstance(value, str) and 0 < len(value) <= 512 and
            not re.search(r"[\\:\x00-\x1f\x7f]", value), "snapshot_path")
    parts = value.split("/")
    require(len(parts) <= 40, "snapshot_path")
    for n,part in enumerate(parts):
        checked = part.rsplit(".",1)[0] if database and n==len(parts)-1 and db_name(part) else part
        require(part and not part.endswith((".", " ")) and len(part) <= 255 and
                checked and not private_name.fullmatch(checked), "snapshot_path")
        if os.name == "nt":
            require(not re.match(r"^(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\.|$)",part,re.I), "snapshot_path")
    return value

def entry(root, rel):
    # Inspect every ancestor. In addition, on Linux pin each one via openat
    # and on Windows verify the final name and identity of the opened handle.
    path = root
    for name in rel.split("/"):
        path = path / name
        meta = path.lstat()
        require(not link(meta), "snapshot_path")
    require(path.resolve(strict=True) == path, "snapshot_path")
    return path, meta

def opened(root, rel, meta):
    require(stat.S_ISREG(meta.st_mode) and meta.st_nlink == 1, "snapshot_path")
    if os.name == "nt":
        import ctypes, msvcrt
        from ctypes.wintypes import HANDLE
        f = (root / rel).open("rb")
        buf = ctypes.create_unicode_buffer(32768)
        n = ctypes.windll.kernel32.GetFinalPathNameByHandleW(
            HANDLE(msvcrt.get_osfhandle(f.fileno())), buf, len(buf), 0)
        require(0 < n < len(buf) and Path(buf.value) == root / rel, "snapshot_path")
    else:
        flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY
        fd = os.open(root, flags)
        try:
            *parents, name = rel.split("/")
            for part in parents:
                nxt = os.open(part, flags, dir_fd=fd)
                os.close(fd)
                fd = nxt
            f = os.fdopen(os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd), "rb")
        finally:
            os.close(fd)
    require(os.path.samestat(meta, os.fstat(f.fileno())), "snapshot_path")
    return f

def contents(root, rel, limit):
    path, meta = entry(root, rel)
    require(meta.st_size <= limit, "snapshot_limit")
    with opened(root, rel, meta) as f:
        start = os.fstat(f.fileno())
        data = f.read(meta.st_size + 1)
        end = os.fstat(f.fileno())
    # Windows lstat and fstat may report different ctimes for the same file.
    # Compare like with like and pin both file identities across the read.
    require(len(data) == end.st_size == meta.st_size and
            stamp(meta) == stamp(path.lstat()) and stamp(start) == stamp(end))
    return data

def stamp(s):
    return (s.st_dev,s.st_ino,s.st_nlink,s.st_size,s.st_mtime_ns,s.st_ctime_ns)

def shared_cache(base):
    return directory(base.parents[1]/"shared", create=True, private=base.parents[2])

def snapshot(base, digest, source, adaptive=False):
    try:
        base = directory(base, private=base.parents[2])
        manifest = json.loads(contents(base, "manifest.json", 2 << 20))
        actual = manifest.pop("digest")
        require(sha(encode(manifest)) == actual and manifest["source"] == source)
        require(digest is None or actual == digest)
        require(manifest["version"] == (2 if adaptive else 1))
        if adaptive:
            manifest["digest"] = actual
            return manifest
        stored = directory(base / "input")
        data = scan(stored, manifest["roots"])
        require(all(manifest[k] == v for k,v in data.items()))
        # Reject extra files alongside individual roots too. Otherwise such
        # files could be visible to a script via the read-only input mount.
        entries = set(manifest["dirs"]) | {item["path"] for item in manifest["files"]}
        parents = {str(p.as_posix()) for rel in entries for p in Path(rel).parents}
        for parent in parents | set(manifest["dirs"]):
            folder = stored / parent
            with os.scandir(folder) as names:
                for item in names:
                    rel = (Path(parent) / item.name).as_posix()
                    require(rel in entries or rel in parents)
        manifest["digest"] = actual
        return manifest
    except Exception:
        raise Refuse("snapshot_invalid")

def authorized(req,state):
    return {}

def verify_pins(manifest,inputs):
    for item in inputs:
        require(any(f["path"]==item["path"] and (not item.get("sha256") or f["sha256"]==item["sha256"])
            for f in manifest["files"]),"input_hash_mismatch")
`;

const scanPython = String.raw`
def scan(root, roots, target=None, adaptive=False, inspect=False, grants=None, databases=()):
    files, dirs, executable, visited = [], [], [], set()
    remaining = 128 << 20
    def walk(rel):
        nonlocal remaining
        is_db=adaptive and rel in databases
        relative(rel,is_db)
        require(len(visited) < 2048, "snapshot_limit")
        key = os.path.normcase(rel)
        require(key not in visited, "snapshot_path")
        visited.add(key)
        path, meta = entry(root, rel)
        if is_db:
            require(stat.S_ISREG(meta.st_mode),"snapshot_path")
            sidecars(path)
            if inspect: sqlite_guard(root,rel,path,meta)
        if stat.S_ISDIR(meta.st_mode):
            dirs.append(rel)
            if target:
                (target / rel).mkdir(parents=True, exist_ok=True)
            with os.scandir(path) as entries:
                for child in entries:
                    walk(rel + "/" + child.name)
            return
        require(len(files) < 1024, "snapshot_limit")
        if adaptive:
            digest = stream_hash(root,rel,inspect=inspect,adaptive=True,database=is_db)
            if is_db: sidecars(path)
            require(stamp(meta)==stamp(path.lstat()),"snapshot_stale")
            files.append({"path":rel,"sha256":digest,"size":meta.st_size})
        else:
            data = contents(root, rel, min(remaining, 32 << 20))
            remaining -= len(data)
            files.append({"path":rel,"sha256":sha(data),"size":len(data)})
        if meta.st_mode & 0o111:
            executable.append(rel)
        if target:
            # Verify once, before copying any bytes. All subsequent reads
            # are checked against these exact hashes.
            require(not private_data.search(data), "snapshot_sensitive")
            dest = target / rel
            dest.parent.mkdir(parents=True, exist_ok=True)
            with dest.open("xb") as out:
                out.write(data)
            dest.chmod(0o555 if meta.st_mode & 0o111 else 0o444)
    for rel in roots:
        before = len(files)
        walk(rel)
        require(len(files) > before, "snapshot_empty")
    for virtual,(folder,rel) in (grants or {}).items():
        folder=directory(folder)
        p,meta=entry(folder,rel)
        digest=stream_hash(folder,rel,inspect=inspect,adaptive=True)
        require(stamp(meta)==stamp(p.lstat()),"snapshot_stale")
        files.append({"path":virtual,"sha256":digest,"size":meta.st_size})
    return {"files":sorted(files,key=lambda item:item["path"]), "dirs":sorted(dirs),
            "executable":sorted(executable)}

# A byte prefilter keeps multi-GB numeric inputs off the full regex path.
# Each alternative of private_data starts with one of these literal prefixes.
secret_prefixes = (b"-----begin",b"bearer",b"sk-",b"dcli_",b"ddev_",b"dweb_",
    b"ghp_",b"gho_",b"ghu_",b"ghs_",b"ghr_",b"github_pat_",b"akia",b"asia",
    b"api",b"passw",b"access",b"private",b"client")

def stream_hash(root, rel, out=None, inspect=False, adaptive=False, consume=None,database=False):
    path, meta = entry(root, rel)
    require(adaptive or meta.st_size <= 512<<20, "snapshot_limit")
    with opened(root, rel, meta) as f:
        before = os.fstat(f.fileno())
        digest, size, tail = hashlib.sha256(), 0, b""
        while True:
            chunk = f.read(1<<20)
            if not chunk: break
            if not size and inspect and adaptive:
                require(database==chunk.startswith(b"SQLite format 3\0"), "sqlite_invalid")
            size += len(chunk)
            require(size <= meta.st_size, "snapshot_stale")
            if inspect:
                sample = tail + chunk
                # Same content guard across chunk boundaries. Reject unbounded
                # whitespace after a sensitive prefix rather than skipping it.
                lower = sample.lower()
                if not adaptive or any(prefix in lower for prefix in secret_prefixes):
                    require(not private_data.search(sample), "snapshot_sensitive")
                tail = sample[-1024:]
                if re.search(rb"(?:bearer|api[_-]?key|password|passwd|access[_-]?token|private[_-]?key|client[_-]?secret)[\s'\"=:]*$",sample[-2048:],re.I):
                    require(not re.search(rb"[\s'\"=:]{512}$",tail),"snapshot_sensitive")
            digest.update(chunk)
            if out: out.write(chunk)
            if consume: consume(chunk)
        after = os.fstat(f.fileno())
        require(size==meta.st_size and stamp(meta)==stamp(path.lstat()) and stamp(before)==stamp(after),"snapshot_stale")
        return digest.hexdigest()

def directory_hash(root,rel):
    path,meta=entry(root,rel)
    require(stat.S_ISDIR(meta.st_mode))
    found=[]
    with os.scandir(path) as names:
        for item in names:
            require(len(found)<2048,"snapshot_limit")
            found.append(item.name)
    return sha(encode(sorted(found)))

def same_source(root, manifest, grants=None, inspect=False):
    try:
        data = scan(directory(root), manifest["roots"], adaptive=manifest["version"]==2,grants=grants,inspect=inspect,databases=manifest.get("databases",[]))
        for folder,expected in manifest.get("trees",{}).items():
            require(directory_hash(root,folder)==expected)
        for item in manifest.get("large",[]):
            require(stream_hash(root,item["path"])==item["sha256"])
        require(all(manifest[k] == v for k,v in data.items()))
    except (Refuse, OSError):
        raise Refuse("snapshot_stale")
`;

const freezePython = String.raw`
def selected(paths, adaptive=False):
    require(isinstance(paths,list) and (0 if adaptive else 1) <= len(paths) <= (116 if adaptive else 100), "snapshot_paths")
    roots = []
    for rel in sorted(set(relative(p) for p in paths)):
        require(not adaptive or rel.split("/")[0].casefold()!="@shared","snapshot_path")
        if not any(rel.startswith(p + "/") for p in roots):
            roots.append(rel)
    return roots

def preflight(runtime):
    if runtime in ("python","sh"):
        require(sys.platform=="linux" and hasattr(os,"memfd_create") and
                all(os.access(p,os.X_OK) for p in ("/usr/bin/bwrap","/bin/sh","/usr/bin/python3")), "isolation_unavailable")
    if runtime=="sql":
        try:
            import sqlite3
            require(hasattr(sqlite3.Connection, "setlimit"), "sql_unsupported")
        except ImportError:
            raise Refuse("sql_unavailable")

def sql_preflight(folder,files):
    import csv,io
    require(sum(f["size"] for f in files)<=8388608 and all(f["size"]<=2097152 for f in files),"sql_input_limit")
    rows=0
    for item in files:
        if item["path"].lower().endswith(".csv"):
            try:
                data=contents(folder,item["path"],2097152)
                require(sha(data)==item["sha256"],"snapshot_stale")
                text=data.decode("utf-8-sig")
                for row in csv.reader(io.StringIO(text,newline=""),strict=True):
                    rows+=1
                    require(rows<=30000 and len(row)<=256,"sql_input_limit")
            except (UnicodeError,csv.Error):
                raise Refuse("sql_invalid_csv")

def cache_blob(base,root,rel,expected):
    cache = shared_cache(base)
    actual = stream_hash(root,rel)
    require(not expected or actual==expected,"input_hash_mismatch")
    dest = cache/actual
    # Lock the private cache directory across publishers. No partial file or
    # replacement of an open object during concurrent preflight.
    import fcntl
    lock = os.open(cache,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
    try:
        fcntl.flock(lock,fcntl.LOCK_EX)
        if not dest.exists():
            publish_blob(cache,dest,root,rel,actual)
    finally:
        os.close(lock)
    require(stream_hash(cache,actual)==actual,"snapshot_invalid")
    return actual

def publish_blob(cache,dest,root,rel,actual):
    if not dest.exists():
        fd,tmp = tempfile.mkstemp(dir=cache)
        try:
            with os.fdopen(fd,"wb") as out:
                require(stream_hash(root,rel,out,True)==actual,"snapshot_stale")
                out.flush()
                os.fchmod(out.fileno(),0o400)
            os.replace(tmp,dest)
        finally:
            Path(tmp).unlink(missing_ok=True)

def shared_files(base,root,roots,req):
    large, total = [], 0
    runtime = req.get("runtime")
    preflight(runtime)
    for item in req.get("inputs",[]):
        rel = relative(item["path"])
        require(re.fullmatch(r"[a-zA-Z][a-zA-Z0-9_.-]{0,63}",item["name"]), "snapshot_path")
        path,meta = entry(root,rel)
        state = base.parents[2]
        require(state!=path and state not in path.parents and stat.S_ISREG(meta.st_mode),"snapshot_path")
        if meta.st_size <= 32<<20:
            roots.append(rel)
            continue
        total += meta.st_size
        require(meta.st_size<=512<<20 and total<=1<<30,"snapshot_limit")
        require(runtime not in ("sql","read") and not any(rel==r or rel.startswith(r+"/") for r in roots),"input_scope_conflict")
        preflight("python")
        actual = cache_blob(base,root,rel,item.get("sha256"))
        large.append(dict(name=item["name"],path=rel,size=meta.st_size,sha256=actual))
    return large

def publish(base, root, roots, source, large, inputs, adaptive=False,grants=None,delivery=None):
    # Copy under a unique sibling. A crash, competing broker request or missing
    # input cannot publish a partial version or replace a prior snapshot.
    stage = Path(tempfile.mkdtemp(dir=base.parent))
    try:
        if adaptive:
            data=delivery or dict(scan(directory(root), roots, adaptive=True, inspect=True,grants=grants),roots=roots)
            manifest = dict(data, source=source, version=2, aliases={i["name"]:i["path"] for i in inputs})
        else:
            target = stage / "input"
            target.mkdir()
            manifest = dict(scan(directory(root), roots, target), roots=roots, source=source, version=1)
        if large:
            manifest["large"]=large
        for item in inputs:
            require(any(f["path"]==item["path"] and (not item.get("sha256") or item["sha256"]==f["sha256"]) for f in manifest["files"]+large), "input_hash_mismatch")
        same_source(root, manifest, grants)
        manifest["digest"] = sha(encode(manifest))
        file = stage / "manifest.json"
        file.write_bytes(encode(manifest))
        file.chmod(0o400)
        try:
            stage.rename(base)
        except OSError:
            if not base.exists():
                raise
    finally:
        if stage.exists():
            def cleanup(fn, name, exc):
                os.chmod(name, 0o600)
                fn(name)
            shutil.rmtree(stage, onerror=cleanup)

def capabilities(base,root,files,required,grants):
    info=dict(python=False,sh=False,sql=False,modules=[])
    try:
        require(not grants,"input_scope_conflict")
        preflight("sql")
        sql_preflight(root,files)
        info["sql"]=True
    except (Refuse,OSError):
        if required=="sql": raise
    try:
        preflight("python")
        require(not _review_overlaps([base,root,*[p for p,_ in grants.values()]]),"isolation_unavailable")
        # Probe the actual isolated interpreter, without any project imports.
        info["sh"]=_review_run(None,base,b"exit 0","sh",5,{}).get("exitCode")==0
        if info["sh"]:
            script=b"""import importlib
for name in 'numpy pandas pyarrow polars duckdb scipy sklearn openpyxl'.split():
    try:
        importlib.import_module(name)
        print(name)
    except Exception:
        pass
"""
            probe=_review_run(None,base,script,"python",20,{})
            info["python"]=probe.get("exitCode")==0
            if info["python"]:
                info["modules"]=[m for m in probe["output"].splitlines()
                    if m in "numpy pandas pyarrow polars duckdb scipy sklearn openpyxl".split()]
    except (Refuse,OSError):
        pass
    if required in ("python","sh"): require(info[required],"isolation_unavailable")
    return info

def freeze(req,base,root,state,grants,bound,source,adaptive):
    inputs=req.get("inputs",[])
    partial=adaptive and "deliveryPaths" in req
    roots = selected(([] if partial else req["paths"])+([i["path"] for i in inputs] if adaptive else []),adaptive)
    for name in roots:
        scope = root / name
        require(scope != state and state not in scope.parents and scope not in state.parents, "snapshot_path")
    directory(base.parent, create=True, private=state)
    runtime=req.get("runtime")
    if adaptive:
        root=directory(root)
        inputs=inputs+bound
        aliases={i["name"]:i["path"] for i in inputs}
        require(len(aliases)==len(inputs),"input_scope_conflict")
        existing=base.exists()
        spec=sha(encode([sorted(req["paths"]),sorted(req["deliveryPaths"])])) if partial else None
        if not existing:
            delivery=delivery_index(root,state,roots,grants,req,spec) if partial else None
            publish(base,root,roots,source,[],inputs,True,grants,delivery)
        manifest=snapshot(base,None,source,True)
        require(manifest.get("deliverySpec")==spec and (partial or roots==manifest["roots"]) and aliases==manifest["aliases"])
        files=manifest["files"]
        verify_pins(manifest,inputs)
        if existing: same_source(root,manifest,grants,inspect=True)
        result=dict(state="done",digest=manifest["digest"],files=files)
        if partial:
            result.update(gaps=manifest["gaps"],corrections=manifest["corrections"])
        if req.get("probeRuntime",True):
            result["runtimeInfo"]=capabilities(base,root,files,runtime,grants)
        else:
            # A scope extension reuses the interpreter import probe. SQL
            # capacity, in contrast, depends on the new files themselves.
            preflight(runtime)
            if runtime=="sql":
                require(not grants,"input_scope_conflict")
                sql_preflight(root,files)
        return result
    large=shared_files(base,directory(root),roots,req)
    roots=selected(roots)
    if not base.exists():
        publish(base, root, roots, source, large, inputs)
    manifest = snapshot(base, None, source)
    require(roots == manifest["roots"] and large==manifest.get("large",[]), "snapshot_invalid")
    files=manifest["files"]+[{k:f[k] for k in ("path","size","sha256")} for f in large]
    for item in inputs:
        require(any(f["path"]==item["path"] and (not item.get("sha256") or item["sha256"]==f["sha256"]) for f in files), "input_hash_mismatch")
    if runtime=="sql" or (not runtime and sys.platform!="linux" and req.get("level") in ("L2","L3")):
        preflight("sql")
        sql_preflight(base/"input",files)
    elif large or runtime in ("python","sh") or (not runtime and sys.platform=="linux" and req.get("level") in ("L2","L3")):
        # Probe the real namespace and mounts with a fixed no-op. No
        # user-supplied verifier or project module runs during preflight.
        try:
            preflight(runtime or "python")
            require(not _review_overlaps([base,root]),"isolation_unavailable")
            from contextlib import ExitStack
            with ExitStack() as stack:
                bindings = {}
                for item in large:
                    cache=shared_cache(base)
                    _,meta=entry(cache,item["sha256"])
                    f=stack.enter_context(opened(cache,item["sha256"],meta))
                    bindings[item["name"]]=f.fileno()
                result=_review_run(base/"input",base,b"exit 0" if runtime=="sh" else b"pass",runtime or "python",5,bindings)
                require(result.get("exitCode")==0,"isolation_unavailable")
        except (Refuse,OSError):
            if runtime or large:
                raise Refuse("isolation_unavailable")
            preflight("sql")
            sql_preflight(base/"input",files)
            return dict(state="done",digest=manifest["digest"],files=files,sqlOnly=True)
    return dict(state="done", digest=manifest["digest"], files=files)
`;

const inspectionPython = String.raw`
def discover(root, state, req, digest):
    # Only names and sizes in this one folder. Discovery never grants access.
    from contextlib import ExitStack
    folder=req.get("path",".")
    require(folder=="." or not any(p.startswith(".") for p in folder.split("/")),"snapshot_path")
    require(folder.split("/")[0].casefold()!="@shared","snapshot_path")
    root=directory(root)
    path,meta=(root,root.lstat()) if folder=="." else entry(root,relative(folder))
    require(stat.S_ISDIR(meta.st_mode) and path!=state and state not in path.parents,"snapshot_path")
    query=req.get("query","").casefold()
    matches=[]
    with ExitStack() as stack:
        source=path
        if os.name=="posix":
            source=os.open(path,os.O_RDONLY|os.O_NOFOLLOW|os.O_DIRECTORY)
            stack.callback(os.close,source)
            require(os.path.samestat(meta,os.fstat(source)),"snapshot_path")
        with os.scandir(source) as children:
            for child in children:
                if child.name.startswith(".") or query not in child.name.casefold(): continue
                try:
                    rel=relative(child.name if folder=="." else folder+"/"+child.name)
                    if rel.split("/")[0].casefold()=="@shared":continue
                    p,s=entry(root,rel)
                    if p==state or state in p.parents or p in state.parents: continue
                    if stat.S_ISDIR(s.st_mode):
                        matches.append(dict(path=rel,kind="directory"))
                    elif stat.S_ISREG(s.st_mode) and s.st_nlink==1:
                        matches.append(dict(path=rel,kind="file",size=s.st_size))
                except (Refuse,OSError): continue
                require(len(matches)<=50000,"snapshot_limit")
        require(os.path.samestat(meta,path.lstat()),"snapshot_stale")
    matches.sort(key=lambda x:x["path"])
    offset=req.get("offset",0)
    result=dict(state="done",entries=matches[offset:offset+100])
    if digest is not None: result["digest"]=digest
    if offset+100<len(matches): result["nextOffset"]=offset+100
    return result

def indexed_read(root,item,req,digest,grants):
    import codecs
    offset=req.get("offset",0)
    decoder=codecs.getincrementaldecoder("utf8")()
    metadata=req.get("metadataOnly",False)
    page,length="",0
    def consume(data):
        nonlocal page,length,metadata
        if metadata: return
        try:
            text=decoder.decode(data,final=not data)
            if "\0" in text:
                metadata=True
                return
            start=max(0,offset-length)
            page+=text[start:start+8000-len(page)]
            length+=len(text)
        except UnicodeError:
            metadata=True
    try:
        folder,rel=grants.get(item["path"],(root,item["path"]))
        folder=directory(folder)
        if db_name(rel):
            sidecars(folder/rel)
            metadata=True
        actual=stream_hash(folder,rel,adaptive=True,consume=consume)
        if db_name(rel): sidecars(folder/rel)
        require(actual==item["sha256"])
    except (Refuse,OSError):
        raise Refuse("snapshot_stale")
    consume(b"")
    if metadata:
        return dict(state="done",digest=digest,metadataOnly=True,text="",files=[item])
    require(offset==0 or offset<length,"snapshot_offset")
    result=dict(state="done",digest=digest,text=page)
    if offset+8000<length: result["nextOffset"]=offset+8000
    return result
`;

const transportPython = String.raw`
def handle(req):
    os.umask(0o077)
    op = req["op"]
    adaptive=req.get("adaptive",False)
    root = Path(req["root"])
    state = Path(req["stateDir"])
    require(root.is_absolute() and state.is_absolute() and ".." not in root.parts + state.parts, "snapshot_path")
    require(root != Path(root.anchor) and root != state and state not in root.parents, "snapshot_path")
    if os.name == "nt":
        # Use extended-length paths for nested review ids on Windows. Never
        # accept UNC or device paths handed to us by a workspace.
        require(all(re.fullmatch(r"[A-Za-z]:",p.drive) for p in (root,state)), "snapshot_path")
        root, state = (Path("\\\\?\\" + str(p)) for p in (root,state))
        root, state = (canonical(p) for p in (root,state))
        require(root != Path(root.anchor) and root != state and state not in root.parents, "snapshot_path")
    grants={} if op=="cancel" else authorized(req,state)
    identity=[os.path.normcase(str(root)),req["runId"],req["taskId"],req["reviewId"]]
    if grants: identity.append(sorted((name,str(p),rel) for name,(p,rel) in grants.items()))
    source=sha(encode(identity))
    bound=[dict(name=i["name"],path="@shared/"+i["name"],sha256=i.get("sha256")) for i in req.get("authorizedInputs",[])]
    base = state / req["runId"] / req["taskId"] / req["reviewId"]
    # Discovery before the first inspection has no on-disk index. An
    # ordinary review doesn't have a digest yet either. Never mint one here.
    if adaptive and op=="list" and not base.exists():
        return discover(root,state,req,req.get("digest"))
    if op=="list": require(req.get("digest"),"snapshot_stale")
    if op == "freeze":
        return freeze(req,base,root,state,grants,bound,source,adaptive)
    if op == "cancel":
        # An in-flight verifier must be stoppable even after input damage.
        # Cancellation is scoped to the existing host-issued job directory.
        directory(base, private=state)
        manifest = dict(digest=req["digest"])
    else:
        manifest = snapshot(base, req["digest"], source, adaptive)
        verify_pins(manifest,bound)
    if op=="list" and adaptive:
        return discover(root,state,req,manifest["digest"])
    if op == "compare":
        for item in manifest.get("large",[]):
            require(stream_hash(shared_cache(base),item["sha256"])==item["sha256"])
        same_source(root, manifest, grants)
        return dict(state="done", digest=manifest["digest"])
    if op == "read":
        name = relative(req["path"],adaptive and req["path"] in manifest.get("databases",[]))
        item = next((f for f in manifest["files"] if f["path"] == name), None)
        require(item, "snapshot_path")
        if adaptive:
            return indexed_read(root,item,req,manifest["digest"],grants)
        data = contents(base / "input", name, 32 << 20)
        require(sha(data) == item["sha256"])
        try:
            text = data.decode("utf-8")
        except UnicodeError:
            raise Refuse("snapshot_binary")
        offset = req.get("offset", 0)
        require(offset == 0 or offset < len(text), "snapshot_offset")
        result = dict(state="done",digest=manifest["digest"],text=text[offset:offset+8000])
        if offset + 8000 < len(text):
            result["nextOffset"] = offset + 8000
        return result
    if adaptive:
        req["root"]=str(root)
        req["_grants"]=grants
    if req["language"] == "sql":
        require(not grants and not manifest.get("large"),"input_scope_conflict")
        return execute_sql_review(base, req, manifest)
    return execute_review(base, req, manifest)

def main(payload):
    try:
        req = json.loads(zlib.decompress(base64.b64decode(payload)))
        result = handle(req)
    except Refuse as e:
        result = dict(state="blocked",reason=str(e))
    except FileNotFoundError:
        result = dict(state="blocked",reason="snapshot_missing")
    except Exception:
        result = dict(state="blocked",reason="verification_backend_error")
    sys.stdout.buffer.write(encode(result))
`;

const deliveryPython = String.raw`
# New delivery intake only. Extensions and replays never discover a replacement
# for a previously verified file or a pinned/shared source.
sensitive_db = re.compile(r"(?i)(?:^|[^a-z0-9])(?:auth(?:entication)?|accounts?|users?|logins?|cookies?|sessions?|wallets?|passwords?|passwd|secrets?|credentials?|tokens?|access[_-]?tokens?|api[_-]?keys?|private[_-]?keys?|bearer|keychain|oauth|browser|history|profiles?|settings?|config|private)(?:[^a-z0-9]|$)")

def identifier_words(text):
    text=re.sub(r"([A-Z]+)([A-Z][a-z])",r"\1_\2",text)
    return re.sub(r"(?<=[a-z0-9])(?=[A-Z])","_",text).casefold()

def research_column(name,context):
    if context.intersection(("label","labels","taxonomy","synonyms","text","lexicon","vocabulary","corpus","nlp","linguistics")):
        if re.fullmatch(r"(?:top_)?(?:raw|normali[sz]ed|stemmed|word|text|lemma)_tokens?",name):
            return True
    if context.intersection(("trade","trading","stock","stocks","market","quotes","intraday","equity","futures","bonds")):
        if name in ("trading_session","market_session","opening_session","closing_session","overnight_session"):
            return True
        # Short time-slot codes need both a market and an interval in the
        # table name. Identity and connection fields are never time slots.
        if context.intersection(("day","daily","hour","hourly","minute","intraday","tick")):
            return bool(re.fullmatch(r"(?!(?:id|ip|db|ui|os)_)[a-z]{2}_session",name))
    return False

def check_catalog_entry(db,name,table,sql):
    # Only a complete, declared column identifier can get a contextual
    # exemption. Never exempt an entire table, an index name or a substring.
    require(not sensitive_db.search(identifier_words(name+" "+table)),"sqlite_sensitive")
    schema=identifier_words(sql or "")
    if not sensitive_db.search(schema): return
    context=set(re.findall("[a-z0-9]+",identifier_words(table)))
    cols={identifier_words(c) for (c,) in db.execute("SELECT name FROM pragma_table_xinfo(?)",(table,))}
    safe={c for c in cols if research_column(c,context)}
    schema=re.sub(r"\b[a-z][a-z0-9_]*\b",lambda m:"_" if m[0] in safe else m[0],schema)
    require(not sensitive_db.search(schema),"sqlite_sensitive")

def sqlite_guard(root,rel,path,meta):
    # Read only the SQLite catalog. Never evaluate table rows, views, triggers
    # or expressions from the database on the host.
    try:
        import sqlite3
    except ImportError:
        raise Refuse("sqlite_unsupported")
    require(not sensitive_db.search(rel),"sqlite_sensitive")
    with opened(root,rel,meta) as f:
        h=f.read(100)
        require(len(h)==100 and h[:16]==b"SQLite format 3\0","sqlite_invalid")
        size=int.from_bytes(h[16:18],"big")
        if size==1: size=65536
        require(512<=size<=65536 and not size&(size-1) and
            size*int.from_bytes(h[28:32],"big")==meta.st_size and h[24:28]==h[92:96] and
            h[18] in (1,2) and h[19] in (1,2) and h[21:24]==b"\x40\x20\x20" and
            int.from_bytes(h[56:60],"big")==1, "sqlite_invalid")
        try:
            from contextlib import closing
            native=Path(str(path)[4:]) if os.name=="nt" else path
            uri=native.as_uri()+"?mode=ro&immutable=1"
            with closing(sqlite3.connect(uri,uri=True,timeout=0,cached_statements=0)) as db:
                db.execute("PRAGMA trusted_schema=OFF")
                db.execute("PRAGMA query_only=ON")
                db.execute("PRAGMA temp_store=MEMORY")
                db.execute("PRAGMA hard_heap_limit=67108864")
                if hasattr(db,"setlimit"):
                    db.setlimit(sqlite3.SQLITE_LIMIT_LENGTH,1<<20)
                    db.setlimit(sqlite3.SQLITE_LIMIT_ATTACHED,0)
                budget=10000
                def stop():
                    nonlocal budget
                    budget-=1
                    return budget<=0
                db.set_progress_handler(stop,1000)
                ordinary=False
                for n,(kind,name,table,sql) in enumerate(db.execute("SELECT type,name,tbl_name,sql FROM sqlite_master LIMIT 4097")):
                    require(n<4096 and kind in ("table","index") and
                        not re.search(r"(?i)\bvirtual\b",sql or ""),"sqlite_unsupported")
                    check_catalog_entry(db,name,table,sql)
                    if kind=="table" and not name.startswith("sqlite_"): ordinary=True
                require(ordinary,"sqlite_invalid")
        except (sqlite3.Error,ValueError,UnicodeError,TypeError,OverflowError):
            raise Refuse("sqlite_invalid")
        require(stamp(meta)==stamp(path.lstat()) and os.path.samestat(meta,os.fstat(f.fileno())),"snapshot_stale")
        sidecars(path)

def delivery_path(root,state,rel,database=False):
    relative(rel,database)
    parts=rel.split("/")
    require(parts[0].casefold()!="@shared" and not any(p.startswith(".") for p in parts),"snapshot_path")
    require(not re.search(r"(?i)\.(?:db|sqlite3?)-(?:wal|shm|journal)$|\.(?:duckdb|mdb|accdb|db3|sdb|dbm|leveldb|rdb|sqlite2)$",rel),"snapshot_path")
    path=root/rel
    require(path!=state and state not in path.parents and path not in state.parents,"snapshot_path")

def nearby(root,state,rel,pinned):
    # One level below the expected parent or its parent. No recursive global
    # search, fuzzy matching, symlink traversal or cross-workspace discovery.
    parent,_,name=rel.rpartition("/")
    folders=set()
    for folder in {parent,parent.rpartition("/")[0]}:
        try:
            path=root if not folder else entry(root,folder)[0]
        except FileNotFoundError:
            continue
        folders.add(folder)
        with os.scandir(path) as children:
            for n,item in enumerate(children):
                require(n<4096,"snapshot_limit")
                if not item.is_dir(follow_symlinks=False):continue
                sub=(folder+"/" if folder else "")+item.name
                try:
                    delivery_path(root,state,sub)
                    entry(root,sub)
                except (OSError,Refuse): continue
                folders.add(sub)
                require(len(folders)<=256,"snapshot_limit")
    found={}
    for folder in sorted(folders):
        candidate=(folder+"/" if folder else "")+name
        if candidate==rel or candidate in pinned: continue
        try:
            delivery_path(root,state,candidate)
            _,meta=entry(root,candidate)
        except FileNotFoundError:
            continue
        require(stat.S_ISREG(meta.st_mode) and meta.st_nlink==1,"snapshot_path")
        require(len(found)<16,"snapshot_limit")
        found[candidate]=stream_hash(root,candidate,adaptive=True,inspect=True)
        require(len(set(found.values()))==1,"snapshot_ambiguous")
    require(found,"snapshot_missing")
    path=min(found,key=lambda p:(p.count("/"),p))
    return path,found[path]

def delivery_index(root,state,pinned,grants,req,spec):
    # Named inputs are mandatory. Validate them separately and never search
    # for alternate versions of them. The delivery list is a host capability.
    for rel in pinned:
        delivery_path(root,state,rel)
        require(stat.S_ISREG(entry(root,rel)[1].st_mode),"snapshot_path")
    data=scan(root,pinned,adaptive=True,inspect=True,grants=grants)
    allowed=set(req["deliveryPaths"])
    reserved={Path(p).name.casefold() for p in pinned}
    reserved.update(Path(p).name.casefold() for _,p in grants.values())
    databases=set()
    trees={}
    gaps,corrections={},[]
    seen={item["path"]:item["sha256"] for item in data["files"]}
    def visit(original,rel):
        guarantee=None
        db=db_name(rel)
        delivery_path(root,state,rel,db and rel in allowed)
        try:
            path,meta=entry(root,rel)
        except FileNotFoundError:
            if db or rel!=original or rel not in allowed or not req.get("resolveMissing") or Path(rel).name.casefold() in reserved:
                raise
            rel,guarantee=nearby(root,state,rel,pinned)
            path,meta=entry(root,rel)
        if stat.S_ISDIR(meta.st_mode):
            require(not db and guarantee is None and len(trees)<1024,"snapshot_path")
            if rel in trees: return
            trees[rel]=directory_hash(root,rel)
            with os.scandir(path) as children:
                for n,child in enumerate(children):
                    require(n<2048,"snapshot_limit")
                    collect(original,rel+"/"+child.name)
            return
        if rel not in seen:
            require(len(seen)<1024,"snapshot_limit")
            if db: databases.add(rel)
            single=scan(root,[rel],adaptive=True,inspect=True,databases=databases)
            digest=single["files"][0]["sha256"]
            require(not guarantee or guarantee==digest,"snapshot_stale")
            data["files"].extend(single["files"])
            data["executable"].extend(single["executable"])
            seen[rel]=digest
        if guarantee:
            require(guarantee==seen[rel],"snapshot_stale")
            corrections.append({"from":original,"to":rel})
    def collect(original,rel):
        try:
            visit(original,rel)
        except Refuse as e:
            gaps.setdefault(original,str(e))
        except OSError as e:
            gaps.setdefault(original,"snapshot_missing" if isinstance(e,FileNotFoundError) else "snapshot_path")
    for name in sorted(set(req["paths"])):
        collect(name,name)
        if name not in seen and not any(p.startswith(name+"/") for p in seen) and not any(c["from"]==name for c in corrections):
            gaps.setdefault(name,"snapshot_empty")
    data["files"].sort(key=lambda item:item["path"])
    data["executable"].sort()
    return dict(data,roots=sorted(set(seen)-set(grants)),databases=sorted(databases.intersection(seen)),
        trees=trees,deliverySpec=spec,corrections=corrections,
        gaps=[dict(path=k,reason=v) for k,v in gaps.items()])
`;

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const digest = /^[0-9a-f]{64}$/;

function valid(req: VerificationRequest) {
  if (
    !["freeze", "compare", "list", "read", "run", "poll", "cancel"].includes(
      req.op,
    ) ||
    [req.adaptive, req.metadataOnly, req.probeRuntime, req.resolveMissing].some(
      (x) => x !== undefined && typeof x !== "boolean",
    ) ||
    ![req.runId, req.taskId, req.reviewId].every(
      (x) => typeof x === "string" && uuid.test(x),
    ) ||
    !req.root ||
    typeof req.root !== "string" ||
    !isAbsolute(req.root) ||
    !req.stateDir ||
    !isAbsolute(req.stateDir)
  )
    return false;
  if (req.op === "freeze")
    return (
      (!req.resolveMissing || req.deliveryPaths !== undefined) &&
      (req.deliveryPaths === undefined ||
        (req.adaptive === true &&
          Array.isArray(req.deliveryPaths) &&
          // The uncropped union of the two 100-path declarations can be
          // larger than the actual index after collapsing parent folders.
          req.deliveryPaths.length <= 200 &&
          req.deliveryPaths.every(
            (x) => typeof x === "string" && x.length <= 512,
          ))) &&
      (!req.runtime || ["python", "sh", "sql", "read"].includes(req.runtime)) &&
      (!req.inputs ||
        (Array.isArray(req.inputs) &&
          req.inputs.length <= 16 &&
          req.inputs.every(
            (i) =>
              !!i &&
              typeof i.name === "string" &&
              /^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/.test(i.name) &&
              typeof i.path === "string" &&
              i.path.length <= 512 &&
              (i.sha256 === undefined || digest.test(i.sha256)),
          ))) &&
      Array.isArray(req.paths) &&
      (req.adaptive === true || req.paths.length > 0) &&
      req.paths.length <= 100 &&
      req.paths.every((x) => typeof x === "string" && x.length <= 512)
    );
  if (req.op === "list")
    return (
      req.adaptive === true &&
      (req.digest === undefined || digest.test(req.digest)) &&
      (req.path === undefined ||
        (typeof req.path === "string" && req.path.length <= 512)) &&
      (req.query === undefined ||
        (typeof req.query === "string" && req.query.length <= 128)) &&
      (req.offset === undefined ||
        (Number.isSafeInteger(req.offset) && req.offset >= 0))
    );
  if (!req.digest || !digest.test(req.digest)) return false;
  if (req.op === "compare") return true;
  if (req.op === "read")
    return (
      (!req.metadataOnly || req.adaptive === true) &&
      typeof req.path === "string" &&
      req.path.length <= 512 &&
      (req.offset === undefined ||
        (Number.isSafeInteger(req.offset) && req.offset >= 0))
    );
  return (
    !!req.checkId &&
    uuid.test(req.checkId) &&
    !!req.language &&
    ["sql", "python", "sh"].includes(req.language) &&
    (req.op !== "run" ||
      (typeof req.script === "string" &&
        !!req.script.trim() &&
        Buffer.byteLength(req.script) <= 12288 &&
        !req.script.includes("\0") &&
        Number.isSafeInteger(req.timeoutSec ?? 120) &&
        (req.timeoutSec ?? 120) >= 1 &&
        (req.timeoutSec ?? 120) <= 600))
  );
}

function blocked(reason: string): VerificationResult {
  return { state: "blocked", reason };
}
const pack = (data: string) => deflateSync(data).toString("base64");

// The remote helper's stdout crosses an IPC boundary. Require a complete
// receipt of the right kind before the host can record positive evidence.
const returnedPath = z
  .string()
  .min(1)
  .max(1024)
  .refine(
    (path) =>
      !/[\\:\x00-\x1f\x7f]/.test(path) &&
      path.split("/").every((p) => !!p && !/[. ]$/.test(p)),
  );
const receipt = z.object({
  state: z.enum(["done", "running", "blocked"]),
  sqlOnly: z.boolean().optional(),
  reason: z
    .string()
    .regex(/^[a-z_]{1,64}$/)
    .optional(),
  digest: z.string().regex(digest).optional(),
  metadataOnly: z.literal(true).optional(),
  gaps: z
    .array(
      z.object({
        path: z.string().max(512),
        reason: z.string().regex(/^[a-z_]{1,64}$/),
      }),
    )
    .max(100)
    .optional(),
  corrections: z
    .array(z.object({ from: returnedPath, to: returnedPath }))
    .max(100)
    .optional(),
  entries: z
    .array(
      z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("directory"), path: returnedPath }),
        z.object({
          kind: z.literal("file"),
          path: returnedPath,
          size: z.number().int().nonnegative(),
        }),
      ]),
    )
    .max(100)
    .optional(),
  runtimeInfo: z
    .object({
      python: z.boolean(),
      sh: z.boolean(),
      sql: z.boolean(),
      modules: z
        .array(
          z.enum([
            "numpy",
            "pandas",
            "pyarrow",
            "polars",
            "duckdb",
            "scipy",
            "sklearn",
            "openpyxl",
          ]),
        )
        .max(8),
    })
    .optional(),
  files: z
    .array(
      z.object({
        path: returnedPath,
        size: z.number().int().nonnegative(),
        sha256: z.string().regex(digest),
      }),
    )
    .max(1040)
    .optional(),
  text: z.string().max(16000).optional(),
  nextOffset: z.number().int().positive().optional(),
  exitCode: z.number().int().optional(),
  output: z.string().max(16384).optional(),
  started: z.number().int().nonnegative().optional(),
  ended: z.number().int().nonnegative().optional(),
});

function completeReceipt(v: VerificationResult, req: VerificationRequest) {
  switch (req.op) {
    case "freeze": {
      if (!v.digest || !v.files) return false;
      const roots = req.paths ?? [];
      const pins = [...(req.inputs ?? [])];
      const files = new Map(v.files.map((f) => [f.path, f.sha256]));
      const gaps = new Set(v.gaps?.map((g) => g.path) ?? []);
      const moved = new Map(v.corrections?.map((c) => [c.from, c.to]) ?? []);
      const delivery = !!req.adaptive && req.deliveryPaths !== undefined;
      if ((v.gaps || v.corrections) && !delivery) return false;
      if (
        gaps.size !== (v.gaps?.length ?? 0) ||
        moved.size !== (v.corrections?.length ?? 0)
      )
        return false;
      if (
        [...gaps].some(
          (path) => !roots.includes(path) || pins.some((i) => i.path === path),
        )
      )
        return false;
      for (const [from, to] of moved) {
        const a = from.split("/"),
          b = to.split("/");
        const prefix = (parts: string[]) => parts.slice(0, -1).join("/");
        const parent = prefix(a),
          ancestor = prefix(a.slice(0, -1));
        if (
          !req.resolveMissing ||
          !roots.includes(from) ||
          !req.deliveryPaths?.includes(from) ||
          from === to ||
          a.at(-1) !== b.at(-1) ||
          gaps.has(from) ||
          !files.has(to) ||
          pins.some((i) => i.path === from || i.path === to) ||
          [...a, ...b].some(
            (part) => part.startsWith(".") || part.toLowerCase() === "@shared",
          ) ||
          ![parent, ancestor].some(
            (p) => p === prefix(b) || p === prefix(b.slice(0, -1)),
          ) ||
          /\.(?:db|sqlite3?)$/i.test(to)
        )
          return false;
      }
      const within = (path: string, root: string) =>
        path === root || path.startsWith(root + "/");
      return (
        files.size === v.files.length &&
        pins.every(
          (i) =>
            files.has(i.path) && (!i.sha256 || i.sha256 === files.get(i.path)),
        ) &&
        roots.every(
          (r) =>
            gaps.has(r) ||
            moved.has(r) ||
            v.files!.some((f) => within(f.path, r)),
        ) &&
        v.files.every(
          (f) =>
            (!/\.(?:db|sqlite3?)$/i.test(f.path) ||
              (delivery && req.deliveryPaths!.includes(f.path))) &&
            (pins.some((i) => f.path === i.path) ||
              roots.some((r) => within(f.path, r) || moved.get(r) === f.path)),
        )
      );
    }
    case "list": {
      const prefix = req.path && req.path !== "." ? req.path + "/" : "";
      return (
        v.digest === req.digest &&
        v.entries?.every(
          (e) =>
            e.path.startsWith(prefix) &&
            !e.path.slice(prefix.length).includes("/") &&
            e.path.split("/")[0].toLowerCase() !== "@shared",
        )
      );
    }
    case "read":
      if (v.digest !== req.digest || typeof v.text !== "string") return false;
      return v.metadataOnly
        ? !v.text &&
            v.files?.length === 1 &&
            v.files[0].path === req.path &&
            !v.nextOffset
        : !req.metadataOnly && !v.files;
    case "compare":
      return v.digest === req.digest;
    default:
      return (
        v.exitCode !== undefined &&
        v.output !== undefined &&
        v.started !== undefined &&
        v.ended !== undefined
      );
  }
}

function unpack(data: string, req: VerificationRequest): VerificationResult {
  try {
    const v = receipt.parse(JSON.parse(data));
    if (v.state === "blocked")
      return blocked(v.reason || "verification_backend_error");
    if (
      !req.adaptive &&
      ((v.files &&
        (!v.files.length || v.files.some((f) => f.size > 512 << 20))) ||
        v.entries ||
        v.metadataOnly ||
        v.runtimeInfo)
    )
      return blocked("verification_backend_error");
    if (v.state === "done" && !completeReceipt(v, req))
      return blocked("verification_backend_error");
    if (v.text) v.text = redact(v.text);
    if (v.output) v.output = redact(v.output);
    return v;
  } catch {
    return blocked("verification_backend_error");
  }
}

// Resolve an absolute executable outside the project. Isolated mode excludes
// user site packages, PYTHONPATH, and the working directory from imports.
function localPython(root: string) {
  const exe = process.platform === "win32" ? "python.exe" : "python3";
  const dirs = (process.env.PATH || "").split(delimiter);
  if (process.platform !== "win32") dirs.unshift("/usr/bin");
  return dirs
    .filter(isAbsolute)
    .map((p) => join(p, exe))
    .find(
      (p) =>
        !p.toLowerCase().startsWith(root.toLowerCase()) &&
        !p.includes("node_modules") &&
        existsSync(p),
    );
}

export async function verificationBackend(
  req: VerificationRequest,
): Promise<VerificationResult> {
  if (!valid(req)) return blocked("verification_request_invalid");
  const dynamic = ["run", "poll", "cancel"].includes(req.op);
  const fragment =
    req.op === "freeze" && process.platform === "linux"
      ? probePython
      : !dynamic
        ? ""
        : req.language === "sql"
          ? sqlPython
          : executorPython;
  const intake =
    req.op === "freeze" && req.deliveryPaths !== undefined
      ? deliveryPython
      : "";
  // Keep the SSH command bounded, including room for a full Python check.
  // The trusted fragments are selected by the operation, never by a path.
  const code = pack(
    [
      snapshotPython,
      !dynamic || !req.adaptive ? scanPython : "",
      req.op === "freeze" ? freezePython : "",
      req.op === "read" || req.op === "list" ? inspectionPython : "",
      intake,
      transportPython,
      fragment,
    ].join("\n"),
  );
  const execute = `import base64,zlib;exec(zlib.decompress(base64.b64decode('${code}')));`;
  const { op, runId, taskId, reviewId, digest, language, checkId } = req;
  const request = {
    op,
    runId,
    taskId,
    reviewId,
    digest,
    adaptive: req.adaptive,
    ...(op === "freeze"
      ? {
          paths: req.paths,
          deliveryPaths: req.deliveryPaths,
          resolveMissing: req.resolveMissing,
          inputs: req.inputs,
          runtime: req.runtime,
          level: req.level,
          probeRuntime: req.probeRuntime,
        }
      : {}),
    ...(op === "read"
      ? { path: req.path, offset: req.offset, metadataOnly: req.metadataOnly }
      : {}),
    ...(op === "list"
      ? { path: req.path, offset: req.offset, query: req.query }
      : {}),
    ...(dynamic ? { language, checkId } : {}),
    ...(op === "run"
      ? { script: req.script, timeoutSec: req.timeoutSec ?? 120 }
      : {}),
  };

  const python = localPython(req.root);
  if (!python) return blocked("python_unavailable");
  return new Promise((resolve) => {
    const child = execFile(
      python,
      ["-I", "-S", "-B", "-c", execute + "main(sys.stdin.buffer.read())"],
      {
        cwd: dirname(python),
        windowsHide: true,
        timeout: req.adaptive ? 600000 : 60000,
        maxBuffer: 3 << 20,
        encoding: "utf8",
      },
      (error, stdout) =>
        resolve(
          error
            ? blocked(
                error.code === "ENOENT"
                  ? "python_unavailable"
                  : "verification_backend_error",
              )
            : unpack(stdout, req),
        ),
    );
    child.stdin?.on("error", () =>
      resolve(blocked("verification_backend_error")),
    );
    child.stdin?.end(
      pack(
        JSON.stringify({ ...request, root: req.root, stateDir: req.stateDir }),
      ),
    );
  });
}
