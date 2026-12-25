import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { LocalizedError } from "../app/errors.ts";

const MAX_FILE_BYTES = 16 * 1024 * 1024;

function invalid(): never {
  throw new LocalizedError(
    400,
    "orchestration_state",
    "server-orchestration.state",
  );
}

function within(root: string, path: string) {
  const rel = relative(root, path);
  return (
    rel === "" ||
    (!rel.startsWith(".." + (process.platform === "win32" ? "\\" : "/")) &&
      !isAbsolute(rel) &&
      rel !== "..")
  );
}

export interface OrchestrationFileCheckResult {
  path: string;
  exists: boolean;
  matches: boolean;
  size?: number;
  sha256?: string;
  trailingNewline?: boolean;
  textMatch?: boolean;
  bytesMatch?: boolean;
  sha256Match?: boolean;
  text?: never;
}

export function checkOrchestrationFile(
  workspaceRoot: string,
  args: {
    path?: unknown;
    expectedText?: unknown;
    expectedBase64?: unknown;
    expectedSha256?: unknown;
  },
): OrchestrationFileCheckResult {
  const input = String(args.path || "").trim();
  if (!input || input.length > 4096) invalid();
  const root = realpathSync(workspaceRoot);
  const candidate = resolve(root, input);
  if (!within(root, candidate)) invalid();
  let path: string;
  try {
    path = realpathSync(candidate);
  } catch (error) {
    if ((error as { code?: string })?.code === "ENOENT")
      return { path: candidate, exists: false, matches: false };
    throw error;
  }
  if (!within(root, path) || !statSync(path).isFile()) invalid();
  const size = statSync(path).size;
  if (size > MAX_FILE_BYTES) invalid();
  const bytes = readFileSync(path);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const result: {
    path: string;
    exists: true;
    matches: boolean;
    size: number;
    sha256: string;
    trailingNewline: boolean;
    textMatch?: boolean;
    bytesMatch?: boolean;
    sha256Match?: boolean;
  } = {
    path,
    exists: true,
    matches: true,
    size,
    sha256,
    trailingNewline:
      bytes.length > 0 && (bytes.at(-1) === 10 || bytes.at(-1) === 13),
  };
  if (args.expectedText !== undefined) {
    result.textMatch = bytes.equals(
      Buffer.from(String(args.expectedText), "utf8"),
    );
    result.matches &&= result.textMatch;
  }
  if (args.expectedBase64 !== undefined) {
    const expected = Buffer.from(String(args.expectedBase64), "base64");
    if (expected.length > MAX_FILE_BYTES) invalid();
    result.bytesMatch = bytes.equals(expected);
    result.matches &&= result.bytesMatch;
  }
  if (args.expectedSha256 !== undefined) {
    result.sha256Match = sha256 === String(args.expectedSha256).toLowerCase();
    result.matches &&= result.sha256Match;
  }
  return result;
}
