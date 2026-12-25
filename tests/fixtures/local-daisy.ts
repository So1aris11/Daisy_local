/**
 * Local-only edition test harness: a real Daisy (createApp, a PIN stand-in)
 * on a temporary data directory, the owner's command-line headers, a PIN
 * grant helper, and a running turn whose AI working credential the tests
 * use. No external issuer, relay or paired device: those surfaces are gone.
 */
import { ownerPresent } from "./owner-presence.ts";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../../packages/daisy/src/app.ts";
import { PIN_GRANT_HEADER } from "../../packages/daisy/src/access/pin-seam.ts";
import { pinDouble } from "./pin-double.ts";
import { runnerHeaders, runnerInject } from "./runner-calls.ts";

const PIN_VALUE = "246810";

export async function daisy(o: { dir?: string; realPin?: boolean; pinValue?: string; webDir?: string } = {}) {
  const dir = o.dir ?? mkdtempSync(join(tmpdir(), "daisy-local-"));
  const pinValue = o.pinValue ?? PIN_VALUE;
  const pin = pinDouble();
  const ctx = await createApp({
    ownerPresence: ownerPresent,
    pinGate: false,
    dataDir: dir,
    webDir: o.webDir,
    workspaceHome: dir,
    workspaceRoots: [dir],
    sharedHost: () => false,
    peerIsOwner: () => true,
    ...(o.realPin ? {} : { pin }),
  });
  const cli = readFileSync(join(dir, "keys", "cli-credential"), "utf8").trim();
  const asCli = { authorization: `Bearer ${cli}` };
  if (o.realPin) ctx.pin.set(pinValue);
  const withPin = () => ({
    ...asCli,
    [PIN_GRANT_HEADER]: (o.realPin ? ctx.pin : pin).grant(pinValue, "cli").grant,
  });
  const inject = runnerInject(ctx.app, ctx.runnerApi);
  /** A JWT-shaped token carrying owner-looking claims (the local edition accepts no such token). */
  const forgedOwnerToken = () => {
    const b64 = (x: unknown) => Buffer.from(JSON.stringify(x)).toString("base64url");
    return [
      b64({ alg: "EdDSA", typ: "at+jwt" }),
      b64({ sub: "user:owner", scope: "daisy:manage daisy:session:read", exp: Math.floor(Date.now() / 1000) + 3600 }),
      "c2ln",
    ].join(".");
  };
  async function close() {
    await ctx.app.close();
    if (!o.dir) rmSync(dir, { recursive: true, force: true });
  }
  return { dir, pin, ctx, cli, asCli, withPin, inject, forgedOwnerToken, close };
}
export type LocalDaisy = Awaited<ReturnType<typeof daisy>>;

/** Two sessions, a running turn in the first; its AI working credential. */
export async function runningTurn(s: LocalDaisy) {
  const { ctx, inject, dir } = s;
  const h = { authorization: `Bearer ${ctx.issueToken()}` };
  const cat = (await inject({ url: "/api/catalog", headers: h })).json();
  const mk = async () =>
    (
      await inject({
        method: "POST",
        url: "/api/sessions",
        headers: h,
        payload: {
          agent: "claude",
          workspaceId: cat.workspaces[0].id,
          profileId: cat.profiles.find((p: any) => p.agent === "claude").id,
        },
      })
    ).json();
  const own = await mk(),
    other = await mk();
  await inject({
    method: "POST",
    url: `/api/sessions/${own.id}/messages`,
    headers: h,
    payload: { text: "hi", requestId: "req-local-0001" },
  });
  const nodeId = JSON.parse(readFileSync(join(dir, "runner.json"), "utf8")).nodeId;
  const claimed = (
    await inject({ method: "POST", url: "/api/runner/claim", payload: {}, headers: runnerHeaders(nodeId) })
  ).json();
  assert.equal(claimed.job.session.id, own.id);
  const ai = readFileSync(claimed.job.aiCredential.file, "utf8").trim();
  return { own: own.id as string, other: other.id as string, ai, job: claimed.job };
}
