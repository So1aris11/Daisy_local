/**
 * P1-03 (D-30, D-31, ADR-101, ADR-102), local-only edition: there is one
 * face (127.0.0.1) and its ports. S-2 against the real start command: it
 * listens on loopback only, never on the LAN or IPv6, and creates no
 * identity key or TLS material.
 */
import { stopGracefully } from "./fixtures/stop-daisy.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { connect, createServer, Socket } from "node:net";
import { EventEmitter } from "node:events";
import { networkInterfaces, tmpdir } from "node:os";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import WebSocket from "ws";
import { createApp } from "../packages/daisy/src/app.ts";
import {
  bindPort,
  derivedPort,
  PORT_BASE,
  PORT_SPAN,
  portsFrom,
} from "../packages/daisy/src/access/ports.ts";
import { readAccessConfig } from "../packages/daisy/src/access/config.ts";
import { FACE, faceOf, tagFace } from "../packages/daisy/src/access/faces.ts";
import { otherAccountsInDscl, otherAccountsInPasswd, otherUidRunning } from "../packages/daisy/src/access/shared-host.ts";

const lanAddress = () =>
  Object.values(networkInterfaces())
    .flat()
    .find((i) => i && i.family === "IPv4" && !i.internal)?.address;

const tryConnect = (host: string, port: number) =>
  new Promise<string>((ok) => {
    const s = connect({ host, port });
    s.setTimeout(3000);
    s.once("connect", () => {
      s.destroy();
      ok("connected");
    });
    s.once("timeout", () => {
      s.destroy();
      ok("timeout");
    });
    s.once("error", (e: any) => ok(e.code || "error"));
  });

test("the preferred port comes from the uid (local 29200+, 390 ports)", () => {
  assert.equal(derivedPort("local", 1000), 29420);
  assert.equal(derivedPort("local", 501), 29311);
  assert.equal(derivedPort("local", 0), 29200);
  assert.equal(derivedPort("local", 389), 29589);
  assert.equal(derivedPort("local", 390), 29200);
  // Two accounts on one host: different ports (unless their uids are ≡ mod 390).
  assert.notEqual(derivedPort("local", 1001), derivedPort("local", 1002));
  for (const uid of [0, 1, 501, 1000, 65533, 2 ** 31])
    for (const f of ["local"] as const) {
      const p = derivedPort(f, uid);
      assert.ok(p >= PORT_BASE[f] && p < PORT_BASE[f] + PORT_SPAN);
    }
  // The search wraps inside the range and visits every port once.
  const all = [...portsFrom("local", 29589)];
  assert.equal(all[0], 29589);
  assert.equal(all[1], 29200);
  assert.equal(new Set(all).size, PORT_SPAN);
});

test("taken → the next free one, remembered on a first start; a given port is never switched", async () => {
  const dir = mkdtempSync(join(tmpdir(), "daisy-ports-"));
  const taken = new Set<number>();
  const listen = async (port: number) => {
    if (taken.has(port)) throw Object.assign(Error("in use"), { code: "EADDRINUSE" });
  };
  try {
    const pref = derivedPort("local", 1000);
    taken.add(pref);
    const first = await bindPort("local", { dataDir: dir, uid: 1000 }, listen);
    assert.equal(first.port, pref + 1);
    assert.equal(first.source, "moved");
    assert.equal(readAccessConfig(dir).ports.local, pref + 1);
    // Config file: the owner's only.
    if (process.platform !== "win32") assert.equal(statSync(join(dir, "config.json")).mode & 0o777, 0o600);
    taken.clear();
    const again = await bindPort("local", { dataDir: dir, uid: 1000 }, listen);
    assert.deepEqual([again.port, again.source], [pref + 1, "remembered"]);
    // Remembered taken later: moved for this run, the remembered one kept.
    taken.add(pref + 1);
    const moved = await bindPort("local", { dataDir: dir, uid: 1000 }, listen);
    assert.deepEqual([moved.port, moved.source], [pref + 2, "moved"]);
    assert.equal(readAccessConfig(dir).ports.local, pref + 1);
    // Given: used as given; taken → refused with what to do.
    taken.add(4321);
    await assert.rejects(
      bindPort("local", { dataDir: dir, given: 4321 }, listen),
      /端口 4321 已被占用（这是指定的端口，不会悄悄换）/,
    );
    const given = await bindPort("local", { dataDir: dir, given: 4322 }, listen);
    assert.deepEqual([given.port, given.source], [4322, "given"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("S-2: the real start command listens on 127.0.0.1 only; another machine cannot connect; runtime file 0600", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "daisy-s2-"));
  const data = join(dir, "data");
  // Something already on the preferred port: the start moves on and says so.
  const blocker = createServer();
  const pref = derivedPort("local");
  await new Promise<void>((ok) => {
    blocker.once("error", () => ok());
    blocker.listen(pref, "127.0.0.1", () => ok());
  });
  const child = spawn(process.execPath, ["--import", "tsx", resolve("packages/daisy/src/main.ts")], {
    env: {
      ...process.env,
      DAISY_DATA: data,
      HARBOR_DATA: "",
      DAISY_PORT: "",
      PORT: "",
      HOST: "",
      DAISY_LOCAL_RUNNER: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.on("data", (b) => (out += b));
  child.stderr.on("data", (b) => (out += b));
  try {
    const runtime = join(data, "runtime.json");
    for (let i = 0; i < 600 && !existsSync(runtime); i++) await sleep(100);
    assert.ok(existsSync(runtime), out);
    await sleep(200);
    if (process.platform !== "win32") assert.equal(statSync(runtime).mode & 0o777, 0o600);
    const rt = JSON.parse(readFileSync(runtime, "utf8"));
    assert.equal(rt.pid, child.pid);
    assert.match(rt.local.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.equal("external" in rt, false);
    // Local-only: no signing key, no TLS material, no device pairing record is created at start-up.
    const keyFiles = readdirSync(join(data, "keys")).sort();
    assert.ok(keyFiles.includes("cli-credential"));
    assert.ok(keyFiles.every((k) => k === "cli-credential" || k === "web-sessions.json"), keyFiles.join(","));
    assert.equal(existsSync(join(data, "keys", "identity-key.json")), false);
    assert.equal(existsSync(join(data, "keys", "tls-cert.pem")), false);
    assert.equal(existsSync(join(data, "keys", "tls-key.pem")), false);
    assert.equal(rt.cliCredential, join(data, "keys", "cli-credential"));
    // No credential in the runtime file itself.
    const cli = readFileSync(rt.cliCredential, "utf8").trim();
    assert.ok(!readFileSync(runtime, "utf8").includes(cli));
    const port = rt.local.port;
    assert.ok(port >= 29200 && port < 29590, String(port));
    // The preferred port was taken — by the blocker, or (the blocker was
    // refused) by something else already: the next free one, said so,
    // remembered.
    assert.notEqual(port, pref);
    assert.equal(rt.local.source, "moved");
    assert.equal(readAccessConfig(data).ports.local, port);
    // Here: answers. Health is public; the rest needs the credential.
    assert.equal((await fetch(`${rt.local.url}/api/health`)).status, 200);
    assert.equal((await fetch(`${rt.local.url}/api/sessions`)).status, 401);
    assert.equal(
      (await fetch(`${rt.local.url}/api/sessions`, { headers: { authorization: `Bearer ${cli}` } })).status,
      200,
    );
    // From another machine (this machine's LAN address stands in): nothing listens.
    const lan = lanAddress();
    if (!lan) t.diagnostic("no non-loopback IPv4 address here: the LAN check is skipped");
    else assert.notEqual(await tryConnect(lan, port), "connected", `${lan}:${port} 连上了`);
    // Not on IPv6 / every address either.
    assert.notEqual(await tryConnect("::1", port), "connected");
    // No outside face settings exist any more: the config has no `external` section.
    assert.equal((readAccessConfig(data) as any).external, undefined);
    assert.equal(JSON.parse(readFileSync(join(data, "config.json"), "utf8")).external, undefined);
  } finally {
    stopGracefully(child, data);
    await new Promise((ok) => child.once("exit", ok));
    blocker.close();
    assert.ok(!existsSync(join(data, "runtime.json")), "运行时文件在退出后应删除");
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the live socket: Origin checked at the upgrade; the first frame's credential gets the same rules", async () => {
  const dir = mkdtempSync(join(tmpdir(), "daisy-ws-"));
  const ctx = await createApp({ pinGate: false, dataDir: dir, workspaceHome: dir, sharedHost: () => false });
  try {
    await ctx.app.listen({ host: "127.0.0.1", port: 0 });
    const port = (ctx.app.server.address() as any).port;
    const cli = readFileSync(join(dir, "keys", "cli-credential"), "utf8").trim();
    const h = { authorization: `Bearer ${cli}` };
    const cat = (await ctx.app.inject({ url: "/api/catalog", headers: h })).json();
    const s = (
      await ctx.app.inject({
        method: "POST",
        url: "/api/sessions",
        headers: h,
        payload: { agent: "claude", workspaceId: cat.workspaces[0].id, profileId: cat.profiles[0].id },
      })
    ).json();
    const open = (headers: any, token?: string) =>
      new Promise<string>((resolveOpen) => {
        const w = new WebSocket(`ws://127.0.0.1:${port}/api/live`, { headers });
        let done = false;
        const ok = (v: string) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          w.terminate();
          resolveOpen(v);
        };
        const timer = setTimeout(() => ok("timeout"), 8000);
        w.on("unexpected-response", (q, res) => {
          q.destroy();
          ok("http " + res.statusCode);
        });
        w.on("open", () => w.send(JSON.stringify({ type: "subscribe", sessionId: s.id, ...(token ? { token } : {}) })));
        w.on("message", (m) => {
          if (JSON.parse(String(m)).type === "ready") ok("ready");
        });
        w.on("close", (code) => ok("close " + code));
        w.on("error", () => ok("error"));
      });
    assert.equal(await open({ origin: "http://evil.example" }, cli), "http 403");
    assert.equal(await open({}, "dcli_not-the-credential-0000000000000000000000"), "close 1008");
    assert.equal(await open({}), "close 1008");
    assert.equal(await open({ origin: `http://127.0.0.1:${port}` }, ctx.issueToken()), "ready");
    assert.equal(await open({}, cli), "ready");
  } finally {
    await ctx.app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("local-only: every socket and in-process request is the local face; no outside face exists", () => {
  // There is one listener and it is always the local face: the server that
  // accepted the connection tags it "local", and faceOf never answers anything else.
  assert.equal(faceOf({ raw: { socket: new Socket() } }), "local");
  assert.equal(faceOf({ raw: { socket: {} } }), "local");
  const tagged = new Socket();
  (tagged as any)[Symbol.for("daisy.face")] = "local";
  assert.equal(faceOf({ raw: { socket: tagged } }), "local");
  // tagFace writes the local tag on every accepted connection.
  const server = new EventEmitter() as any;
  tagFace(server);
  const sock: any = new EventEmitter();
  server.emit("connection", sock);
  assert.equal(sock[FACE], "local");
});

test("W-2: a shared machine is told apart from a personal one (and anything unclear counts as shared)", () => {
  const passwd = [
    "root:x:0:0:root:/root:/bin/bash",
    "daemon:x:1:1:daemon:/usr/sbin:/usr/sbin/nologin",
    "nobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin",
    "me:x:1000:1000::/home/me:/bin/bash",
    "svc:x:1001:1001::/srv:/bin/false",
  ].join("\n");
  assert.deepEqual(otherAccountsInPasswd(passwd, 1000, 1000), []);
  assert.deepEqual(otherAccountsInPasswd(passwd + "\nalice:x:1002:1002::/home/alice:/bin/zsh", 1000, 1000), ["alice"]);
  const dscl = "_www 70\nnobody -2\nme 501\n_spotlight 89\n";
  assert.deepEqual(otherAccountsInDscl(dscl, 501), []);
  assert.deepEqual(otherAccountsInDscl(dscl + "kid 502\n", 501), ["kid"]);
  // P5-04: macOS also looks at who runs processes now (a directory account dscl . does not list).
  assert.equal(otherUidRunning("    0\n   89\n  501\n   -2\n  501\n", 501), false);
  assert.equal(otherUidRunning("    0\n  501\n 1027\n", 501), true);
});
