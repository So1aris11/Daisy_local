import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

export const name = "daisy-bridge";
export const inject = ["agents", "sessions", "sessionPersistence"];

const MAX_BODY = 1024 * 1024;

function agentFor(ctx, id) {
  const agent = ctx.agents.get(id);
  if (!agent) throw Error(`unknown active session: ${id}`);
  return agent;
}

export async function execute(ctx, body) {
  const sessionId = String(body.sessionId || "");
  const agent = agentFor(ctx, sessionId);
  switch (body.action) {
    case "health":
      return {
        ok: true,
        features: {
          auto: !!ctx.get("permissionPresets")?.names?.includes("auto"),
          fork:
            typeof agent.session.data?.fork === "function" ||
            typeof ctx.sessions.fork === "function",
          compact: typeof ctx.get("compaction")?.compactNow === "function",
          steer: typeof agent.steer === "function",
        },
      };
    case "catalog": {
      const service = ctx.get("permissionPresets");
      if (!service) throw Error("permission presets are unavailable");
      return { ...service.catalog(), current: service.current(agent.session) };
    }
    case "set-mode": {
      const service = ctx.get("permissionPresets");
      if (!service) throw Error("permission presets are unavailable");
      const preset = String(body.preset || "");
      if (!service.names.includes(preset))
        throw Error(`unknown permission preset: ${preset}`);
      service.set(agent.session, preset);
      await ctx.sessions.flush(agent.session);
      return { current: service.current(agent.session) };
    }
    case "steer": {
      const text = String(body.text || "");
      if (!text.trim()) throw Error("steer text is empty");
      agent.steer({
        id: randomUUID(),
        role: "user",
        content: [{ type: "text", text }],
        source: { kind: "daisy" },
      });
      return { accepted: true };
    }
    case "compact": {
      const service = ctx.get("compaction");
      if (!service) throw Error("compaction is unavailable");
      const measure = () => {
        try {
          const value = ctx
            .get("tokenMeter")
            ?.measure?.(agent.session)?.totalTokens;
          return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
        } catch {
          return undefined;
        }
      };
      const preTokens = measure();
      const result = await service.compactNow(
        agent,
        new AbortController().signal,
      );
      const postTokens = measure();
      return {
        result,
        ...(preTokens != null ? { preTokens } : {}),
        ...(postTokens != null ? { postTokens } : {}),
      };
    }
    case "fork": {
      // 0.3 binds the writer to SessionData. Its fork persists its own seed
      // and inherited-event marker. Writing that seed again corrupts resume.
      const data = agent.session.data;
      if (typeof data?.fork === "function") {
        await ctx.sessions.flush(agent.session);
        const events = data.snapshotEvents();
        const at = body.atSeq === undefined ? events.at(-1)?.seq : body.atSeq;
        if (!Number.isSafeInteger(at) || at < 0 || events[at]?.seq !== at)
          throw Error("invalid fork boundary");
        const sessionId = randomUUID();
        const child = await data.fork(sessionId, { at, meta: {} });
        try {
          await child.flush();
          return { sessionId };
        } finally {
          await child.close();
        }
      }
      const child = ctx.sessions.fork(agent.session, body.atSeq, randomUUID());
      const sessionId = child.id;
      const seed = child.snapshotEvents();
      const inheritedEventCount = child.inheritedEventCount;
      ctx.sessions.store.get(sessionId)?.detach();
      const { parentSession: _parentSession, ...header } = child.header;
      const handle = await ctx.sessionPersistence.create(header, {
        inheritedEventCount,
      });
      try {
        await handle.append(seed);
        await handle.flush();
        return { sessionId };
      } finally {
        await handle.close();
      }
    }
    default:
      throw Error(`unknown action: ${String(body.action)}`);
  }
}

function start(ctx, root, token, sessionKey) {
  const server = http.createServer((req, res) => {
    void (async () => {
      if (
        req.method !== "POST" ||
        req.url !== "/v1" ||
        req.headers.authorization !== `Bearer ${token}`
      ) {
        res.writeHead(404).end();
        return;
      }
      let text = "";
      try {
        for await (const chunk of req) {
          text += chunk;
          if (Buffer.byteLength(text) > MAX_BODY)
            throw Error("request too large");
        }
        const result = await execute(ctx, JSON.parse(text));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ result }));
      } catch (error) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: String(error?.message || error).slice(0, 500),
          }),
        );
      }
    })();
  });
  server.listen(0, "127.0.0.1");
  const file = path.join(root, `${sessionKey}.json`);
  const ready = new Promise((resolve, reject) => {
    server.once("error", reject);
    server.once("listening", () => {
      const address = server.address();
      if (!address || typeof address !== "object")
        return reject(Error("bridge listen failed"));
      fs.mkdirSync(root, { recursive: true, mode: 0o700 });
      const value = JSON.stringify({
        origin: `http://127.0.0.1:${address.port}`,
        pid: process.pid,
      });
      const temp = `${file}.${randomUUID()}.tmp`;
      fs.writeFileSync(temp, value, { mode: 0o600 });
      fs.renameSync(temp, file);
      resolve();
    });
  });
  return {
    ready,
    stop() {
      server.close();
      try {
        fs.unlinkSync(file);
      } catch {}
    },
  };
}

export function apply(ctx) {
  const root = process.env.DSH_DAISY_BRIDGE_DIR;
  const token = process.env.DSH_DAISY_BRIDGE_TOKEN;
  const sessionKey = process.env.DSH_DAISY_SESSION_ID;
  if (
    !root ||
    !token ||
    !sessionKey ||
    !path.isAbsolute(root) ||
    !/^[A-Za-z0-9_-]+$/.test(sessionKey)
  )
    return;
  const bridge = start(ctx, root, token, sessionKey);
  bridge.ready.catch((error) =>
    ctx.logger?.warn?.(
      `daisy bridge failed to listen: ${error?.message || error}`,
    ),
  );
  ctx.effect(() => () => bridge.stop(), "daisy bridge lifecycle");
}
