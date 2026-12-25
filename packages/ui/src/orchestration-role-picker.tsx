import React from "react";
import { Switch, View } from "react-native";
import type { Catalog, Profile } from "@daisy-ai/contracts";
import { agentLetter, shownName } from "@daisy-ai/contracts";
import { useDaisyCopy } from "./host";
import { useT } from "./i18n";
import { Button, Text } from "./primitives";
import { useDaisyTheme, withAlpha } from "./theme";
import type { ReviewMode } from "./orchestration-view";
import {
  roleProfileChoices,
  type OrchestrationRole,
} from "./orchestration-role-options";

export function ReviewPolicyPicker({
  value,
  newProject = false,
  onChange,
  disabled,
}: {
  value: ReviewMode;
  newProject?: boolean;
  onChange: (value: ReviewMode) => void;
  disabled?: boolean;
}) {
  const { s, sp } = useDaisyTheme();
  const t = useT();
  if (!t.has("ui-orchestration.review.policy")) return null;
  const modes: ReviewMode[] =
    (newProject || value === "standard" || value === "strict") &&
    t.has("ui-orchestration.review.policy.standard")
      ? ["standard", "strict"]
      : ["standard", "strict", "adaptive", "classic"];
  return (
    <View style={{ gap: sp(6) }}>
      <Text style={s.label}>{t("ui-orchestration.review.policy")}</Text>
      <View style={[s.row, { flexWrap: "wrap", gap: sp(6) }]}>
        {modes.map(
          (mode) =>
            t.has(`ui-orchestration.review.policy.${mode}`) && (
              <Button
                key={mode}
                testID={`review-policy-${mode}`}
                variant={mode === value ? "primary" : "soft"}
                disabled={disabled}
                onPress={() => onChange(mode)}
              >
                {t(`ui-orchestration.review.policy.${mode}`)}
              </Button>
            ),
        )}
      </View>
      <Text style={s.muted}>
        {t(`ui-orchestration.review.policyHint.${value}`)}
      </Text>
    </View>
  );
}

export function OrchestrationRolePicker({
  catalog,
  nodeId,
  mainProfileId,
  workerProfileId,
  reviewerProfileId,
  reviewEnabled = true,
  reviewPolicy = "standard",
  onReviewChange,
  onPolicyChange,
  onChange,
}: {
  catalog: Catalog;
  nodeId: string;
  mainProfileId: string;
  workerProfileId: string;
  reviewerProfileId: string;
  reviewEnabled?: boolean;
  reviewPolicy?: ReviewMode;
  onReviewChange?: (value: boolean) => void;
  onPolicyChange?: (value: ReviewMode) => void;
  onChange: (role: OrchestrationRole, profileId: string) => void;
}) {
  const { C, s, rad, sp, agents } = useDaisyTheme();
  const { labels } = useDaisyCopy();
  const t = useT();
  const row = (role: OrchestrationRole, selected: string) => {
    const choices = roleProfileChoices(catalog.profiles, nodeId, role);
    const current = choices.find((profile) => profile.id === selected);
    const color = current?.agent ? agents[current.agent] || C.accent : C.accent;
    return (
      <View
        key={role}
        style={{ gap: sp(8) }}
        testID={`orchestration-role-${role}`}
      >
        <View
          style={{ flexDirection: "row", alignItems: "center", gap: sp(9) }}
        >
          <View
            style={{
              width: 30,
              height: 30,
              borderRadius: rad(8),
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: withAlpha(color, "18"),
            }}
          >
            <Text style={{ color, fontWeight: "700" }}>
              {current ? agentLetter(current.agent) : "?"}
            </Text>
          </View>
          <View style={{ flex: 1 }}>
            <Text style={{ color: C.ink, fontSize: 13, fontWeight: "600" }}>
              {t(`ui-app.new.orchestration.${role}`)}
            </Text>
            <Text style={{ color: C.muted, fontSize: 11 }}>
              {current
                ? `${labels[current.agent]} · ${shownName("profile", current, t)}`
                : t("ui-app.new.orchestration.none")}
            </Text>
          </View>
        </View>
        <View style={[s.row, { flexWrap: "wrap" }]}>
          {choices.map((profile: Profile) => (
            <Button
              key={profile.id}
              testID={`orchestration-${role}-${profile.id}`}
              variant={selected === profile.id ? "primary" : "soft"}
              onPress={() => onChange(role, profile.id)}
            >
              {shownName("profile", profile, t)}
            </Button>
          ))}
        </View>
      </View>
    );
  };
  return (
    <View style={{ gap: sp(14) }} testID="orchestration-role-picker">
      <Text style={s.label}>{t("ui-app.new.orchestration.title")}</Text>
      {row("main", mainProfileId)}
      {row("worker", workerProfileId)}
      {onReviewChange ? (
        <View style={[s.row, { gap: sp(8) }]}>
          <Text style={[s.label, { flex: 1 }]}>
            {t("ui-orchestration.review.switch")}
          </Text>
          {!reviewEnabled ? (
            <Text style={s.muted}>{t("ui-orchestration.review.off")}</Text>
          ) : null}
          <Switch
            testID="new-project-review-toggle"
            accessibilityLabel={t("ui-orchestration.review.switch")}
            trackColor={{ true: C.accent, false: C.line }}
            value={reviewEnabled}
            onValueChange={onReviewChange}
          />
        </View>
      ) : null}
      {reviewEnabled ? row("reviewer", reviewerProfileId) : null}
      {reviewEnabled && onPolicyChange ? (
        <ReviewPolicyPicker
          newProject
          value={reviewPolicy}
          onChange={onPolicyChange}
        />
      ) : null}
      <Text style={s.muted}>
        {t(
          reviewEnabled
            ? "ui-app.new.orchestration.independent"
            : "ui-orchestration.review.offNew",
        )}
      </Text>
    </View>
  );
}
