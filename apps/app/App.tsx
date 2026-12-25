import React, { useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, View, Text } from "react-native";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { DaisyClient, DaisyError } from "@daisy-ai/client";
import {
  DaisyApp,
  DaisyHostProvider,
  DaisyThemeProvider,
  LoginScreen,
  codeFromHash,
  codeProblem,
  themePreset,
  type ThemePreset,
  hostBrandingProps,
  loadUiLanguage,
  withinBoot,
  uiLanguageLoaded,
  uiText,
  useT,
  readMigrated,
} from "@daisy-ai/ui";
import type { HostBranding } from "@daisy-ai/contracts";
// P6-01 (ADR-151): the web shell only — the Expo native app (and its
// secure store) is gone; a phone opens Daisy in its browser.
// P6-03 (ADR-153): was daisy.auth.v1 (moved on first read).
const key = "daisy.auth.v1";
async function read() {
  try {
    return readMigrated(sessionStorage, key);
  } catch {
    return null;
  }
}
async function write(value: string | null) {
  try {
    if (value) sessionStorage.setItem(key, value);
    else sessionStorage.removeItem(key);
  } catch {
    // Storage refused (a private window): signed in for this page only.
  }
}
/**
 * ADR-163 security review H-1: a session of this browser known to be the
 * owner in person (the PIN was entered in it) — handed over as `keep` when a
 * new tab, or a new `daisy open` link, gets its session, so the PIN is asked
 * once per browser, not once per tab. Per Daisy address; gone at sign-out.
 */
const confirmedKey = "daisy.confirmed.v1";
const themeKey = "daisy.theme.v1";
function readTheme(): ThemePreset {
  try {
    const value = localStorage.getItem(themeKey);
    if (value === "black-orange" || value === "daylight") return value;
  } catch {}
  return "daylight";
}
function readConfirmed(base: string): string | undefined {
  try {
    const v = JSON.parse(localStorage.getItem(confirmedKey) ?? "null");
    return v && v.url === base && typeof v.token === "string" && v.token
      ? v.token
      : undefined;
  } catch {
    return undefined;
  }
}
function writeConfirmed(base: string, token: string | null) {
  try {
    if (token)
      localStorage.setItem(confirmedKey, JSON.stringify({ url: base, token }));
    else localStorage.removeItem(confirmedKey);
  } catch {}
}
/** Keep this page's session as the browser's confirmed one once it is (now, or when the PIN is entered). */
function watchConfirmed(c: DaisyClient): DaisyClient {
  c.onConfirmed = () => writeConfirmed(c.baseUrl, c.token);
  if (c.confirmed) c.onConfirmed();
  return c;
}
// Sub-path deployments (DAISY_BASE_PATH=/daisy at build time): Expo inlines
// the configured experiments.baseUrl, and the API lives under the same prefix.
const basePath = (process.env.EXPO_BASE_URL || "").replace(/\/+$/, "");
const url = window.location.origin + basePath;
/**
 * The passcode in the address bar's `#code=…`, taken out of it (never kept
 * there, never reused); null: none.
 */
function takeHashCode(): string | null {
  const code = codeFromHash(window.location.hash);
  if (code !== null)
    window.history.replaceState(
      null,
      "",
      window.location.pathname + window.location.search,
    );
  return code;
}
/**
 * P6-27 (P5N-7): where the first load is, on the page's root element
 * (`data-daisy-boot`) — for whoever looks at a page that seems stuck
 * (DevTools → Elements). Nothing secret: a stage name only.
 */
function bootStage(stage: string) {
  try {
    if (typeof document !== "undefined")
      document.documentElement.dataset.daisyBoot = stage;
  } catch {}
}
export default function App() {
  // P6-22: the whole page re-renders when the language changes (Settings → Display language).
  useT();
  const [client, setClient] = useState<DaisyClient | null>(null),
    [loginError, setLoginError] = useState({ text: "", n: 0 }),
    [branding, setBranding] = useState<HostBranding | null>(null),
    [ready, setReady] = useState(false),
    // P6-27 (P5N-7): the first load gave up waiting (Daisy did not answer in time).
    [late, setLate] = useState(false);
  // The hashchange listener reads what is shown now (it is added once).
  const signedIn = useRef(false);
  signedIn.current = !!client;
  // Host branding (server DAISY_BRANDING via public /api/health): theme and
  // wording follow the embedding product, e.g. a host UI's palette and
  // 「工具授权」instead of 「审批」. Computed once per branding value.
  const brand = useMemo(() => hostBrandingProps(branding), [branding]);
  const [preset, setPreset] = useState<ThemePreset>(readTheme);
  const activeTheme = brand.theme || themePreset(preset);
  const appearance = brand.theme
    ? undefined
    : {
        preset,
        onChange: (next: ThemePreset) => {
          setPreset(next);
          try {
            localStorage.setItem(themeKey, next);
          } catch {}
        },
      };
  const failed = (text: string) => setLoginError((e) => ({ text, n: e.n + 1 }));
  /** Trade a `daisy open` passcode for this page's session. */
  const trade = async (code: string) => {
    const problem = codeProblem(code, true);
    if (problem) return failed(problem);
    const c = new DaisyClient(url, "");
    try {
      // ADR-163 review H-1: a confirmed session of this browser passes that on.
      await c.webSession(code, readConfirmed(c.baseUrl));
      watchConfirmed(c);
      await write(JSON.stringify({ url: c.baseUrl, token: c.token }));
      setClient(c);
    } catch (e) {
      failed((e as Error).message);
    }
  };
  useEffect(() => {
    if (Platform.OS !== "web" || typeof window === "undefined") return;
    // P4N-5: a new link opened in a tab that already shows this page only
    // changes the hash (no load): its passcode counts the same.
    const changed = () => {
      if (signedIn.current) return;
      const code = takeHashCode();
      if (code !== null) void trade(code);
    };
    window.addEventListener("hashchange", changed);
    return () => window.removeEventListener("hashchange", changed);
  }, []);
  useEffect(() => {
    if (Platform.OS !== "web") return;
    const style = document.createElement("style");
    style.dataset.daisyHiddenScrollbars = "";
    style.textContent = `
      * { scrollbar-width: none !important; -ms-overflow-style: none !important; }
      *::-webkit-scrollbar { width: 0 !important; height: 0 !important; display: none; }
    `;
    document.head.appendChild(style);
    return () => style.remove();
  }, []);
  useEffect(() => {
    if (Platform.OS !== "web") return;
    // P6-20: the page's language is the pack's (setUiPack); a host's own
    // `lang` still wins (an "en" page makes Linux browsers pick Latin-first
    // fallback fonts, so a host that shows Chinese may say zh-CN).
    if (brand.lang) document.documentElement.lang = brand.lang;
    if (brand.title) document.title = brand.title;
  }, [brand]);
  useEffect(() => {
    if (Platform.OS !== "web" || typeof window === "undefined") return;
    // A file let go where nothing takes it (home, settings, the list): never
    // opened by the browser in place of the app. An AI conversation takes
    // files anywhere (chat-drop-zone.web.tsx).
    const keep = (e: DragEvent) => {
      if (Array.from(e.dataTransfer?.types || []).includes("Files"))
        e.preventDefault();
    };
    window.addEventListener("dragover", keep);
    window.addEventListener("drop", keep);
    return () => {
      window.removeEventListener("dragover", keep);
      window.removeEventListener("drop", keep);
    };
  }, []);
  useEffect(() => {
    const brandingLoad =
      Platform.OS === "web"
        ? new DaisyClient(url, "")
            .health()
            .then(async (h) => {
              setBranding(h.branding ?? null);
              // P6-20 (ADR-159): the owner's language before the first frame.
              await loadUiLanguage(new DaisyClient(url, ""), h.language);
            })
            .catch(() => {})
        : Promise.resolve();
    const boot = async () => {
      bootStage("session");
      if (Platform.OS === "web") {
        // P1-03 (5.12): the link `daisy open` printed carries a one-time
        // passcode after `#code=` (never sent to the server in a URL).
        const code = takeHashCode();
        if (code !== null) {
          await trade(code);
          return;
        }
      }
      const value = await read().catch(() => null);
      const a = value ? JSON.parse(value) : null;
      if (a) {
        const c = watchConfirmed(new DaisyClient(a.url, a.token));
        try {
          await c.request("/me");
          setClient(c);
          return;
        } catch (e) {
          if (e instanceof DaisyError && (e.status === 401 || e.status === 403))
            await write(null);
          else {
            setClient(c); // A temporary outage must not erase a valid login.
            return;
          }
        }
      }
      if (Platform.OS !== "web") return;
      // On this machine with the passcode off, the page asks for a session
      // itself; otherwise the login screen asks for the passcode.
      const c = new DaisyClient(url, "");
      try {
        await c.webSession(undefined, readConfirmed(c.baseUrl));
        watchConfirmed(c);
        await write(JSON.stringify({ url: c.baseUrl, token: c.token }));
        setClient(c);
      } catch {
        // Passcode on (a shared machine): log in below.
      }
    };
    // Wait for branding too, so the first frame already has the host's look.
    bootStage("start");
    const booting = Promise.all([boot().catch(() => {}), brandingLoad]);
    // P6-27 (P5N-7): but never forever — after BOOT_LIMIT_MS the page shows
    // its login screen and says why (the load may still finish and let it in).
    void withinBoot(booting).then((r) => {
      bootStage(r === "late" ? "late" : "done");
      if (r === "late") {
        setLate(true);
        if (uiLanguageLoaded()) failed(uiText("ui.app.bootSlow"));
      }
      setReady(true);
    });
    void booting.then(() => bootStage("done"));
  }, []);
  const app = (
    <SafeAreaProvider>
      {late && !client && !uiLanguageLoaded() ? (
        // Gave up waiting before Daisy said a word (no language pack): signs only, and a reload.
        <View
          testID="boot-late"
          style={{
            flex: 1,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: activeTheme.colors.bg,
          }}
        >
          <Text style={{ fontSize: 16, marginBottom: 12 }}>⚠</Text>
          <Pressable
            testID="boot-reload"
            accessibilityRole="button"
            onPress={() => window.location.reload()}
            style={{ paddingHorizontal: 16, paddingVertical: 8 }}
          >
            <Text style={{ fontSize: 20 }}>↻</Text>
          </Pressable>
        </View>
      ) : !ready ? (
        <View
          style={{
            flex: 1,
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: activeTheme.colors.bg,
          }}
        >
          <Text>{uiLanguageLoaded() ? uiText("ui.app.connecting") : "…"}</Text>
        </View>
      ) : client ? (
        <DaisyApp
          client={client}
          host={brand.host}
          appearance={appearance}
          onLogout={() => {
            void client.webLogout().catch(() => {});
            void write(null);
            writeConfirmed(client.baseUrl, null);
            setClient(null);
          }}
          onToken={(token) => {
            client.token = token;
            void write(JSON.stringify({ url: client.baseUrl, token }));
          }}
        />
      ) : (
        <LoginScreen
          // A new failed link shows its error (the screen may be up already).
          key={loginError.n}
          defaultUrl={url}
          showUrl={Platform.OS !== "web"}
          initialError={loginError.text}
          keepFor={readConfirmed}
          onLogin={(c) => {
            void write(JSON.stringify({ url: c.baseUrl, token: c.token }));
            setClient(watchConfirmed(c));
          }}
        />
      )}
    </SafeAreaProvider>
  );
  const copied = brand.copy ? (
    <DaisyHostProvider copy={brand.copy}>{app}</DaisyHostProvider>
  ) : (
    app
  );
  return <DaisyThemeProvider value={activeTheme}>{copied}</DaisyThemeProvider>;
}
