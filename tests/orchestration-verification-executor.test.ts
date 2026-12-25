import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executorPython } from "../packages/daisy/src/orchestration/verification-executor.ts";

// Use the same in-memory helper as the transport. Never connect to a QG host.
const python = process.platform === "win32" ? "python" : "python3";
const unavailable = spawnSync(python, ["-I", "-V"]).status !== 0;
const local = { skip: unavailable ? "No Python runtime" : false };
const linux = {
  skip:
    unavailable || process.platform !== "linux" ? "Linux-only executor" : false,
};

function check(body: string) {
  const dir = mkdtempSync(join(tmpdir(), "verification-executor-"));
  try {
    const result = spawnSync(python, ["-I", "-"], {
      input:
        executorPython +
        String.raw`
import hashlib, json, os, sys, time, uuid
from pathlib import Path
base = Path.cwd()
(base / 'input').mkdir(mode=0o700)
(base / 'input' / 'data').write_bytes(b'4')
digest = hashlib.sha256(b'4').hexdigest()
manifest = dict(files=[dict(path='data',size=1,sha256=digest)],digest=digest)
req = dict(op='run',checkId=str(uuid.uuid4()),language='python',script="print(4)",timeoutSec=4)
def call(**args):
    return execute_review(base,dict(req,**args),manifest)
def wait():
    for i in range(150):
        result = call(op='poll')
        if result['state'] != 'running':
            return result
        time.sleep(0.05)
    raise AssertionError('stalled executor')
` +
        body,
      cwd: dir,
      timeout: 15_000,
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(
      result.status,
      0,
      result.stderr || result.error?.message || "",
    );
    return result.stdout;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test(
  "verification refuses invalid jobs before touching the checks directory",
  local,
  () => {
    check(String.raw`
for bad in [dict(checkId='../x'),dict(op='bogus'),dict(language='js'),dict(script=''),
            dict(timeoutSec=True),dict(timeoutSec=601),dict(script='x'*12289)]:
    assert call(**bad)['reason']=='invalid_check', bad
assert not (base / 'checks').exists()
assert call(digest='0'*64)['reason']=='snapshot_invalid'
if sys.platform != 'linux':
    assert call()['reason']=='isolation_unavailable'
else:
    assert call(root='/usr/bin/project')['reason']=='isolation_unavailable'
`);
  },
);

test(
  "verification mounts runtime and frozen input only, with private writable temporary storage",
  local,
  () => {
    check(String.raw`
argv = _review_argv(base / 'input','python')
assert argv[0]=='/usr/bin/bwrap'
for arg in ['--unshare-net','--unshare-pid','--die-with-parent','--clearenv','--new-session','--cap-drop']:
    assert arg in argv
assert '--bind' not in argv
assert 'PYTHONPATH' not in argv
assert '-I' in argv
for i, x in enumerate(argv):
    if x in ('--ro-bind','--ro-bind-try'):
        src,dst = argv[i+1:i+3]
        assert src in ['/usr/bin','/usr/lib','/usr/lib64','/bin','/lib','/lib64',str(base/'input')]
        if dst=='/input':
            assert src == str(base/'input')
assert argv[argv.index('--chdir')+1]=='/work'
assert {'/work','/tmp'} <= {argv[i+1] for i,x in enumerate(argv) if x=='--tmpfs'}
assert 'sensitive-value' not in _review_clean("Authorization: Bearer sensitive-value\nAPI_KEY=sensitive-value")
assert 'sensitive-value' not in _review_clean('{"password":"sensitive-value"}')
assert 'sensitive-value' not in _review_clean('ok\n-----BEGIN RSA PRIVATE KEY-----\nsensitive-value\n-----END RSA PRIVATE KEY-----\nok')
assert 'sensitive-value' not in _review_clean('to\x1b[31mken\x1b[0m = sensitive-value')
assert len(_review_clean('z'*262144)) < 64
assert 'visible' in _review_clean('visible\npassword=hidden')
assert 'sensitive-value' not in _review_clean('dcli_sensitive-value')
assert not _review_overlaps([base])
assert _review_overlaps([Path('/usr/lib/local-example')])
assert _review_overlaps([Path('/usr')])
`);
  },
);

test(
  "adaptive sandbox binds only individually pinned files under the input tree",
  local,
  () => {
    check(String.raw`
argv = _review_argv(None, 'python', {'daily':17}, {'dataset/prices.csv':17,'model.py':18})
mounts=[argv[i+1:i+3] for i,s in enumerate(argv) if s=='--ro-bind']
assert ['/proc/self/fd/17','/input/dataset/prices.csv'] in mounts
assert ['/proc/self/fd/18','/input/model.py'] in mounts
assert ['/proc/self/fd/17','/shared/daily'] in mounts
assert not any(dst=='/input' for src,dst in mounts)
assert str(base) not in ' '.join(argv)
assert '--unshare-net' in argv and '--remount-ro' in argv
`);
  },
);

test(
  "Linux detached jobs seal a single receipt across duplicates, interruption and cancellation",
  linux,
  () => {
    check(String.raw`
# A stand-in for the bwrap program tests only supervisor semantics.
def _review_argv(root, language, *args):
    return [sys.executable, '-I', '-c', "import sys,time;print('VERIFY_STARTED', flush=True);time.sleep(.3);print('api_key=sensitive-value');print(4);sys.exit(3)"]
assert call()['state']=='running'
assert call()['state']=='running'
assert call(script='print(5)')['reason']=='check_conflict'
done = wait()
assert done['state']=='done' and done['exitCode']==3, done
assert 'sensitive-value' not in done['output'] and '4' in done['output']
assert call()==done==call(op='cancel')
assert call(op='poll',language='sh')['reason']=='check_conflict'
assert call(language='sh')['reason']=='check_conflict'
assert all(b'sensitive-value' not in p.read_bytes() for p in (base/'checks').rglob('*') if p.is_file())
req['checkId']=str(uuid.uuid4())
assert call()['state']=='running'
call(op='cancel')
assert wait()['reason']=='cancelled'
req['checkId']=str(uuid.uuid4())
call(op='cancel')
assert call()['reason']=='cancelled'
req['checkId']=str(uuid.uuid4())
def _review_argv(root, language, *args):
    return [sys.executable,'-I','-c','import time;time.sleep(8)']
req['timeoutSec']=1
call()
assert wait()['reason']=='timeout'
req['checkId']=str(uuid.uuid4())
def _review_argv(root, language, *args):
    return [sys.executable,'-I','-c','print("not started")']
call()
assert wait()['reason']=='isolation_unavailable'
req['checkId']=str(uuid.uuid4())
def _review_argv(root, language, *args):
    return [sys.executable,'-I','-c','print("z"*262145)']
call()
assert wait()['reason']=='output_limit'
req['checkId']=str(uuid.uuid4())
def _review_argv(root, language, *args):
    os._exit(3)
call()
assert wait()['reason']=='interrupted'
assert call()['reason']=='interrupted'
req['checkId']=str(uuid.uuid4())
job = base / 'checks' / req['checkId']
job.mkdir(mode=0o700)
(job/'result.json').symlink_to(base/'input'/'data')
assert call(op='poll')['reason']=='invalid_check'
`);
  },
);

test(
  "real Linux sandbox cannot write to inputs, inherit host environment or reach host files",
  linux,
  (t) => {
    const out = check(String.raw`
os.environ['DAISY_SENTINEL']='hidden'
(base/'sentinel').write_text('hidden')
(base/'input'/'sitecustomize.py').write_text("open('/work/unexpected','w').close()")
req['script'] = """
import pathlib, os
assert 'DAISY_SENTINEL' not in os.environ
assert pathlib.Path.cwd().as_posix()=='/work'
assert not pathlib.Path('/work/unexpected').exists()
assert not pathlib.Path(%r).exists()
data=pathlib.Path('/input/data')
assert data.read_text()=='4'
try:
    data.write_text('5')
except OSError:
    pass
else:
    raise AssertionError('input was writable')
pathlib.Path('/work/a').write_text('yes')
pathlib.Path('/tmp/b').write_text('yes')
assert all(line.split(':')[0].strip()=='lo' for line in pathlib.Path('/proc/net/dev').read_text().splitlines()[2:])
print('passed')
""" % str(base / 'sentinel')
r = call()
if r['state']=='running':
    r = wait()
if r.get('reason')=='isolation_unavailable':
    print('unavailable')
else:
    assert r['state']=='done' and r['exitCode']==0 and 'passed' in r['output'], r
assert (base/'input'/'data').read_bytes()==b'4'
`);
    if (out.trim() === "unavailable")
      t.skip("Bubblewrap namespaces unavailable");
  },
);
