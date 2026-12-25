import React, { useEffect, useState } from "react";
import { View } from "react-native";
import type { DaisyClient } from "@daisy-ai/client";
import {
  harnessName,
  PERMISSION_POLICIES,
  permissionModes,
  permissionPolicyOf,
  permissionPolicyTarget,
  shownName,
  type Session,
} from "@daisy-ai/contracts";
import type { Catalog } from "@daisy-ai/client";
import { Dialog } from "./index";
import { Button, Field, Text } from "./primitives";
import { useDaisyTheme } from "./theme";
import { SessionPromptSection } from "./prompt-layers";
import { useT } from "./i18n";
import { Explain, Fold } from "./fold";
import { ReviewPolicySettings } from "./orchestration";

/**
 * 会话设置. R2: what most people need first — the name, and what this
 * conversation runs on (the AI and account, the working folder, the
 * permission mode), each said in plain words with where to change it;
 * the rest — how Daisy's reminders join a running turn, its own prompt
 * additions — folded under 「高级设置」, each with what it does;
 * archive / delete last. Local-only: a session cannot be made public.
 */
export function SessionSettingsDialog({
  client,
  sessionId,
  session,
  onClose,
  onArchive,
  onDelete,
  onRenamed,
  onSessionChange,
}: {
  client: DaisyClient;
  sessionId: string;
  session?: Session;
  onClose: () => void;
  onArchive: () => void;
  onDelete: () => void;
  onRenamed?: (title: string) => void;
  onSessionChange?: (session: Session) => void;
}) {
  const { C, s } = useDaisyTheme();
  const t = useT();
  return (
    <Dialog title={t("ui-settings.session.title")} onClose={onClose}>
      <SessionBasicsPanel
        client={client}
        sessionId={sessionId}
        session={session}
        onRenamed={onRenamed}
        showWake={false}
      />
      {session ? <SessionFacts client={client} session={session} /> : null}
      {session ? (
        <SessionPermissionSettings
          client={client}
          session={session}
          onChanged={onSessionChange}
        />
      ) : null}
      {session?.orchestration &&
      ["main", "reviewer"].includes(session.orchestration.role) &&
      session.orchestration.scheduling !== "manual" ? (
        <ReviewPolicySettings
          key={session.orchestration.runId}
          client={client}
          ownerId={session.ownerId}
          runId={session.orchestration.runId}
          sessionId={session.id}
        />
      ) : null}
      <Fold
        card={false}
        testID="session-advanced"
        title={t("ui-settings.session.advanced.title")}
        summary={t("ui-settings.session.advanced.summary")}
      >
        <SessionBasicsPanel
          client={client}
          sessionId={sessionId}
          session={session}
          showName={false}
        />
        {/* This session's own prompt additions, and what it really gets. */}
        <SessionPromptSection
          client={client}
          sessionId={sessionId}
          session={session}
        />
      </Fold>
      <View style={{ height: 1, backgroundColor: C.line }} />
      <Explain text={t("ui-settings.session.archiveExplain")} />
      <View style={[s.row, { gap: 8, justifyContent: "flex-end" }]}>
        <Button
          variant="outline"
          testID="session-settings-archive"
          onPress={onArchive}
        >
          {session?.archived
            ? t("ui-settings.session.unarchive")
            : t("ui-settings.session.archive")}
        </Button>
        <Button
          variant="danger"
          testID="session-settings-delete"
          onPress={onDelete}
        >
          {t("ui-settings.session.delete")}
        </Button>
      </View>
    </Dialog>
  );
}

/** The AI, identity and working folder; permissions are editable below. */
function SessionFacts({
  client,
  session,
}: {
  client: DaisyClient;
  session: Session;
}) {
  const { C, s } = useDaisyTheme();
  const t = useT();
  const [cat, setCat] = useState<Catalog | null>(null);
  useEffect(() => {
    void client.catalog().then(setCat, () => {});
  }, [client]);
  const profile = cat?.profiles.find((p) => p.id === session.profileId);
  const ws = cat?.workspaces.find((w) => w.id === session.workspaceId);
  const fact = (
    label: string,
    value: string,
    explain: string,
    testID: string,
  ) => (
    <View style={{ gap: 3 }} testID={testID}>
      <Text style={s.label}>{label}</Text>
      <Text selectable style={{ fontSize: 13, color: C.ink }}>
        {value}
      </Text>
      <Explain text={explain} />
    </View>
  );
  return (
    <View style={{ gap: 12 }} testID="session-facts">
      {fact(
        t("ui-settings.session.facts.ai"),
        profile
          ? t("ui-settings.session.facts.aiValue", {
              harness: harnessName(session.agent, t),
              profile: shownName("profile", profile, t),
            })
          : harnessName(session.agent, t),
        t("ui-settings.session.facts.aiExplain"),
        "session-facts-ai",
      )}
      {fact(
        t("ui-settings.session.facts.folder"),
        `${ws?.path ?? "…"}${
          session.workspaceMode && session.workspaceMode !== "shared"
            ? ` · ${t.dynamic(`ui-settings.session.facts.folderMode.${session.workspaceMode}`)}`
            : ""
        }`,
        t("ui-settings.session.facts.folderExplain"),
        "session-facts-folder",
      )}
    </View>
  );
}

function ReviewVerificationSettings({
  client,
  session,
  onChanged,
}: {
  client: DaisyClient;
  session: Session;
  onChanged?: (session: Session) => void;
}) {
  const { C, s } = useDaisyTheme();
  const t = useT();
  const current = session.settings?.reviewVerification || "auto";
  const [selected, setSelected] = useState<"auto" | "strict">(current);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => setSelected(current), [current]);
  const save = async () => {
    setBusy(true);
    setError("");
    try {
      const next = await client.request<Session>(
        `/sessions/${session.id}`,
        "PATCH",
        { settings: { reviewVerification: selected } },
      );
      onChanged?.(next);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <View style={{ gap: 8 }} testID="review-verification-settings">
      <Text style={s.label}>
        {t("ui-settings.session.reviewVerification.title")}
      </Text>
      <View style={[s.row, { flexWrap: "wrap" }]}>
        {(["auto", "strict"] as const).map((mode) => (
          <Button
            key={mode}
            testID={`review-verification-${mode}`}
            variant={selected === mode ? "primary" : "soft"}
            disabled={busy}
            onPress={() => setSelected(mode)}
          >
            {t(`ui-settings.session.reviewVerification.${mode}`)}
          </Button>
        ))}
      </View>
      <Explain
        text={t(`ui-settings.session.reviewVerification.${selected}Hint`)}
      />
      {error ? (
        <Text style={{ color: C.red, fontSize: 12 }}>{error}</Text>
      ) : null}
      <View style={[s.row, { justifyContent: "flex-end" }]}>
        <Button
          testID="review-verification-save"
          variant="soft"
          busy={busy}
          disabled={selected === current}
          onPress={() => void save()}
        >
          {t("ui-settings.session.permission.save")}
        </Button>
      </View>
    </View>
  );
}

function SessionPermissionSettings({
  client,
  session,
  onChanged,
}: {
  client: DaisyClient;
  session: Session;
  onChanged?: (session: Session) => void;
}) {
  const { C, s } = useDaisyTheme();
  const t = useT();
  const [profile, setProfile] = useState<any>(null);
  const [selected, setSelected] = useState<
    (typeof PERMISSION_POLICIES)[number] | null
  >(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  useEffect(() => {
    void client.catalog().then(
      (catalog) => {
        setProfile(
          catalog.profiles.find((item) => item.id === session.profileId) ||
            null,
        );
      },
      () => {},
    );
  }, [client, session.profileId]);
  const override = session.settings?.permissionPolicy
    ? permissionPolicyTarget(session.agent, session.settings.permissionPolicy)
    : null;
  const mode =
    override?.permissionMode ||
    session.runtime?.permissionMode ||
    profile?.permissionMode ||
    permissionModes(session.agent).default;
  const sandbox = override?.sandboxMode || profile?.sandboxMode;
  const current = permissionPolicyOf(session.agent, mode, sandbox);
  useEffect(() => setSelected(current), [current]);
  const choices = PERMISSION_POLICIES.filter((policy) => {
    const target = permissionPolicyTarget(session.agent, policy);
    return (
      !!target &&
      permissionModes(session.agent).values.includes(target.permissionMode)
    );
  });
  if (session.orchestration?.role === "reviewer") {
    return (
      <View style={{ gap: 12 }} testID="session-permission-policy">
        <View style={{ gap: 6 }}>
          <Text style={s.label}>
            {t("ui-settings.session.permission.title")}
          </Text>
          <Text style={{ color: C.ink, fontSize: 13 }}>
            {t("ui-settings.session.permission.current", { mode })}
          </Text>
          <Explain text={t("ui-settings.session.permission.reviewer")} />
        </View>
        <ReviewVerificationSettings
          client={client}
          session={session}
          onChanged={onChanged}
        />
      </View>
    );
  }
  if (!choices.length) return null;
  const save = async () => {
    if (!selected) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const next = await client.request<Session>(
        `/sessions/${session.id}`,
        "PATCH",
        {
          settings: { permissionPolicy: selected },
        },
      );
      onChanged?.(next);
      setNotice(t("ui-settings.session.permission.saved"));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <View style={{ gap: 9 }} testID="session-permission-policy">
      <Text style={s.label}>{t("ui-settings.session.permission.title")}</Text>
      <Explain text={t("ui-commands.permissions.scope", { current: "" })} />
      <View style={[s.row, { flexWrap: "wrap" }]}>
        {choices.map((policy) => (
          <Button
            key={policy}
            testID={`session-permission-${policy}`}
            variant={selected === policy ? "primary" : "soft"}
            disabled={busy}
            onPress={() => {
              setSelected(policy);
              setNotice("");
            }}
          >
            {t(`ui-commands.permissions.policy.${policy}`)}
          </Button>
        ))}
      </View>
      {selected ? (
        <Explain text={t(`ui-commands.permissions.policy.${selected}Hint`)} />
      ) : null}
      {current ? null : (
        <Text style={{ color: C.muted, fontSize: 11 }}>
          {t("ui-settings.session.permission.current", { mode })}
        </Text>
      )}
      {error ? (
        <Text style={{ color: C.red, fontSize: 12 }}>{error}</Text>
      ) : null}
      {notice ? (
        <Text style={{ color: C.green, fontSize: 12 }}>{notice}</Text>
      ) : null}
      <View style={[s.row, { justifyContent: "flex-end" }]}>
        <Button
          variant="soft"
          testID="session-permission-save"
          busy={busy}
          disabled={!selected || selected === current}
          onPress={() => void save()}
        >
          {t("ui-settings.session.permission.save")}
        </Button>
      </View>
    </View>
  );
}

/** The body of 会话设置: its name and how Daisy wakes join a running turn. */
export function SessionBasicsPanel({
  client,
  sessionId,
  session,
  onRenamed,
  showName = true,
  showWake = true,
}: {
  client: DaisyClient;
  sessionId: string;
  session?: Session;
  onRenamed?: (title: string) => void;
  showName?: boolean;
  /** R2: the dialog shows the reminder switch under 「高级设置」. */
  showWake?: boolean;
}) {
  const { C, s } = useDaisyTheme();
  const t = useT();
  const [title, setTitle] = useState(session?.title || ""),
    [busy, setBusy] = useState(""),
    [notice, setNotice] = useState(""),
    [error, setError] = useState(""),
    // Daisy wakes go into a running turn by themselves (on
    // unless turned off).
    [wakeOff, setWakeOff] = useState(
      session?.settings?.autoAppendWakes === false,
    );
  const run = (key: string, f: () => Promise<void>, done: string) => {
    setBusy(key);
    setError("");
    setNotice("");
    f()
      .then(() => setNotice(done))
      .catch((e) => setError((e as Error).message))
      .finally(() => setBusy(""));
  };
  return (
    <View style={{ gap: 12 }} testID="session-settings">
      {showName ? (
        <View style={{ gap: 8 }}>
          <Field
            label={t("ui-settings.session.name")}
            value={title}
            onChange={setTitle}
            testID="session-settings-title"
          />
          <Explain text={t("ui-settings.session.nameExplain")} />
          <View style={[s.row, { justifyContent: "flex-end" }]}>
            <Button
              variant="soft"
              testID="session-settings-rename"
              busy={busy === "title"}
              disabled={!title.trim() || title.trim() === session?.title}
              onPress={() =>
                run(
                  "title",
                  async () => {
                    await client.request(`/sessions/${sessionId}`, "PATCH", {
                      title: title.trim(),
                    });
                    onRenamed?.(title.trim());
                  },
                  t("ui-settings.session.renamed"),
                )
              }
            >
              {t("ui-settings.session.saveName")}
            </Button>
          </View>
        </View>
      ) : null}
      {showWake && session && ["claude", "codex"].includes(session.agent) ? (
        <View style={{ gap: 6 }} testID="session-settings-auto-append">
          <Text style={s.label}>{t("ui-settings.session.wake.title")}</Text>
          <Explain text={t("ui-settings.session.wake.explain")} />
          <Text style={[s.muted, { fontSize: 12 }]}>
            {wakeOff
              ? t("ui-settings.session.wake.off")
              : t("ui-settings.session.wake.on")}
          </Text>
          <View style={[s.row, { justifyContent: "flex-end" }]}>
            <Button
              variant="soft"
              testID="session-settings-auto-append-toggle"
              busy={busy === "wake"}
              onPress={() =>
                run(
                  "wake",
                  async () => {
                    await client.request(`/sessions/${sessionId}`, "PATCH", {
                      settings: { autoAppendWakes: wakeOff },
                    });
                    setWakeOff(!wakeOff);
                  },
                  wakeOff
                    ? t("ui-settings.session.wake.turnedOn")
                    : t("ui-settings.session.wake.turnedOff"),
                )
              }
            >
              {wakeOff
                ? t("ui-settings.session.wake.turnOn")
                : t("ui-settings.session.wake.turnOff")}
            </Button>
          </View>
        </View>
      ) : null}
      {notice ? (
        <Text style={{ fontSize: 12, color: C.accent }}>{notice}</Text>
      ) : null}
      {error ? (
        <Text style={{ fontSize: 12, color: C.red }}>{error}</Text>
      ) : null}
    </View>
  );
}
