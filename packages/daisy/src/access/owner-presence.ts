/**
 * ADR-164 §1 (audit D-RK-A01): is the person at this computer the owner?
 * Asked by the operating system itself, in its own window — never by Daisy
 * taking a password.
 *
 * Why here and not in the command line: the owner's AI runs as the same OS
 * user, reads the command line's credential and can run any command, with
 * a terminal of its own making. Whatever the `daisy` command checks, the
 * AI skips by calling the interface directly. So the check is made by this
 * process — the one that will do the reset — and its answer comes from a
 * program of the system's, started by absolute path with a fixed
 * environment, whose window the AI cannot type into and whose secret (the
 * account password, the fingerprint) the AI does not have.
 *
 *   macOS   `/usr/bin/osascript` … `with administrator privileges`: the
 *           system's password window (SecurityAgent). Only in a graphical
 *           login session (`launchctl managername` = Aqua) and for a
 *           member of `admin`; each call asks afresh (the right is not
 *           shared between processes).
 *   Linux   `pkexec` with a graphical polkit agent (`--disable-internal-agent`:
 *           never a text prompt on some terminal). Only with a display
 *           and for a member of an administrators' group (ADMIN_GROUPS).
 *   else    none — the caller falls back to the wait (pin.ts).
 *
 * Three answers, and what each is taken for:
 *   verified     the system said yes, and not faster than a person can type
 *                (`resetMinHumanMs`: a yes that fast came from a cached or
 *                password-less right — nobody was asked);
 *   denied       the person said no, the window timed out, the program was
 *                killed, or anything unexpected: no reset, no fallback;
 *   unavailable  the system could ask nobody (no session, no agent, the
 *                program missing, or it answered too fast): the wait.
 * Only what the system itself reports as "cannot interact" is
 * `unavailable` — a killed helper is `denied`, so killing it gains nothing.
 *
 * Under `node --test` the system is never asked (kind `none`): tests pass
 * their own (`createApp({ ownerPresence })`).
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { PIN_LIMITS } from "../../../contracts/src/limits.ts";

export type PresenceResult = "verified" | "denied" | "unavailable";
export type PresenceKind = "macos" | "linux-polkit" | "none" | "test";

export interface OwnerPresence {
  /** Which check this machine has (decided once, without asking anyone). */
  kind(): PresenceKind;
  /**
   * Ask now. `prompt`: what the window says (one or two sentences, the
   * owner's language). Aborting `signal` closes the window (→ denied).
   */
  verify(o: { prompt: string; timeoutMs: number; signal?: AbortSignal }): Promise<PresenceResult>;
}

/** What `run` answers: how the program ended. */
export interface RunResult {
  /** The exit code; null when it did not start or was killed. */
  code: number | null;
  stderr: string;
  /** It could not be started at all (missing, not executable). */
  spawnError: boolean;
  /** Killed (the timeout, the abort signal, someone else). */
  killed: boolean;
}
export type Run = (file: string, args: string[], o: { timeoutMs: number; signal?: AbortSignal }) => Promise<RunResult>;

/** A fixed, minimal environment: nothing of the caller's reaches the system's helper. */
const HELPER_ENV = (env: Record<string, string | undefined>): Record<string, string | undefined> => {
  const out: Record<string, string | undefined> = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", LANG: env.LANG ?? "en_US.UTF-8" };
  for (const k of ["HOME", "USER", "LOGNAME", "DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "XDG_SESSION_ID"])
    if (env[k]) out[k] = env[k];
  return out;
};

const realRun: Run = (file, args, o) =>
  new Promise((resolve) => {
    const child = execFile(
      file,
      args,
      { env: HELPER_ENV(process.env) as NodeJS.ProcessEnv, timeout: o.timeoutMs, killSignal: "SIGKILL", maxBuffer: 64 * 1024, ...(o.signal ? { signal: o.signal } : {}) },
      (err: any, _stdout: unknown, stderr: unknown) => {
        if (!err) return resolve({ code: 0, stderr: String(stderr), spawnError: false, killed: false });
        const spawnError = typeof err.code === "string" && ["ENOENT", "EACCES", "ENOEXEC"].includes(err.code);
        const killed = !!err.killed || err.name === "AbortError" || err.code === "ABORT_ERR" || !!err.signal;
        resolve({ code: typeof err.code === "number" ? err.code : null, stderr: String(stderr), spawnError, killed });
      },
    );
    child.stdin?.end();
  });

/** One short command's standard output ("" on any failure). */
const say = (file: string, args: string[]): Promise<string> =>
  new Promise((resolve) => {
    if (!existsSync(file)) return resolve("");
    execFile(file, args, { env: HELPER_ENV(process.env) as NodeJS.ProcessEnv, timeout: 5000 }, (err: unknown, stdout: unknown) =>
      resolve(err ? "" : String(stdout).trim()),
    );
  });

const OSASCRIPT = "/usr/bin/osascript";
/** The prompt goes in as an argument, never into the script's text. */
const OSA_ARGS = (prompt: string) => [
  "-e",
  "on run argv",
  "-e",
  'do shell script "/usr/bin/true" with prompt (item 1 of argv) with administrator privileges',
  "-e",
  "end run",
  "--",
  prompt,
];
/**
 * The error number in osascript's last line (`… (-128)`) when the system
 * could not show a window at all: -1713 (no user interaction allowed) and
 * -60007 (errAuthorizationInteractionNotAllowed). A cancel (-128, -60006),
 * a refusal (-60005), a timeout (-1712) and anything else is `denied`.
 */
const OSA_CANNOT_ASK = /\((-1713|-60007)\)\s*$/m;

const PKEXEC = ["/usr/bin/pkexec", "/bin/pkexec"];
/** Linux: the groups polkit takes for administrators on the common distributions (Debian / Ubuntu, Fedora / Arch, older Ubuntu). */
const ADMIN_GROUPS = "sudo wheel admin".split(" ");
const TRUE = ["/usr/bin/true", "/bin/true"];

export interface SystemPresenceOptions {
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
  /** Runs the system's helper (tests put a fake). */
  run?: Run;
  /** `launchctl managername` (macOS) — tests. */
  sessionType?: () => Promise<string>;
  /** The groups of this OS user — tests. */
  groups?: () => Promise<string[]>;
  exists?: (path: string) => boolean;
  now?: () => number;
  /** Under `node --test` the real system is never asked unless a test says so. */
  allowInTests?: boolean;
}

/** The system's own check of the person at this computer, as this machine has it. */
export function systemOwnerPresence(o: SystemPresenceOptions = {}): OwnerPresence & { ready: Promise<PresenceKind> } {
  const platform = o.platform ?? process.platform;
  const env = o.env ?? process.env;
  const run = o.run ?? realRun;
  const exists = o.exists ?? existsSync;
  const now = o.now ?? Date.now;
  const groups = o.groups ?? (async () => (await say("/usr/bin/id", ["-Gn"])).split(/\s+/).filter(Boolean));
  let kind: PresenceKind = "none";
  const detect = async (): Promise<PresenceKind> => {
    if (env.NODE_TEST_CONTEXT && !o.allowInTests) return "none";
    try {
      if (platform === "darwin") {
        if (!exists(OSASCRIPT)) return "none";
        const session = await (o.sessionType ?? (() => say("/bin/launchctl", ["managername"])))();
        if (session !== "Aqua") return "none";
        return (await groups()).includes("admin") ? "macos" : "none";
      }
      if (platform === "linux") {
        if (!PKEXEC.some(exists) || !TRUE.some(exists)) return "none";
        if (!env.DISPLAY && !env.WAYLAND_DISPLAY) return "none";
        const g = await groups();
        return ADMIN_GROUPS.some((x) => g.includes(x)) ? "linux-polkit" : "none";
      }
    } catch {}
    return "none";
  };
  const ready = detect().then((k) => (kind = k));
  return {
    ready,
    kind: () => kind,
    async verify({ prompt, timeoutMs, signal }) {
      await ready;
      if (kind === "none") return "unavailable";
      const started = now();
      const r =
        kind === "macos"
          ? await run(OSASCRIPT, OSA_ARGS(prompt), { timeoutMs, ...(signal ? { signal } : {}) })
          : await run(PKEXEC.find(exists)!, ["--disable-internal-agent", TRUE.find(exists)!], { timeoutMs, ...(signal ? { signal } : {}) });
      if (r.spawnError) return "unavailable";
      if (r.killed) return "denied";
      if (r.code === 0)
        // Nobody types a password this fast: a right that needed no one.
        return now() - started < PIN_LIMITS.resetMinHumanMs ? "unavailable" : "verified";
      if (kind === "macos") return OSA_CANNOT_ASK.test(r.stderr.trim()) ? "unavailable" : "denied";
      // pkexec(1): 126 — not authorized or the window was dismissed; 127 — no agent, or another error.
      return r.code === 127 ? "unavailable" : "denied";
    },
  };
}
