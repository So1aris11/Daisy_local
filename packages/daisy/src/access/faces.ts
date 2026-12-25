/**
 * P1-03 (D-31, ADR-101, ADR-110), local-only edition: there is exactly
 * one listener — the local face, 127.0.0.1 only, plain HTTP, Fastify's own
 * server (main.ts / daemon.ts listen; the port by ports.ts). It takes the
 * command-line credential, the AI's working credential (local only, its
 * turn still running) and local web sessions.
 *
 * Which face a request came in on is decided by the server that accepted
 * the connection (every socket is tagged when accepted), never by its
 * address or headers. With a single local listener there is nothing else to
 * tag, and no TLS or certificates to handle.
 */
import type { Server } from "node:http";
import { Socket as NetSocket, type Socket } from "node:net";
import type { FastifyInstance } from "fastify";
import type { Face, PortSource } from "./ports.ts";

export const FACE = Symbol.for("daisy.face");

/** Tag every connection `server` accepts with its face (the local face). */
export function tagFace(server: Server, _face: Face = "local") {
  const tag = (s: Socket) => {
    (s as any)[FACE] = "local";
  };
  server.on("connection", tag);
  server.on("secureConnection", tag);
}

/**
 * The face a request came in on. Local-only: every listener is the local
 * one; an in-process request (`app.inject`) is local too.
 */
export function faceOf(_req: any): Face {
  return "local";
}

/** Rate-limit bucket when no credential names the caller: per address. */
export function rateIdOf(req: any): string {
  return `local:ip:${req.ip}`;
}

/** Where a request came from (audit): the socket's address. */
export function callerOf(req: any): string | null {
  return typeof req?.ip === "string" && req.ip ? req.ip : null;
}

export interface FaceInfo {
  url: string | null;
  port: number | null;
  source: PortSource | null;
}

export class Faces {
  local: FaceInfo = { url: null, port: null, source: null };
  /** Told when the face starts / stops (runtime file). */
  onChange: () => void = () => {};
  constructor(
    private app: FastifyInstance,
    private dataDir: string,
  ) {}

  /** main.ts / daemon.ts: the local face is listening on `port`. */
  setLocal(port: number, source: PortSource) {
    this.local = { url: `http://127.0.0.1:${port}`, port, source };
    this.onChange();
  }

  /** `Host` values the local face answers to (DNS rebinding: anything else is refused). */
  hostAllowed(_face: Face, host: string | undefined): boolean {
    if (!host) return false;
    const h = host.toLowerCase();
    // In-process requests (tests) carry `localhost:80` / no port.
    const p = this.local.port;
    return p === null
      ? /^(127\.0\.0\.1|localhost)(:\d+)?$/.test(h)
      : h === `127.0.0.1:${p}` || h === `localhost:${p}`;
  }

  /** The origin a page served by the local face has (requests must carry exactly it). */
  originAllowed(_face: Face, origin: string, host: string | undefined): boolean {
    if (!this.hostAllowed("local", host)) return false;
    return origin.toLowerCase() === `http://${host!.toLowerCase()}`;
  }
}
