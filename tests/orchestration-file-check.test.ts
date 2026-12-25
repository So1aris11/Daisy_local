import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { checkOrchestrationFile } from "../packages/daisy/src/orchestration/file-check.ts";

test("orchestration file check verifies exact bytes, hash and trailing newline", () => {
  const dir = mkdtempSync(join(tmpdir(), "daisy-orchestration-file-check-"));
  try {
    mkdirSync(join(dir, "proofs"));
    const file = join(dir, "proofs", "proof.txt");
    writeFileSync(file, "PERSISTENT_B_OK");
    const sha256 = createHash("sha256").update("PERSISTENT_B_OK").digest("hex");
    const result = checkOrchestrationFile(dir, {
      path: "proofs/proof.txt",
      expectedText: "PERSISTENT_B_OK",
      expectedSha256: sha256,
    });
    assert.equal(result.exists, true);
    assert.equal(result.matches, true);
    assert.equal(result.size, 15);
    assert.equal(result.textMatch, true);
    assert.equal(result.sha256Match, true);
    assert.equal(result.trailingNewline, false);
    assert.equal(result.text, undefined);

    writeFileSync(file, "wrong\n");
    const mismatch = checkOrchestrationFile(dir, {
      path: file,
      expectedText: "PERSISTENT_B_OK",
      expectedSha256: sha256,
    });
    assert.equal(mismatch.matches, false);
    assert.equal(mismatch.textMatch, false);
    assert.equal(mismatch.sha256Match, false);
    assert.equal(mismatch.trailingNewline, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("orchestration file check handles missing files and refuses paths outside the run workspace", () => {
  const dir = mkdtempSync(join(tmpdir(), "daisy-orchestration-file-check-"));
  const outside = mkdtempSync(join(tmpdir(), "daisy-orchestration-outside-"));
  try {
    assert.deepEqual(checkOrchestrationFile(dir, { path: "missing.txt" }), {
      path: join(dir, "missing.txt"),
      exists: false,
      matches: false,
    });
    const outsideFile = join(outside, "secret.txt");
    writeFileSync(outsideFile, "outside");
    assert.throws(
      () => checkOrchestrationFile(dir, { path: outsideFile }),
      /not in a valid state|状态不允许/,
    );
    assert.throws(
      () => checkOrchestrationFile(dir, { path: "../outside.txt" }),
      /not in a valid state|状态不允许/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});
