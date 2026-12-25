import { execFileSync } from "node:child_process";
import { win32 } from "node:path";
import { envGet } from "./helper.ts";

// Keep the package publisher and the relative CLI entry fixed. The registry
// supplies only a package *name*, never the command, directory or arguments.
const packageName =
  /^OpenAI\.Codex_(\d+\.\d+\.\d+\.\d+)_(x64|arm64)__2p2nqsd0c76g0$/i;
const registry =
  "HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages";
let cached: { at: number; names: string[] } | undefined;

export function registeredCodexPackages(): string[] {
  if (process.platform !== "win32") return [];
  if (cached && Date.now() - cached.at < 30000) return cached.names;
  const windows = process.env.SystemRoot;
  if (!windows || !win32.isAbsolute(windows)) return [];
  try {
    const raw = execFileSync(
      win32.join(windows, "System32", "reg.exe"),
      ["query", registry, "/f", "OpenAI.Codex_*", "/k"],
      {
        encoding: "utf8",
        windowsHide: true,
        timeout: 2000,
        stdio: ["ignore", "pipe", "ignore"],
      },
    );
    const names = raw
      .split(/\r?\n/)
      .map((line) => win32.basename(line.trim()))
      .filter((name) => packageName.test(name));
    cached = { at: Date.now(), names };
    return names;
  } catch {
    return [];
  }
}

export function storeCodex(
  name: string,
  env: Record<string, string | undefined>,
  fs: { isFile(p: string): boolean; codexPackages?(): string[] },
): string | null {
  if (!fs.codexPackages) return null;
  const base = envGet(env, "ProgramW6432") || envGet(env, "ProgramFiles");
  if (!base || !/^[a-z]:[\\/]/i.test(base)) return null;
  const root = win32.join(base, "WindowsApps");
  const entry = (pkg: string) =>
    win32.join(root, pkg, "app", "resources", "codex.exe");
  if (!/^codex(?:\.exe)?$/i.test(name)) {
    const old = win32.relative(root, win32.normalize(name)).split("\\")[0]!;
    if (
      !packageName.test(old) ||
      entry(old).toLowerCase() !== win32.normalize(name).toLowerCase()
    )
      return null;
  }
  const candidates = fs
    .codexPackages()
    .filter((n) => packageName.test(n))
    .sort((a, b) => b.localeCompare(a, "en", { numeric: true }));
  for (const pkg of candidates) if (fs.isFile(entry(pkg))) return entry(pkg);
  return null;
}
