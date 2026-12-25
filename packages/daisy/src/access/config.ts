/**
 * P1-03: the access settings this Daisy keeps in its data directory
 * (ADR-102: `config.json`, 0600) — the local port it settled on (D-30)
 * and the passcode mode (D-09). Written whole, through a temporary file,
 * so a crash never leaves half a file.
 *
 * Local-only edition: there is no outside face any more; an `external`
 * section an older config.json still carries is ignored (and never read
 * as permission to listen anywhere but 127.0.0.1).
 */
import {
  chmodSync,
  existsSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

export type PasscodeMode = "auto" | "on" | "off";
export interface AccessConfig {
  ports: { local?: number };
  passcode: PasscodeMode;
}

const file = (dataDir: string) => join(dataDir, "config.json");

/** The settings (defaults where absent or unreadable — never more open). */
export function readAccessConfig(dataDir: string): AccessConfig {
  let raw: any = {};
  try {
    if (existsSync(file(dataDir)))
      raw = JSON.parse(readFileSync(file(dataDir), "utf8")) || {};
  } catch {
    raw = {};
  }
  const port = (v: unknown) =>
    Number.isInteger(v) && (v as number) > 0 && (v as number) < 65536
      ? (v as number)
      : undefined;
  return {
    ports: { local: port(raw.ports?.local) },
    passcode: ["auto", "on", "off"].includes(raw.passcode) ? raw.passcode : "auto",
  };
}

/** Merge `patch` into the settings on disk (other keys kept). */
export function writeAccessConfig(
  dataDir: string,
  patch: (c: AccessConfig) => AccessConfig,
): AccessConfig {
  let raw: any = {};
  try {
    if (existsSync(file(dataDir)))
      raw = JSON.parse(readFileSync(file(dataDir), "utf8")) || {};
  } catch {
    raw = {};
  }
  const next = patch(readAccessConfig(dataDir));
  // The outside-face settings of an older Daisy are dropped for good.
  delete raw.external;
  const out = { ...raw, ...next };
  const tmp = file(dataDir) + `.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(out, null, 2) + "\n", { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file(dataDir));
  return next;
}

/** Another section of config.json (the UI language, P6-20), read as written. */
export function readConfigSection(dataDir: string, key: string): unknown {
  try {
    if (!existsSync(file(dataDir))) return undefined;
    const raw = JSON.parse(readFileSync(file(dataDir), "utf8"));
    return raw && typeof raw === "object" ? raw[key] : undefined;
  } catch {
    return undefined;
  }
}

/** Set (or, `undefined`, remove) one section of config.json; the rest is kept. */
export function writeConfigSection(dataDir: string, key: string, value: unknown): void {
  let raw: any = {};
  try {
    if (existsSync(file(dataDir)))
      raw = JSON.parse(readFileSync(file(dataDir), "utf8")) || {};
  } catch {
    raw = {};
  }
  if (value === undefined) delete raw[key];
  else raw[key] = value;
  const tmp = file(dataDir) + `.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(raw, null, 2) + "\n", { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file(dataDir));
}
