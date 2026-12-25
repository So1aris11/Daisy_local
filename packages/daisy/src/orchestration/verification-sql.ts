/**
 * Cross-platform assertions. Only trusted Python runs on the host. SQL runs
 * against new in-memory tables in a short-lived child, with no database path,
 * extension API, file functions or user-controlled command line. The parent
 * enforces a deadline even for slow SQL compilation and native functions
 * which don't invoke SQLite's progress handler.
 */
export const sqlPython = String.raw`
def execute_sql_review(base, request, manifest):
    import hashlib, json, os, subprocess, sys, time, uuid
    def blocked(reason):
        return {"state":"blocked", "reason":reason}
    def now():
        return int(time.time()*1000)
    def seal(path, value):
        tmp = path.with_suffix(".tmp")
        with tmp.open("x",encoding="ascii") as file:
            json.dump(value,file)
            file.flush()
            os.fsync(file.fileno())
        if os.name != "nt":
            tmp.chmod(0o400)
        os.replace(tmp,path)
    key = request.get("checkId", "")
    op = request.get("op")
    try:
        if str(uuid.UUID(key)) != key or op not in ("run", "poll", "cancel"):
            return blocked("sql_invalid_request")
        if request.get("digest", manifest["digest"]) != manifest["digest"]:
            return blocked("snapshot_changed")
        checks = base / "checks"
        job = checks / key
        claim, result, cancel = job/"sql-id", job/"sql-result.json", job/"sql-cancel"
        script = request.get("script", "")
        secs = request.get("timeoutSec",3)
        if op == "run" and (not script or len(script.encode())>12288 or type(secs)!=int or not 1<=secs<=600):
            return blocked("sql_invalid_request")
        spec = dict(digest=manifest["digest"],language="sql",timeoutSec=secs,
                    scriptHash=hashlib.sha256(script.encode()).hexdigest())
        checks.mkdir(mode=0o700, exist_ok=True)
        if checks.resolve() != base.resolve()/"checks" or job.resolve() != base.resolve()/"checks"/key:
            return blocked("sql_invalid_path")
        start = False
        if op != "poll":
            try:
                job.mkdir(mode=0o700)
                start = op == "run"
            except FileExistsError:
                pass
        for path in (checks,job):
            if not path.is_dir():
                return blocked("sql_unknown_check")
            if os.name!="nt" and (path.stat().st_uid!=os.geteuid() or path.stat().st_mode & 0o077):
                return blocked("sql_invalid_path")
        for path in (claim,result,cancel):
            if path.is_symlink() or (path.exists() and (not path.is_file() or path.stat().st_nlink!=1 or path.stat().st_size>4096)):
                return blocked("sql_invalid_path")
        if not start:
            if any((job/name).exists() for name in ("started.json","result.json","lock","cancel")):
                return blocked("sql_check_conflict")
            if claim.exists():
                old = json.loads(claim.read_bytes())
                if old["digest"]!=manifest["digest"] or (op=="run" and old!=spec):
                    return blocked("sql_check_conflict")
            elif result.exists():
                return blocked("sql_check_conflict")
            if cancel.exists():
                return blocked("sql_cancelled")
            if result.exists():
                return json.loads(result.read_bytes())
            if op == "cancel":
                cancel.touch(exist_ok=True)
            if cancel.exists():
                return blocked("sql_cancelled")
            if time.time() - job.stat().st_mtime > 12:
                return blocked("sql_interrupted")
            return {"state":"running"}
        seal(claim,spec)
        started = now()
        # SQL and file contents never become Python source or shell arguments.
        worker = r'''
import base64, csv, hashlib, io, json, pathlib, re, sys
def run():
    import sqlite3 as s
    root, files, script, bound = json.loads(sys.stdin.buffer.read())
    if root is not None:
        root = pathlib.Path(root)
    if not hasattr(s.Connection, "setlimit"):
        return "sql_unsupported"
    if not re.match(r"(?i)^\s*(?:select|with)\b", script):
        return "sql_invalid_query"
    db = s.connect(":memory:", cached_statements=0)
    heap = db.execute("PRAGMA hard_heap_limit=67108864").fetchone()
    if not heap or not 0 < heap[0] <= 67108864:
        return "sql_unsupported"
    db.execute("PRAGMA trusted_schema=OFF")
    db.execute("PRAGMA temp_store=MEMORY")
    db.execute("CREATE TEMP TABLE files(path TEXT PRIMARY KEY,size INTEGER,sha256 TEXT,content TEXT)")
    db.execute("CREATE TEMP TABLE csv_rows(path TEXT,row_num INTEGER,fields TEXT)")
    if not files or len(files)>1024 or sum(f["size"] for f in files)>8388608:
        return "sql_input_limit"
    csv_count = 0
    for f in files:
        rel = f["path"]
        if not 0 <= f["size"] <= 2097152:
            return "sql_input_limit"
        if not rel or ":" in rel or "\\" in rel or any(p in ("",".","..") for p in rel.split("/")):
            return "snapshot_changed"
        if root is None:
            data = base64.b64decode(bound[rel],validate=True)
        else:
            path = root / rel
            if path.resolve(strict=True) != root.parent.resolve()/"input"/rel or not path.is_file():
                return "snapshot_changed"
            with path.open("rb") as stream:
                data = stream.read(f["size"]+1)
        if len(data)!=f["size"] or hashlib.sha256(data).hexdigest()!=f["sha256"]:
            return "snapshot_changed"
        # A delivery database is never opened, attached or exposed through
        # binary-to-text conversion by the SQL assertion worker.
        text=None
        if root is not None or not data.startswith(b"SQLite format 3\0"):
            try:
                text = data.decode("utf-8-sig")
            except UnicodeDecodeError:
                pass
        db.execute("INSERT INTO files(path,size,sha256,content) VALUES (?,?,?,?)",(rel,len(data),f["sha256"],text))
        if rel.lower().endswith(".csv"):
            if text is None:
                return "sql_invalid_csv"
            try:
                for n,row in enumerate(csv.reader(io.StringIO(text,newline=""),strict=True),1):
                    csv_count += 1
                    if csv_count>30000 or len(row)>256:
                        return "sql_input_limit"
                    db.execute("INSERT INTO csv_rows(path,row_num,fields) VALUES (?,?,?)",(rel,n,json.dumps(row,ensure_ascii=False)))
            except csv.Error:
                return "sql_invalid_csv"
    db.execute("PRAGMA query_only=ON")
    for name,limit in dict(LENGTH=2200000,SQL_LENGTH=12288,COLUMN=16,EXPR_DEPTH=64,
            COMPOUND_SELECT=8,VDBE_OP=8192,FUNCTION_ARG=16,ATTACHED=0,
            LIKE_PATTERN_LENGTH=256,VARIABLE_NUMBER=0,WORKER_THREADS=0).items():
        db.setlimit(getattr(s, "SQLITE_LIMIT_"+name),limit)
    allowed = set("""abs avg ceil ceiling coalesce count dense_rank exp first_value floor glob
        ifnull iif instr json_array_length json_extract json_type json_valid lag last_value lead
        length like log lower ltrim max min nullif pow power rank round row_number rtrim sqrt
        substr substring sum total trim typeof upper""".split())
    tables = set()
    def allow(action,first,second,database,source):
        if action==s.SQLITE_READ and first in ("files","csv_rows") and database in ("temp",None):
            tables.add(first)
            return s.SQLITE_OK
        if action==s.SQLITE_SELECT or (action==s.SQLITE_FUNCTION and second in allowed):
            return s.SQLITE_OK
        return s.SQLITE_DENY
    budget = 3000
    def stop():
        nonlocal budget
        budget -= 1
        return budget<=0
    db.set_authorizer(allow)
    db.set_progress_handler(stop,1000)
    rows,failed,bad = 0,0,[]
    for row in db.execute(script):
        rows += 1
        if rows>30000:
            return "sql_result_limit"
        if type(row[0]) not in (float,int) or row[0]!=1:
            failed += 1
            if len(bad)<10:
                bad.append(rows)
    if not tables:
        return "sql_missing_input"
    # No raw columns, file content, or exception strings enter the evidence log.
    return dict(rows=rows,failed=failed,firstFailedRows=bad)
try:
    value = run()
except ImportError:
    value = "sql_unsupported"
except MemoryError:
    value = "sql_resource_limit"
except Exception:
    value = "sql_invalid_query"
print(json.dumps(value))
'''
        folder,bound=str(base/"input"),{}
        if manifest.get("version")==2:
            # Never hand a workspace path to the SQL worker. Pin exactly
            # the small, verified bytes the bounded in-memory query sees.
            import base64
            folder=None
            files=manifest["files"]
            if not files or sum(f["size"] for f in files)>8388608 or any(f["size"]>2097152 for f in files):
                data=blocked("sql_input_limit")
                seal(result,data)
                return data
            try:
                root=directory(Path(request["root"]))
                for item in files:
                    rel=item["path"]
                    database=rel in manifest.get("databases",[])
                    if database: sidecars(root/rel)
                    raw=contents(root,rel,2097152)
                    if database: sidecars(root/rel)
                    require(hashlib.sha256(raw).hexdigest()==item["sha256"])
                    bound[rel]=base64.b64encode(raw).decode("ascii")
            except (Refuse,OSError):
                data=blocked("snapshot_stale")
                seal(result,data)
                return data
        payload = json.dumps([folder,manifest["files"],script,bound]).encode()
        deadline = time.monotonic()+min(3,secs)
        env = {k: os.environ[k] for k in ("SystemRoot","WINDIR") if k in os.environ}
        with subprocess.Popen([sys.executable,"-I","-S","-B","-c",worker],stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,close_fds=True,
                env=env,cwd=os.path.dirname(sys.executable)) as proc:
            while True:
                if cancel.exists() or time.monotonic() >= deadline:
                    proc.kill()
                    proc.wait()
                    data = blocked("sql_cancelled" if cancel.exists() else "sql_timeout")
                    break
                try:
                    out,_ = proc.communicate(input=payload,timeout=0.1)
                    value = json.loads(out) if proc.returncode==0 else "sql_resource_limit"
                    if isinstance(value,str):
                        data = blocked(value)
                    else:
                        code = int(not value["rows"] or value["failed"]>0)
                        data = dict(state="done",exitCode=code,output=json.dumps(value))
                    break
                except subprocess.TimeoutExpired:
                    payload = None
        if cancel.exists():
            data = blocked("sql_cancelled")
        data.update(started=started,ended=now())
        seal(result,data)
        return blocked("sql_cancelled") if cancel.exists() else data
    except (OSError, KeyError, TypeError, AttributeError, ValueError, subprocess.SubprocessError):
        return blocked("sql_unavailable")
`;
