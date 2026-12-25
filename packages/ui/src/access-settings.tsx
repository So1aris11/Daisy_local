/**
 * P1-08: 设置 › 连接与安全 › 谁能打开这个网页 (D-09, D-24, D-31, 5.12).
 * GET /api/access; changing the passcode needs the PIN (a grant from
 * `usePin()`). Local-only: the page is this computer's; there is no
 * outside face or external origin list to configure.
 */
import React, { useCallback, useEffect, useState } from "react";
import { View } from "react-native";
import type { DaisyClient } from "@daisy-ai/client";
import { api, type AccessStatus } from "@daisy-ai/contracts";
import { Button, ErrorBox, Text } from "./primitives";
import { useDaisyTheme } from "./theme";
import { PinCancelled, usePin } from "./pin";
import { accessSummary } from "./settings-view";
import { t as uiT, useT } from "./i18n";

export function AccessSettings({ client }: { client: DaisyClient }) {
  const { s } = useDaisyTheme();
  const t = useT();
  const pin = usePin();
  const [st, setSt] = useState<AccessStatus | null>(null),
    [error, setError] = useState(""),
    [busy, setBusy] = useState("");
  const load = useCallback(async () => {
    try {
      setSt(await client.access());
    } catch (e: any) {
      setError(e.message);
    }
  }, [client]);
  useEffect(() => {
    void load();
  }, [load]);
  /** Run `fn` with a PIN grant; a closed PIN dialog is not an error. */
  const withPin = async (
    key: string,
    why: string,
    fn: (grant: string) => Promise<unknown>,
  ) => {
    setError("");
    setBusy(key);
    try {
      const g = await pin.grant(why);
      await fn(g);
      await load();
      return true;
    } catch (e: any) {
      if (!(e instanceof PinCancelled)) {
        // A grant that ran out between the dialog and the call.
        if (e.code === "pin_required") pin.forget();
        setError(e.message);
      }
      return false;
    } finally {
      setBusy("");
    }
  };
  if (!st)
    return (
      <View style={s.card} testID="settings-access">
        <Text style={s.h3}>{t("ui-access.title")}</Text>
        {error ? <ErrorBox text={error} /> : <Text style={s.muted}>{t("ui.common.loading")}</Text>}
      </View>
    );
  return (
    <View style={[s.card, { gap: 12 }]} testID="settings-access">
      <View style={{ gap: 4 }}>
        <Text style={s.h3}>{t("ui-access.title")}</Text>
        <Text style={[s.muted, { fontSize: 12 }]} testID="access-summary">
          {accessSummary(st)}
        </Text>
      </View>
      <View style={{ gap: 6 }}>
        <Text style={s.label}>{t("ui-access.local.title")}</Text>
        <Text style={[s.muted, { fontSize: 12 }]}>
          {t("ui-access.local.line", {
            url: st.local.url ? t("ui-access.local.url", { url: st.local.url }) : "",
            source: st.local.portSource ? t("ui-access.local.portSource", { source: portSource(st.local.portSource) }) : "",
          })}
        </Text>
      </View>
      <View style={{ gap: 8 }}>
        <Text style={s.label}>{t("ui-access.passcode.title")}</Text>
        <Text style={[s.muted, { fontSize: 12 }]}>
          {t("ui-access.passcode.hint", {
            state: st.passcode.effective ? t("ui-access.passcode.on") : t("ui-access.passcode.off"),
            shared: st.passcode.sharedHost ? t("ui-access.passcode.shared") : "",
          })}
        </Text>
        <View style={[s.row, { flexWrap: "wrap" }]} testID="access-passcode">
          {(["auto", "on", "off"] as const).map((m) => (
            <Button
              key={m}
              testID={`access-passcode-${m}`}
              variant={st.passcode.mode === m ? "primary" : "soft"}
              busy={busy === `pass-${m}`}
              onPress={() =>
                st.passcode.mode === m
                  ? undefined
                  : void withPin(`pass-${m}`, t("ui-access.passcode.pinWhy"), (g) =>
                      client.call(api.access.passcode, { body: { mode: m } }, { pinGrant: g }),
                    )
              }
            >
              {t.dynamic(`ui-access.passcode.mode.${m}`)}
            </Button>
          ))}
        </View>
      </View>
      <ErrorBox text={error} />
    </View>
  );
}

const PORT_SOURCES = ["derived", "remembered", "given", "moved"];
const portSource = (p: string) => (PORT_SOURCES.includes(p) ? uiT.dynamic(`ui-access.portSource.${p}`) : p);
