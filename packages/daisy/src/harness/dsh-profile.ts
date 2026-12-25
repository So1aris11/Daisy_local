import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

const review = "@deepseek-ai/dsh-experimental-auto-review";
const bridge = "@daisy-ai/dsh-bridge";
const source = resolve(import.meta.dirname, "../../../dsh-daisy-bridge");
const original = "daisy";
let selected = original;
export const dshProfile = () => selected;
export const dshLaunchArgs = (args: readonly string[]) =>
  selected !== original && args.length === 1 && args[0] === "acp"
    ? ["--profile", selected]
    : [...args];

export function activateDshProfile(version: string) {
  selected = original;
  selected = prepareDshProfile(version);
  return selected;
}

// A v0.2 user-installed auto-review shadows the copy shipped with v0.3.
// Create an adjacent, self-contained profile only for the standard Daisy
// installation. Do not move DSH_HOME (sessions, provider settings or login).
export function prepareDshProfile(
  version: string,
  home = process.env.DSH_HOME || join(homedir(), ".dsh"),
) {
  const v = /^(\d+)\.(\d+)\.\d+/.exec(version.trim());
  if (!v || (Number(v[1]) === 0 && Number(v[2]) < 3)) return original;
  const parent = join(resolve(home), "profiles"),
    base = join(parent, original);
  const manifest = join(base, "package.json");
  if (!existsSync(manifest)) return original;
  const meta = JSON.parse(readFileSync(manifest, "utf8"));
  const expected = [
    "@deepseek-ai/dsh-base",
    "@deepseek-ai/dsh-acp-app",
    bridge,
    review,
  ];
  if (
    meta.name !== "dsh-profile-daisy" ||
    JSON.stringify(meta.dsh?.profile?.bundles) !== JSON.stringify(expected) ||
    Object.keys(meta.dependencies || {}).some(
      (k) => k !== review && k !== bridge,
    )
  )
    return original;
  const patch = join(base, "cordis.patch.yml");
  const files = new Map<string, Buffer>();
  files.set(
    "package.json",
    Buffer.from(
      JSON.stringify({
        name: "dsh-profile-daisy",
        private: true,
        dsh: meta.dsh,
      }),
    ),
  );
  files.set(
    "cordis.patch.yml",
    existsSync(patch) ? readFileSync(patch) : Buffer.from("[]\n"),
  );
  for (const name of ["package.json", "cordis.patch.yml", "lib/index.js"]) {
    files.set(
      join("node_modules", bridge, name),
      readFileSync(join(source, name)),
    );
  }
  const hash = createHash("sha256");
  for (const [file, contents] of files) hash.update(file).update(contents);
  const name = "daisy-bundled-" + hash.digest("hex").slice(0, 16);
  const dest = join(parent, name);
  if (!existsSync(dest)) {
    const temp = mkdtempSync(join(parent, "daisy-stage-"));
    try {
      for (const [file, contents] of files) {
        const path = join(temp, file);
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        writeFileSync(path, contents, { mode: 0o600, flag: "wx" });
      }
      try {
        renameSync(temp, dest);
      } catch (e) {
        if (!existsSync(dest)) throw e;
      }
    } finally {
      if (existsSync(temp)) rmSync(temp, { recursive: true, force: true });
    }
  }
  // A second Runner can finish first. Never overwrite local changes.
  for (const [file, contents] of files)
    if (!readFileSync(join(dest, file)).equals(contents))
      throw Error("dsh_profile_modified");
  return name;
}
