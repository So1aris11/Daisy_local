import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sqlPython } from "../packages/daisy/src/orchestration/verification-sql.ts";
import {
  verificationBackend,
  type VerificationRequest,
} from "../packages/daisy/src/orchestration/verification-backend.ts";

function fixture(t: TestContext, extra: Record<string, string> = {}) {
  const base = mkdtempSync(join(tmpdir(), "daisy-sql-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  mkdirSync(join(base, "input"));
  const files = Object.entries({
    "status.json": JSON.stringify({ ok: true, title: "私有数据" }),
    "prices.csv": '\uFEFFname,price\r\n"test,row",2.50\r\nvalue,3.75',
    ...extra,
  }).map(([path, bytes]) => {
    writeFileSync(join(base, "input", path), bytes);
    return {
      path,
      size: Buffer.byteLength(bytes),
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
  });
  const manifest = {
    files,
    digest: createHash("sha256").update(JSON.stringify(files)).digest("hex"),
  };
  function check(script: string, options: Record<string, unknown> = {}) {
    const request = {
      op: "run",
      language: "sql",
      script,
      checkId: randomUUID(),
      timeoutSec: 3,
      digest: manifest.digest,
      ...options,
    };
    const r = spawnSync(
      process.platform === "win32" ? "python" : "python3",
      [
        "-I",
        "-c",
        `${sqlPython}
import json, pathlib, sys
d = json.loads(sys.stdin.buffer.read())
print(json.dumps(execute_sql_review(pathlib.Path(d['base']), d['request'], d['manifest'])))
`,
      ],
      {
        input: JSON.stringify({ base, manifest, request }),
        encoding: "utf8",
        timeout: 10_000,
        windowsHide: true,
      },
    );
    assert.equal(r.status, 0, r.error?.message || r.stderr);
    return JSON.parse(r.stdout);
  }
  return { base, check };
}

test("verified SQL recomputes UTF-8 JSON and quoted CSV from actual frozen bytes", (t) => {
  const { check } = fixture(t);
  const result = check(`WITH rows AS (
      SELECT CAST(json_extract(fields,'$[1]') AS REAL) AS amount
      FROM csv_rows WHERE path='prices.csv' AND row_num>1
    )
    SELECT json_extract(content,'$.ok') AND (SELECT sum(amount)=6.25 FROM rows), content
    FROM files WHERE path='status.json'`);
  assert.equal(result.state, "done", JSON.stringify(result));
  assert.equal(result.exitCode, 0);
  assert.equal(JSON.parse(result.output).rows, 1);
  assert.doesNotMatch(JSON.stringify(result), /私有数据|status\.json/);
  assert.ok(result.ended >= result.started);
});

test("assertion requires a nonempty result with numeric one in every first column", (t) => {
  const { check } = fixture(t);
  for (const script of [
    "SELECT 1 FROM files WHERE 0",
    "SELECT NULL FROM files",
    "SELECT '1' FROM files",
    "SELECT 2 FROM files",
    "SELECT row_num<>2 FROM csv_rows",
  ]) {
    const result = check(script);
    assert.equal(result.state, "done", JSON.stringify(result));
    assert.equal(result.exitCode, 1);
  }
  assert.equal(check("SELECT count(*)=2 FROM files").exitCode, 0);
});

test("SQL denies side effects, non-snapshot queries, arbitrary functions and runaway work", (t) => {
  const { check } = fixture(t);
  for (const script of [
    "SELECT 1",
    "SELECT 1 FROM sqlite_master",
    "PRAGMA database_list",
    "SELECT * FROM pragma_database_list",
    "ATTACH DATABASE ':memory:' AS secondary",
    "WITH x AS (SELECT 1) DELETE FROM files",
    "SELECT 1 FROM files; SELECT 1",
    "SELECT load_extension('unavailable') FROM files",
    "SELECT randomblob(9999999) FROM files",
    "WITH RECURSIVE x(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM x) SELECT count(*) FROM files,x",
    "SELECT 1 FROM files " + " ".repeat(12288),
    "SELECT count(*) FROM " + Array(17).fill("csv_rows").join(","),
  ]) {
    const result = check(script);
    assert.equal(result.state, "blocked", script.slice(0, 64));
    assert.equal(result.exitCode, undefined);
    assert.doesNotMatch(
      JSON.stringify(result),
      /private|unavailable|database_list/,
    );
  }
});

test("check IDs pin results to the original snapshot and script, cancellation is durable", (t) => {
  const { base, check } = fixture(t);
  const checkId = randomUUID();
  const script = "SELECT count(*)=2 FROM files";
  const result = check(script, { checkId });
  assert.equal(result.state, "done");
  assert.deepEqual(check(script, { checkId }), result);
  assert.deepEqual(check("", { op: "poll", checkId }), result);
  assert.equal(check("SELECT 0 FROM files", { checkId }).state, "blocked");
  assert.equal(check(script, { checkId, timeoutSec: 2 }).state, "blocked");
  const external = randomUUID();
  mkdirSync(join(base, "checks", external));
  writeFileSync(join(base, "checks", external, "started.json"), "{}");
  assert.equal(check(script, { checkId: external }).state, "blocked");
  const invalid = randomUUID();
  mkdirSync(join(base, "checks", invalid));
  writeFileSync(
    join(base, "checks", invalid, "sql-result.json"),
    JSON.stringify(result),
  );
  assert.equal(check("", { op: "poll", checkId: invalid }).state, "blocked");
  assert.equal(check(script, { checkId: "../outside" }).state, "blocked");
  assert.equal(check(script, { digest: "0".repeat(64) }).state, "blocked");
  const cancelled = randomUUID();
  assert.equal(
    check("", { checkId: cancelled, op: "cancel" }).state,
    "blocked",
  );
  assert.equal(check(script, { checkId: cancelled }).state, "blocked");
  writeFileSync(join(base, "input", "status.json"), "invalid");
  assert.equal(check(script).state, "blocked");
});

test("oversize inputs and malformed CSV are blocked, never treated as a failed product", (t) => {
  const large = fixture(t, { "huge.txt": "x".repeat(2 * 1024 * 1024 + 1) });
  assert.equal(large.check("SELECT count(*)>0 FROM files").state, "blocked");
  const malformed = fixture(t, { "bad.csv": 'header\n"missing closing quote' });
  assert.equal(
    malformed.check("SELECT count(*)>0 FROM csv_rows").state,
    "blocked",
  );
});

test("the local backend runs the SQL check on frozen bytes and can recover its evidence", async (t) => {
  const { base } = fixture(t);
  const req: VerificationRequest = {
    root: join(base, "input"),
    stateDir: join(base, "state"),
    runId: randomUUID(),
    taskId: randomUUID(),
    reviewId: randomUUID(),
    op: "freeze",
    paths: ["status.json", "prices.csv"],
  };
  const frozen = await verificationBackend(req);
  assert.equal(frozen.state, "done", frozen.reason ?? frozen.state);
  writeFileSync(join(req.root, "status.json"), '{"ok":false}');
  const check = {
    ...req,
    digest: frozen.digest,
    language: "sql" as const,
    checkId: randomUUID(),
  };
  const done = await verificationBackend({
    ...check,
    op: "run",
    script:
      "SELECT json_extract(content,'$.ok') FROM files WHERE path='status.json'",
  });
  assert.equal(done.state, "done", done.reason ?? done.state);
  assert.equal(done.exitCode, 0);
  assert.deepEqual(await verificationBackend({ ...check, op: "poll" }), done);
  assert.equal(
    (await verificationBackend({ ...check, op: "compare" })).reason,
    "snapshot_stale",
  );
});
