/**
 * 设置 (P1-08, 5.10). R2: grouped by what they are for, each group folded
 * with a plain sentence or two about what is inside, at most two levels
 * (group › item), the operations that interrupt work or cannot be undone
 * last and marked. Each group is described in ADR-162.
 *
 *   ai         AI accounts (harness logins / profiles), working folders
 *   language   the owner's display language
 *   security   PIN, who can open this page (this computer only), the passcode
 *   machine    autostart, updates (restart when idle)
 *   advanced   the layered prompt (mine, the admin's), the embedding note
 *   danger     restart now, resetting the PIN (command line only)
 *
 * Local-only: no sharing group, no paired devices and no resident agents
 * page. No machine table (one Daisy, one machine: D-01, P1-03).
 */
import { Text } from "./primitives";
import React, { useEffect } from "react";
import { View, ScrollView } from "react-native";
import { DaisyClient, type Catalog } from "@daisy-ai/client";
import type { User } from "@daisy-ai/contracts";
import { useDaisyTheme } from "./theme";
import { MyPromptPanel } from "./prompt-layers";
import { PinSettings, usePin } from "./pin";
import { HarnessIdentities } from "./identities";
import { AccessSettings } from "./access-settings";
import {
  AutostartSettings,
  UpdateSettings,
  WorkspaceSettings,
} from "./machine-settings";
import { LanguageSettings } from "./language-settings";
import { loadUiLanguage, uiLanguageLoaded, useT } from "./i18n";
import { Explain, Fold } from "./fold";
import { SETTINGS_GROUPS, type SettingsGroupId } from "./settings-groups";
import { ThemeSettings } from "./theme-settings";
import type { ThemePreset } from "./theme-presets";

export function Settings({
  client,
  catalog,
  user,
  onRefresh,
  hideNodeSettings = false,
  hideDeveloperInfo = false,
  hostName,
  top,
  bottom,
  hideWorkspaces = false,
  appearance,
}: {
  client: DaisyClient;
  catalog: Catalog;
  user: User | null;
  onRefresh: () => Promise<void>;
  /**
   * The host manages this machine itself (branding hideNodeSettings): no
   * access, devices, this-machine group or restart-now.
   */
  hideNodeSettings?: boolean;
  /** Hide the developer integration note (branding hideDeveloperInfo). */
  hideDeveloperInfo?: boolean;
  /** The embedding product, e.g. "the host UI" (branding hostName). */
  hostName?: string;
  /** Host content at the top, e.g. the host's own service switch. */
  top?: React.ReactNode;
  /** Hide 工作目录 (the host picks directories itself). */
  hideWorkspaces?: boolean;
  /** Host content at the bottom (e.g. defaults for new chats). */
  bottom?: React.ReactNode;
  appearance?: { preset: ThemePreset; onChange: (preset: ThemePreset) => void };
}) {
  const { C, s, sp } = useDaisyTheme();
  const t = useT();
  const pin = usePin();
  // P6-20: an embedding host that did not load the language pack gets it here.
  useEffect(() => {
    if (!uiLanguageLoaded()) void loadUiLanguage(client);
  }, [client]);
  // No PIN yet: the group that sets it is open (the banner leads here).
  const needsPin = pin.available && !!pin.status && !pin.status.set;
  const content: Record<SettingsGroupId, React.ReactNode> = {
    ai: (
      <>
        <HarnessIdentities
          client={client}
          catalog={catalog}
          onRefresh={onRefresh}
        />
        {hideWorkspaces ? null : (
          <WorkspaceSettings
            client={client}
            catalog={catalog}
            onRefresh={onRefresh}
          />
        )}
      </>
    ),
    language: (
      <>
        <LanguageSettings client={client} />
        {appearance ? (
          <ThemeSettings
            value={appearance.preset}
            onChange={appearance.onChange}
          />
        ) : null}
      </>
    ),
    security: (
      <>
        <PinSettings client={client} />
        {hideNodeSettings ? null : <AccessSettings client={client} />}
      </>
    ),
    machine: hideNodeSettings ? null : (
      <>
        <AutostartSettings client={client} />
        <UpdateSettings client={client} catalog={catalog} part="status" />
      </>
    ),
    advanced: (
      <>
        {user ? <MyPromptPanel client={client} user={user} /> : null}
        {!hideDeveloperInfo ? (
          <View style={[s.card, { backgroundColor: C.soft, borderWidth: 0 }]}>
            <Text style={s.h3}>{t("ui.settings.embed.title")}</Text>
            <Text style={s.muted}>{t("ui.settings.embed.body")}</Text>
          </View>
        ) : null}
      </>
    ),
    danger: (
      <>
        {hideNodeSettings ? null : (
          <UpdateSettings client={client} catalog={catalog} part="danger" />
        )}
        <View style={[s.card, { gap: 8 }]} testID="settings-pin-reset">
          <Text style={s.h3}>{t("ui-settings.danger.pinReset.title")}</Text>
          <Explain text={t("ui-settings.danger.pinReset.explain")} />
        </View>
      </>
    ),
  };
  const group = (g: (typeof SETTINGS_GROUPS)[number]) =>
    content[g.id] ? (
      <Fold
        key={g.id + (g.id === "security" && needsPin ? ":pin" : "")}
        testID={`settings-group-${g.id}`}
        title={t.dynamic(`ui-settings.group.${g.id}.title`)}
        summary={t.dynamic(`ui-settings.group.${g.id}.summary`)}
        tone={g.danger ? "danger" : "normal"}
        open={g.id === "security" && needsPin}
        badge={
          g.id === "security" && needsPin
            ? t("ui-settings.group.security.needsPin")
            : undefined
        }
      >
        {content[g.id]}
      </Fold>
    ) : null;
  return (
    <ScrollView
      testID="settings"
      contentContainerStyle={{
        padding: sp(26),
        gap: sp(16),
        maxWidth: 1000,
        width: "100%",
        alignSelf: "center",
      }}
    >
      <View style={{ gap: 8 }}>
        <Text style={s.title}>{t("ui.settings.title")}</Text>
        <Text style={s.muted}>
          {hideNodeSettings && hostName
            ? t("ui.settings.introHosted", { host: hostName })
            : t("ui.settings.intro")}
        </Text>
      </View>
      {top}
      {SETTINGS_GROUPS.filter((g) => !g.danger).map(group)}
      {/* Host content (e.g. defaults for new chats), before the dangerous part. */}
      {bottom}
      {SETTINGS_GROUPS.filter((g) => g.danger).map(group)}
    </ScrollView>
  );
}
