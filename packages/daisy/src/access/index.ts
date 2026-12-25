/**
 * P1-03 (ADR-110), local-only edition: single owner and local
 * authentication — the pieces put together for createApp. See guard.ts for
 * the checks, faces.ts for the one local face, routes.ts for the routes
 * that hand out local web sessions and change the passcode.
 *
 * Local-only edition: the only credentials are the local command-line
 * credential and local web sessions (random opaque values in the data
 * directory, 0600) plus the in-memory per-turn working credential an AI's
 * harness is given. No identity keys, tokens or certificates are issued.
 */
import type { FastifyInstance } from "fastify";
import type { Store } from "../store/index.ts";
import { CliCredential, cliCredentialFile } from "./cli-credential.ts";
import { WebSessions } from "./web-sessions.ts";
import { AiCredentials } from "./ai-credential.ts";
import { Faces } from "./faces.ts";
import { accessGuard } from "./guard.ts";
import { readAccessConfig } from "./config.ts";
import { sharedHost as detectShared } from "./shared-host.ts";
import type { PinService } from "./pin-seam.ts";
import { peerIsOwner as detectPeer } from "./peer.ts";
import { OWNER_ID } from "./owner.ts";

export { OWNER_ID, ownerUser } from "./owner.ts";
export { cliCredentialFile } from "./cli-credential.ts";
export type { Principal } from "./guard.ts";
export type { PinService } from "./pin-seam.ts";
export { PIN_GRANT_HEADER } from "./pin-seam.ts";

export interface AccessOptions {
  dataDir: string;
  /** P1-05's PIN (absent: every `pin: true` route is refused). */
  pin?: PinService;
  /** Tests: is this a shared machine (default: detect, shared-host.ts). */
  sharedHost?: () => boolean;
  /** Tests: is the process at the other end the owner's (default: peer.ts). */
  peerIsOwner?: (req: any) => boolean;
}

export async function setupAccess(
  app: FastifyInstance,
  store: Store,
  o: AccessOptions,
) {
  const cli = new CliCredential(o.dataDir);
  const web = new WebSessions(o.dataDir);
  const ai = await AiCredentials.open(o.dataDir);
  const shared = o.sharedHost ?? (() => detectShared());
  const revocations = {
    runAll: () => ({ revoked: [], pending: [] }),
    failure: () => null,
  };
  // P4-02 (T-9): a PIN reset runs every hook in its transaction and leaves
  // a record of what it took back. Local-only: nothing outside this data
  // directory is trusted or revoked; the row is still kept in the same
  // transaction (no record, no reset).
  o.pin?.onReset(() => {
    const summary = revocations.runAll();
    store.audit(OWNER_ID, "pin.reset.revoke", JSON.stringify(summary), {
      object: "pin",
    });
  });
  const config = () => readAccessConfig(o.dataDir);
  /** D-09: the passcode applies on the local face. */
  const passcodeOn = () => {
    const c = config();
    if (c.passcode === "on") return true;
    if (c.passcode === "off") return false;
    return shared();
  };
  const faces = new Faces(app, o.dataDir);
  const guard = accessGuard({
    dataDir: o.dataDir,
    store,
    cli,
    web,
    ai,
    faces,
    pin: () => o.pin,
    passcodeOn,
    config,
  });
  return {
    dataDir: o.dataDir,
    cli,
    cliFile: cliCredentialFile(o.dataDir),
    web,
    ai,
    faces,
    guard,
    config,
    passcodeOn,
    sharedHost: shared,
    peerIsOwner: o.peerIsOwner ?? ((req: any) => detectPeer(req)),
    pin: () => o.pin,
    /** P4-02: what a PIN reset takes back (local-only: no outside grants remain). */
    revocations,
  };
}
export type Access = Awaited<ReturnType<typeof setupAccess>>;
