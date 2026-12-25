import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { inflateSync } from "node:zlib";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import {
  verificationBackend,
  type VerificationRequest,
} from "../packages/daisy/src/orchestration/verification-backend.ts";

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "review-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "project");
  const stateDir = join(dir, "state");
  mkdirSync(join(root, "src"), { recursive: true });
  const file = join(root, "src", "example.txt");
  writeFileSync(file, "原始内容");
  const req: VerificationRequest = {
    op: "freeze",
    root,
    stateDir,
    runId: randomUUID(),
    taskId: randomUUID(),
    reviewId: randomUUID(),
    paths: ["src"],
  };
  const base = join(stateDir, req.runId, req.taskId, req.reviewId);
  const call = (
    op: VerificationRequest["op"],
    opts: Partial<VerificationRequest> = {},
  ) => verificationBackend({ ...req, op, ...opts });
  return { base, root, file, stateDir, req, call };
}

test("freeze selects files including untracked names, binds their contents and does not replace a published version", async (t) => {
  const { call, root, file } = setup(t);
  const first = await call("freeze");
  assert.equal(first.state, "done", first.reason ?? first.state);
  const digest = first.digest!;
  assert.match(digest, /^[0-9a-f]{64}$/);
  assert.deepEqual(first.files, [
    {
      path: "src/example.txt",
      sha256: createHash("sha256").update(readFileSync(file)).digest("hex"),
      size: 12,
    },
  ]);
  writeFileSync(join(root, "other"), "unrelated");
  assert.equal((await call("compare", { digest })).state, "done");
  writeFileSync(join(root, "src", "new"), "");
  assert.equal((await call("compare", { digest })).reason, "snapshot_stale");
  rmSync(join(root, "src", "new"));
  writeFileSync(file, "替换内容");
  assert.equal((await call("compare", { digest })).reason, "snapshot_stale");
  assert.equal((await call("freeze")).digest, digest);
  assert.equal((await call("freeze", { paths: ["other"] })).state, "blocked");
  assert.equal(
    (await call("read", { digest, path: "src/example.txt" })).text,
    "原始内容",
  );
  assert.equal(
    (await call("read", { digest, path: "other" })).state,
    "blocked",
  );
  assert.equal(
    (await call("read", { digest, path: "../manifest.json" })).state,
    "blocked",
  );
  assert.equal(
    (await call("read", { path: "src/example.txt" })).state,
    "blocked",
  );
  renameSync(file, join(root, "moved"));
  assert.equal((await call("compare", { digest })).reason, "snapshot_stale");
});

test("read pages are from the sealed version even after the original directory disappears", async (t) => {
  const { call, root, file } = setup(t);
  writeFileSync(file, "数".repeat(8000) + "据");
  const { digest } = await call("freeze");
  rmSync(root, { force: true, recursive: true });
  const first = await call("read", { digest, path: "src/example.txt" });
  assert.equal(first.text?.length, 8000);
  assert.equal(first.nextOffset, 8000);
  const last = await call("read", {
    digest,
    path: "src/example.txt",
    offset: first.nextOffset,
  });
  assert.equal(last.text, "据");
  assert.equal(last.nextOffset, undefined);
  assert.equal(
    (await call("read", { digest, path: "src/example.txt", offset: 8001 }))
      .state,
    "blocked",
  );
  assert.equal((await call("compare", { digest })).reason, "snapshot_stale");
});

test("concurrent requests publish one snapshot and reject unknown content or digest", async (t) => {
  const { call, base } = setup(t);
  const [first, second] = await Promise.all([call("freeze"), call("freeze")]);
  assert.equal(first.state, "done", first.reason ?? first.state);
  assert.deepEqual(first, second);
  const { digest } = first;
  assert.equal(
    (await call("compare", { digest: "9".repeat(64) })).reason,
    "snapshot_invalid",
  );
  writeFileSync(join(base, "input", "extra"), "added");
  assert.equal((await call("compare", { digest })).reason, "snapshot_invalid");
});

test("integrity failure cannot be overwritten or used as evidence", async (t) => {
  const { call, base } = setup(t);
  const { digest } = await call("freeze");
  const target = join(base, "input", "src", "example.txt");
  chmodSync(target, 0o600);
  writeFileSync(target, "edited");
  for (const op of ["compare", "read", "freeze", "run"] as const)
    assert.equal(
      (
        await call(op, {
          digest,
          path: "src/example.txt",
          language: "sql",
          checkId: randomUUID(),
          script: "select 1",
        })
      ).reason,
      "snapshot_invalid",
    );
});

test("do not publish partial snapshots or copy sensitive material", async (t) => {
  const { call, root, file, base } = setup(t);
  mkdirSync(join(root, "empty"));
  writeFileSync(join(root, ".env"), "private");
  for (const paths of [
    [],
    [""],
    ["."],
    ["src/../.env"],
    ["src", "missing"],
    ["empty"],
    [".env"],
    ["/etc"],
    ["C:/windows"],
    ["src/example.txt:meta"],
  ]) {
    assert.equal((await call("freeze", { paths })).state, "blocked");
  }
  assert.equal((await call("freeze", { reviewId: ".." })).state, "blocked");
  writeFileSync(file, "-----BEGIN PRIVATE KEY-----");
  assert.equal((await call("freeze")).reason, "snapshot_sensitive");
  truncateSync(file, 32 * 1024 * 1024 + 1);
  assert.equal((await call("freeze")).reason, "snapshot_limit");
  assert.equal(existsSync(join(base, "manifest.json")), false);
});

test("private state may share a project root but never overlap selected input", async (t) => {
  const { call, root } = setup(t);
  const stateDir = join(root, ".data", "reviews");
  assert.equal((await call("freeze", { stateDir })).state, "done");
  assert.equal(
    (await call("freeze", { stateDir: join(root, "src", "state") })).state,
    "blocked",
  );
});

test("reject linked parents", async (t) => {
  const { call, root } = setup(t);
  try {
    symlinkSync(
      join(root, "src"),
      join(root, "alias"),
      process.platform === "win32" ? "junction" : "dir",
    );
  } catch (error: any) {
    if (process.platform === "win32" && error.code === "EPERM")
      return t.skip("Windows cannot create junctions here");
    throw error;
  }
  assert.equal(
    (await call("freeze", { paths: ["alias/example.txt"] })).state,
    "blocked",
  );
  assert.equal((await call("freeze", { paths: ["alias"] })).state, "blocked");
});

test("refuse hard-linked input before publishing", async (t) => {
  const { call, root, file } = setup(t);
  try {
    linkSync(file, join(root, "dup"));
  } catch (error: any) {
    if (process.platform === "win32" && error.code === "EPERM")
      return t.skip("Windows cannot create hard links here");
    throw error;
  }
  assert.equal((await call("freeze")).state, "blocked");
});

test("SQL runs and polls on a frozen version, retains its receipt after a source change", async (t) => {
  const { call, file } = setup(t);
  const { digest } = await call("freeze");
  writeFileSync(file, "changed");
  const check = { digest, language: "sql" as const, checkId: randomUUID() };
  const job = await call("run", {
    ...check,
    script: "select size = 12 from files",
  });
  if (job.reason === "sql_unsupported")
    return t.skip("requires Python 3.11 SQLite");
  assert.equal(job.state, "done", job.reason ?? job.state);
  assert.equal(job.exitCode, 0);
  assert.deepEqual(await call("poll", check), job);
  assert.equal(
    (await call("run", { ...check, script: "select size = 7 from files" }))
      .state,
    "blocked",
  );
});

test("named sources bind full hashes, enforce isolation and reject paths, versions and secrets", async (t) => {
  const { root, call } = setup(t);
  const input = join(root, "source.csv");
  writeFileSync(input, "yes");
  const freeze = (path: string, sha256?: string) =>
    call("freeze", {
      reviewId: randomUUID(),
      inputs: [{ name: "daily", path, sha256 }],
    });
  assert.equal((await freeze("../bad")).state, "blocked");
  assert.equal(
    (await freeze("source.csv", "a".repeat(64))).reason,
    "input_hash_mismatch",
  );
  const ok = await freeze("source.csv");
  assert.equal(ok.state, "done");
  assert.equal(
    ok.files?.find((f) => f.path === "source.csv")?.sha256,
    createHash("sha256").update("yes").digest("hex"),
  );
  writeFileSync(input, "password = abcdefghijk");
  assert.equal((await freeze("source.csv")).reason, "snapshot_sensitive");
  truncateSync(input, 513 << 20);
  assert.equal((await freeze("source.csv")).reason, "snapshot_limit");
});
test(
  "large Linux sources reuse one immutable blob and compare detects drift",
  { skip: process.platform !== "linux" },
  async (t) => {
    const { root, call, req, stateDir } = setup(t);
    const file = join(root, "large.parquet");
    writeFileSync(file, "abc");
    truncateSync(file, 33 << 20);
    const inputs = [{ name: "daily", path: "large.parquet" }];
    const one = await call("freeze", { inputs });
    if (one.reason === "isolation_unavailable")
      return t.skip("requires Linux isolation");
    assert.equal(one.state, "done");
    const hash = one.files!.find((f) => f.path === "large.parquet")!.sha256;
    assert.ok(existsSync(join(stateDir, req.runId, "shared", hash)));
    const two = await call("freeze", { inputs, reviewId: randomUUID() });
    assert.equal(two.state, "done");
    writeFileSync(file, "different");
    assert.equal(
      (await call("compare", { digest: one.digest })).reason,
      "snapshot_stale",
    );
  },
);

test("explicit SQL preflight rejects oversized inputs before review", async (t) => {
  const { call, file } = setup(t);
  truncateSync(file, 3 << 20);
  assert.equal(
    (await call("freeze", { runtime: "sql" })).reason,
    "sql_input_limit",
  );
});

test("adaptive review can discover paths before registration, but only read a bound version", async (t) => {
  const { call, base, root, file, req } = setup(t);
  const adaptive = true;
  const bare = await call("list", { adaptive, path: "." });
  assert.deepEqual(bare.entries, [{ kind: "directory", path: "src" }]);
  assert.equal(bare.digest, undefined);
  assert.equal(existsSync(base), false);
  assert.equal(
    (await call("list", { adaptive, digest: "bad" })).state,
    "blocked",
  );
  assert.equal((await call("list", { adaptive: false })).state, "blocked");
  assert.equal(
    (await call("read", { adaptive, path: "src/example.txt" })).state,
    "blocked",
  );
  const virtual = await call("list", { adaptive, digest: "9".repeat(64) });
  assert.deepEqual(virtual.entries, [{ kind: "directory", path: "src" }]);
  assert.equal(existsSync(base), false);
  const first = await call("freeze", { adaptive, paths: [] });
  assert.equal(first.state, "done", first.reason ?? first.state);
  assert.deepEqual(first.files, []);
  assert.ok(first.runtimeInfo);
  assert.equal(typeof first.runtimeInfo.sql, "boolean");
  assert.ok(Array.isArray(first.runtimeInfo.modules));
  if (process.platform !== "linux") {
    assert.equal(first.runtimeInfo.python, false);
    assert.equal(first.runtimeInfo.sh, false);
  }
  assert.equal(existsSync(join(base, "input")), false);
  const scope = { adaptive, digest: first.digest };
  assert.equal((await call("list", { adaptive })).state, "blocked");
  writeFileSync(join(root, ".env"), "excluded");
  writeFileSync(join(root, "api_key.txt"), "excluded");
  assert.deepEqual((await call("list", scope)).entries, [
    { path: "src", kind: "directory" },
  ]);
  assert.equal(
    (await call("list", { ...scope, path: "../" })).state,
    "blocked",
  );
  assert.equal(
    (await call("list", { ...scope, adaptive: false })).state,
    "blocked",
  );
  assert.equal(
    (await call("list", { ...scope, digest: "a".repeat(64) })).state,
    "blocked",
  );
  const path = "src/example.txt";
  assert.deepEqual(
    (await call("list", { ...scope, path: "src", query: "EXAM" })).entries,
    [{ path, kind: "file", size: 12 }],
  );
  assert.equal(
    (await call("read", { ...scope, path })).reason,
    "snapshot_path",
  );
  assert.equal(
    (await call("freeze", { adaptive, paths: [path] })).reason,
    "snapshot_invalid",
  );
  const reviewId = randomUUID();
  const next = await call("freeze", {
    adaptive,
    reviewId,
    paths: [path],
    probeRuntime: false,
  });
  assert.equal(next.state, "done", next.reason ?? next.state);
  assert.equal(next.runtimeInfo, undefined);
  assert.equal(
    existsSync(join(req.stateDir, req.runId, req.taskId, reviewId, "input")),
    false,
  );
  const read = { adaptive, digest: next.digest, reviewId, path };
  const info = await call("read", { ...read, metadataOnly: true });
  assert.equal(info.metadataOnly, true);
  assert.deepEqual(info.files, next.files);
  assert.equal(info.text, "");
  assert.equal((await call("read", read)).text, "原始内容");
  assert.equal(
    (await call("read", { ...read, adaptive: false })).state,
    "blocked",
  );
  writeFileSync(file, "替换内容");
  assert.equal((await call("compare", scope)).state, "done");
  assert.equal((await call("compare", read)).reason, "snapshot_stale");
  assert.equal((await call("read", read)).reason, "snapshot_stale");
  assert.equal(
    (await call("read", { ...read, metadataOnly: true })).reason,
    "snapshot_stale",
  );
  assert.equal(
    (await call("freeze", { adaptive, reviewId, paths: [path] })).reason,
    "snapshot_stale",
  );
});

test("adaptive discovery is paginated and excludes links, state, private names and out-of-scope inputs", async (t) => {
  const { call, root, file } = setup(t);
  const adaptive = true;
  const stateDir = join(root, "private-state");
  const { digest } = await call("freeze", { adaptive, paths: [], stateDir });
  const scope = { adaptive, stateDir, digest };
  for (let i = 0; i < 101; i++) writeFileSync(join(root, "f" + i), "");
  // The Windows AppContainer can forbid creating either kind of link.
  let linked = false;
  try {
    linkSync(file, join(root, "dup"));
    linked = true;
  } catch (e: any) {
    if (process.platform !== "win32" || e.code !== "EPERM") throw e;
  }
  try {
    symlinkSync(
      join(root, "src"),
      join(root, "alias"),
      process.platform === "win32" ? "junction" : "dir",
    );
  } catch (e: any) {
    if (process.platform !== "win32" || e.code !== "EPERM") throw e;
  }
  const first = await call("list", scope);
  assert.equal(first.entries?.length, 100);
  assert.equal(first.nextOffset, 100);
  const second = await call("list", { ...scope, offset: first.nextOffset });
  assert.equal(second.entries?.length, 2);
  assert.equal(second.nextOffset, undefined);
  assert.equal(
    (await call("list", { ...scope, path: "src" })).entries?.length,
    linked ? 0 : 1,
  );
  for (const path of ["alias", "private-state"]) {
    assert.equal((await call("list", { ...scope, path })).state, "blocked");
  }
  for (const path of [
    "dup",
    "alias/example.txt",
    "private-state",
    "../x",
    ".git/config",
    "/etc",
  ]) {
    assert.equal(
      (
        await call("freeze", {
          adaptive,
          stateDir,
          reviewId: randomUUID(),
          paths: [path],
        })
      ).state,
      "blocked",
    );
  }
});

test("adaptive inputs hash in place, page UTF-8, guard split secrets, and expose binary metadata only", async (t) => {
  const { call, file, base } = setup(t);
  const path = "src/example.txt";
  const scope = { adaptive: true, paths: [path], probeRuntime: false };
  writeFileSync(file, "数".repeat(8000) + "据");
  const frozen = await call("freeze", scope);
  const first = await call("read", { ...scope, path, digest: frozen.digest });
  assert.equal(first.text?.length, 8000);
  assert.equal(first.nextOffset, 8000);
  assert.equal(
    (
      await call("read", {
        ...scope,
        path,
        digest: frozen.digest,
        offset: first.nextOffset,
      })
    ).text,
    "据",
  );
  writeFileSync(
    file,
    "x".repeat((1 << 20) - 8) + "-----BEGIN PRIVATE KEY-----",
  );
  assert.equal(
    (await call("freeze", { ...scope, reviewId: randomUUID() })).reason,
    "snapshot_sensitive",
  );
  writeFileSync(file, Buffer.from([255, 0, 255]));
  truncateSync(file, 33 << 20);
  const reviewId = randomUUID();
  const inputs = [{ name: "sample", path }];
  const big = await call("freeze", { ...scope, reviewId, inputs, paths: [] });
  assert.equal(big.state, "done", big.reason ?? big.state);
  assert.equal(big.files?.[0].size, 33 << 20);
  assert.equal(existsSync(join(base, "..", reviewId, "input")), false);
  assert.equal(
    (await call("read", { ...scope, reviewId, path, digest: big.digest }))
      .metadataOnly,
    true,
  );
  assert.equal(
    (
      await call("freeze", {
        ...scope,
        reviewId: randomUUID(),
        inputs: [{ ...inputs[0], sha256: "0".repeat(64) }],
      })
    ).reason,
    "input_hash_mismatch",
  );
});

test("adaptive SQL verifies the bound bytes, never accepting stale data or replaying a claimed check", async (t) => {
  const { call, root, file } = setup(t);
  const adaptive = true;
  writeFileSync(join(root, "src", "prices.csv"), "i,v\n1,42");
  const frozen = await call("freeze", { adaptive, runtime: "sql" });
  if (frozen.reason === "sql_unsupported")
    return t.skip("requires Python 3.11 SQLite");
  assert.equal(frozen.state, "done", frozen.reason ?? frozen.state);
  const request = {
    adaptive,
    digest: frozen.digest,
    checkId: randomUUID(),
    language: "sql" as const,
    script:
      "SELECT json_extract(fields,'$[1]')='42' FROM csv_rows WHERE row_num=2",
  };
  const run = await call("run", request);
  assert.equal(run.state, "done", run.reason ?? run.state);
  assert.equal(run.exitCode, 0);
  writeFileSync(file, "changed");
  assert.deepEqual(await call("poll", request), run);
  assert.deepEqual(await call("run", request), run);
  const stale = await call("run", { ...request, checkId: randomUUID() });
  assert.equal(stale.reason, "snapshot_stale");
  assert.equal((await call("compare", request)).reason, "snapshot_stale");
});

test(
  "Linux indexed checks see only declared read-only data and preserve the original receipt",
  { skip: process.platform !== "linux" },
  async (t) => {
    const { call, root, file } = setup(t);
    writeFileSync(join(root, "sibling"), "not in scope");
    const path = "src/example.txt";
    const db = "data/m2_research.db";
    researchDb(root, db);
    const first = await call("freeze", {
      adaptive: true,
      paths: [path, db],
      deliveryPaths: [path, db],
      inputs: [{ name: "sample", path }],
      runtime: "python",
    });
    if (first.reason === "isolation_unavailable")
      return t.skip("requires Linux isolation");
    assert.equal(first.state, "done", first.reason ?? first.state);
    assert.equal(first.runtimeInfo?.python, true);
    const job = {
      adaptive: true,
      digest: first.digest,
      checkId: randomUUID(),
      language: "python" as const,
      timeoutSec: 8,
    };
    const script = [
      "from pathlib import Path",
      "import sqlite3",
      "db=sqlite3.connect('file:/input/data/m2_research.db?mode=ro&immutable=1',uri=True)",
      "assert db.execute('SELECT sum(close) FROM prices').fetchone()[0]==5",
      "try: db.execute('DELETE FROM prices')",
      "except sqlite3.OperationalError: pass",
      "else: raise AssertionError",
      "assert not Path('/input/sibling').exists()",
      "a,b=Path('/input/src/example.txt'),Path('/shared/sample')",
      "assert a.read_bytes()==b.read_bytes() and a.stat().st_size==12",
      "for path in [a,b,Path('/input/data/m2_research.db')]:",
      "    try: path.write_text('unexpected')",
      "    except OSError: pass",
      "    else: raise AssertionError",
    ].join("\n");
    let outcome = await call("run", { ...job, script });
    for (let n = 0; n < 80 && outcome.state === "running"; n++) {
      await new Promise((resolve) => setTimeout(resolve, 125));
      outcome = await call("poll", job);
    }
    assert.equal(outcome.state, "done", outcome.reason ?? outcome.state);
    assert.equal(outcome.exitCode, 0);
    assert.equal(readFileSync(file, "utf8"), "原始内容");
    writeFileSync(file, "changed");
    assert.deepEqual(await call("run", { ...job, script }), outcome);
    assert.equal((await call("compare", job)).reason, "snapshot_stale");
  },
);

function researchDb(
  root: string,
  path: string,
  schema = "CREATE TABLE prices(symbol TEXT,close REAL); INSERT INTO prices VALUES ('sample',5)",
) {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    db.exec(schema);
  } finally {
    db.close();
  }
  return file;
}

test("delivery index binds only explicitly declared SQLite research files and rejects later sidecars", async (t) => {
  const { root, call } = setup(t);
  const paths = ["data/m2_research.db", "db/m4.sqlite", "data/prices.sqlite3"];
  const disk = paths.map((p) => researchDb(root, p));
  const spec = { adaptive: true, paths, deliveryPaths: paths };
  const first = await call("freeze", spec);
  assert.equal(first.state, "done", first.reason ?? first.state);
  assert.deepEqual(
    first.files?.map((f) => f.path),
    [...paths].sort(),
  );
  assert.equal(
    first.files?.[0].sha256,
    createHash("sha256").update(readFileSync(disk[0])).digest("hex"),
  );
  const bound = { adaptive: true, digest: first.digest, path: paths[0] };
  const read = await call("read", bound);
  assert.equal(read.metadataOnly, true);
  assert.equal(read.text, "");
  assert.equal((await call("compare", bound)).state, "done");
  assert.equal(
    (await call("freeze", { reviewId: randomUUID(), paths })).state,
    "blocked",
  );
  const notDeclared = await call("freeze", {
    adaptive: true,
    deliveryPaths: [],
    paths,
    reviewId: randomUUID(),
  });
  assert.deepEqual(notDeclared.files, []);
  assert.equal(notDeclared.gaps?.length, 3);
  const grouped = await call("freeze", {
    adaptive: true,
    reviewId: randomUUID(),
    paths: ["data"],
    deliveryPaths: [
      "data",
      paths[0],
      paths[2],
      ...Array.from({ length: 98 }, (_, i) => "other/" + i + ".md"),
    ],
  });
  assert.deepEqual(
    grouped.files?.map((f) => f.path),
    [paths[0], paths[2]],
  );
  const sql = {
    ...bound,
    language: "sql" as const,
    checkId: randomUUID(),
    script: "SELECT content IS NULL FROM files",
  };
  const result = await call("run", sql);
  if (result.reason !== "sql_unsupported") {
    assert.equal(result.exitCode, 0, result.reason ?? result.state);
    assert.equal(
      (
        await call("run", {
          ...sql,
          checkId: randomUUID(),
          script: "ATTACH DATABASE ':memory:' AS unrelated",
        })
      ).state,
      "blocked",
    );
  }
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    const sidecar = disk[0] + suffix;
    assert.equal(existsSync(sidecar), false);
    writeFileSync(sidecar, "");
    assert.equal((await call("read", bound)).reason, "snapshot_stale");
    assert.equal((await call("compare", bound)).reason, "snapshot_stale");
    assert.equal(
      (await call("run", { ...sql, checkId: randomUUID() })).reason,
      "snapshot_stale",
    );
    rmSync(sidecar);
  }
});

test("SQLite permits qualified lexical and market-time columns only in matching tables", async (t) => {
  const { call, root } = setup(t);
  const path = "data/observations.sqlite";
  researchDb(
    root,
    path,
    [
      "CREATE TABLE instrument_labels_stock_day (symbol TEXT, xy_session INTEGER)",
      "CREATE TABLE label_categories (top_raw_tokens TEXT)",
      "CREATE TABLE text_synonyms (raw_token TEXT PRIMARY KEY, normalized_token TEXT)",
      "CREATE INDEX ix_dictionary ON text_synonyms(normalized_token)",
      "CREATE TABLE document_vocabulary (stemmed_tokens TEXT, word_token TEXT)",
      "CREATE TABLE market_hour (trading_session TEXT, am_session INTEGER)",
    ].join(";"),
  );
  const rejected = [
    "CREATE TABLE text_synonyms(raw_token TEXT, token TEXT)",
    "CREATE TABLE label_categories(top_raw_tokens TEXT, access_token TEXT)",
    "CREATE TABLE label_categories(raw_token TEXT, auth TEXT)",
    "CREATE TABLE document_vocabulary(normalized_token TEXT, login TEXT)",
    "CREATE TABLE label_categories(raw_token TEXT, api_key TEXT)",
    "CREATE TABLE text_synonyms(raw_token TEXT, authToken TEXT)",
    "CREATE TABLE document_vocabulary(raw_token TEXT, APIKey TEXT)",
    "CREATE TABLE text_synonyms(raw_token TEXT, refresh_token TEXT)",
    "CREATE TABLE label_categories(access_raw_token TEXT)",
    "CREATE TABLE archive(raw_token TEXT)",
    "CREATE TABLE market_day(web_session TEXT)",
    "CREATE TABLE market_day(id_session TEXT)",
    "CREATE TABLE market_day(session TEXT)",
    "CREATE TABLE market_day(xy_session TEXT, session_id TEXT)",
    "CREATE TABLE archive(xy_session TEXT)",
    "CREATE TABLE token(raw_token TEXT)",
    "CREATE TABLE stock_day_labels(xy_session TEXT); CREATE TABLE settings(raw_token TEXT)",
  ].map((schema, n) => {
    const p = "db/sample_" + n + ".db";
    researchDb(root, p, schema);
    return p;
  });
  const paths = [path, ...rejected];
  const result = await call("freeze", {
    adaptive: true,
    paths,
    deliveryPaths: paths,
  });
  assert.equal(result.state, "done", result.reason ?? result.state);
  assert.deepEqual(
    result.files?.map((f) => f.path),
    [path],
  );
  assert.deepEqual(result.gaps?.map((g) => g.path).sort(), rejected.sort());
  assert.ok(result.gaps?.every((g) => g.reason === "sqlite_sensitive"));
  assert.equal(
    (await call("compare", { adaptive: true, digest: result.digest })).state,
    "done",
  );
});

test("SQLite policy refuses disguised stores, hidden and sensitive paths, invalid headers, unsafe schema and hot journals without losing ordinary files", async (t) => {
  const { root, call } = setup(t);
  const blocked = [
    "auth.db",
    "db/credentials.sqlite3",
    ".cache/data.sqlite",
    "db/no.db",
    "db/wal.db",
    "db/accounts.sqlite",
    "db/risk.sqlite",
    "db/fake.csv",
    "db/other.duckdb",
    "db/unsafe.db",
    "db/no.db-journal",
  ];
  const file = researchDb(root, "db/test.sqlite");
  for (const path of blocked) {
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, readFileSync(file));
  }
  writeFileSync(join(root, "db/no.db"), "SQLite format 3\0");
  writeFileSync(join(root, "db/wal.db-wal"), "");
  researchDb(
    root,
    "db/risk.sqlite",
    "CREATE TABLE research(password TEXT,api_key TEXT)",
  );
  researchDb(
    root,
    "db/unsafe.db",
    "CREATE TRIGGER track AFTER INSERT ON prices BEGIN DELETE FROM prices; END",
  );
  const paths = ["src/example.txt", ...blocked];
  const first = await call("freeze", {
    adaptive: true,
    deliveryPaths: paths,
    paths,
    resolveMissing: true,
  });
  assert.equal(first.state, "done", first.reason ?? first.state);
  assert.deepEqual(
    first.files?.map((f) => f.path),
    ["src/example.txt"],
  );
  assert.deepEqual(first.gaps?.map((g) => g.path).sort(), [...blocked].sort());
  assert.equal(
    (
      await call("read", {
        adaptive: true,
        path: "db/risk.sqlite",
        digest: first.digest,
      })
    ).state,
    "blocked",
  );
  assert.equal(
    (await call("compare", { adaptive: true, digest: first.digest })).state,
    "done",
  );
  const directory = await call("freeze", {
    reviewId: randomUUID(),
    adaptive: true,
    deliveryPaths: ["db"],
    paths: ["db"],
  });
  assert.ok(!directory.files?.some((f) => f.path === "db/test.sqlite"));
});

test("delivery index locates a unique or byte-identical nearby name once and pins the actual path", async (t) => {
  const { root, call } = setup(t);
  for (const dir of ["data", "offline_data", ".hidden"])
    mkdirSync(join(root, dir));
  for (const dir of ["data", "offline_data"])
    writeFileSync(join(root, dir, "data_dictionary.csv"), "x,y");
  writeFileSync(join(root, ".hidden", "data_dictionary.csv"), "private");
  writeFileSync(join(root, "data", "basis.csv"), "basis");
  writeFileSync(join(root, "data", "diff.csv"), "1");
  writeFileSync(join(root, "offline_data", "diff.csv"), "2");
  const paths = [
    "missing.csv",
    "src/data_dictionary.csv",
    "basis.csv",
    "diff.csv",
    "src/example.txt",
  ];
  const req = {
    adaptive: true,
    paths,
    deliveryPaths: paths,
    resolveMissing: true,
  };
  const first = await call("freeze", req);
  assert.equal(first.state, "done", first.reason ?? first.state);
  assert.deepEqual(
    first.files?.map((f) => f.path),
    ["data/basis.csv", "data/data_dictionary.csv", "src/example.txt"],
  );
  assert.deepEqual(
    first.corrections?.sort((a, b) => a.from.localeCompare(b.from)),
    [
      { from: "basis.csv", to: "data/basis.csv" },
      { from: "src/data_dictionary.csv", to: "data/data_dictionary.csv" },
    ],
  );
  assert.deepEqual(first.gaps?.map((g) => g.path).sort(), [
    "diff.csv",
    "missing.csv",
  ]);
  const bound = { adaptive: true, digest: first.digest };
  assert.equal(
    (await call("read", { ...bound, path: "data/data_dictionary.csv" })).text,
    "x,y",
  );
  assert.equal(
    (await call("read", { ...bound, path: "src/data_dictionary.csv" })).state,
    "blocked",
  );
  assert.equal((await call("compare", bound)).state, "done");
  writeFileSync(join(root, "missing.csv"), "late");
  assert.equal((await call("freeze", req)).digest, first.digest);
  writeFileSync(join(root, "data", "data_dictionary.csv"), "changed");
  assert.equal((await call("compare", bound)).reason, "snapshot_stale");
  assert.equal((await call("freeze", req)).reason, "snapshot_stale");
});

test("delivery gaps are sealed even without files and can never relocate a named input or a later inspection", async (t) => {
  const { call, root } = setup(t);
  const paths = ["example.txt"];
  const req = { adaptive: true, paths, deliveryPaths: paths };
  const first = await call("freeze", req);
  assert.equal(first.state, "done", first.reason ?? first.state);
  assert.deepEqual(first.files, []);
  assert.deepEqual(first.gaps, [
    { path: "example.txt", reason: "snapshot_missing" },
  ]);
  assert.equal(
    (await call("compare", { adaptive: true, digest: first.digest })).state,
    "done",
  );
  const blocked = await call("freeze", {
    ...req,
    resolveMissing: true,
    reviewId: randomUUID(),
    inputs: [{ name: "fixed", path: "example.txt" }],
  });
  assert.equal(blocked.state, "blocked");
  mkdirSync(join(root, "alternative"));
  writeFileSync(join(root, "alternative", "example.txt"), "unrelated");
  const other = await call("freeze", {
    ...req,
    resolveMissing: true,
    reviewId: randomUUID(),
    inputs: [{ name: "fixed", path: "src/example.txt" }],
  });
  assert.equal(other.corrections?.length ?? 0, 0);
  assert.equal(other.gaps?.[0].path, "example.txt");
  const noExtension = await call("freeze", {
    ...req,
    resolveMissing: true,
    deliveryPaths: [],
    reviewId: randomUUID(),
  });
  assert.deepEqual(noExtension.files, []);
});
