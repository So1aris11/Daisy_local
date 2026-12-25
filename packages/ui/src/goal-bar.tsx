import React, { useState } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import type { GoalState } from "@daisy-ai/contracts";
import { useT } from "./i18n";
import { Button } from "./primitives";
import { useDaisyTheme, withAlpha } from "./theme";

export function GoalBar({
  draft,
  budget,
  changeBudget,
  close,
  current,
  busy,
  disabled,
  control,
}: {
  draft: boolean;
  budget: string;
  changeBudget: (v: string) => void;
  close: () => void;
  current?: GoalState | null;
  busy: boolean;
  disabled: boolean;
  control: (action: "resume" | "clear") => void;
}) {
  const { C, s } = useDaisyTheme();
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  if (!draft && !current) return null;
  const state =
    current?.status === "active" && !busy ? "interrupted" : current?.status;
  const color =
    state === "blocked" || state === "usageLimited" || state === "budgetLimited"
      ? C.orange
      : C.accent;
  return (
    <View
      testID="codex-goal-bar"
      style={{
        borderLeftWidth: 3,
        borderLeftColor: color,
        paddingHorizontal: 12,
        paddingVertical: 8,
        gap: 6,
        borderRadius: 8,
        backgroundColor: withAlpha(color, "0D"),
      }}
    >
      <View style={[s.row, { gap: 8, flexWrap: "wrap" }]}>
        <Text style={{ fontWeight: "600", color, fontSize: 13 }}>
          {t("ui-chat.goal.title")}
          {!draft && state ? " · " + t(`ui-chat.goal.${state}`) : ""}
        </Text>
        {draft ? (
          <>
            <TextInput
              testID="goal-budget"
              accessibilityLabel={t("ui-chat.goal.budget")}
              style={[
                s.input,
                {
                  fontSize: 12,
                  flexGrow: 1,
                  minWidth: 138,
                  maxWidth: 228,
                  paddingVertical: 5,
                },
              ]}
              keyboardType="numeric"
              placeholderTextColor={C.faint}
              placeholder={t("ui-chat.goal.budget")}
              value={budget}
              onChangeText={changeBudget}
            />
            <Button variant="ghost" onPress={close}>
              {t("ui-chat.goal.dismiss")}
            </Button>
          </>
        ) : current ? (
          <>
            <Text style={[s.muted, { fontSize: 11, flexGrow: 1 }]}>
              {t("ui-chat.goal.tokens", {
                used:
                  current.tokensUsed.toLocaleString() +
                  (current.tokenBudget
                    ? " / " + current.tokenBudget.toLocaleString()
                    : ""),
              })}
              {" · "}
              {t("ui-chat.goal.elapsed", { n: current.timeUsedSeconds })}
            </Text>
            {!busy && state !== "complete" && state !== "budgetLimited" ? (
              <Button
                testID="goal-resume"
                variant="soft"
                disabled={disabled}
                onPress={() => control("resume")}
              >
                {t("ui-chat.goal.resume")}
              </Button>
            ) : null}
            {!busy ? (
              <Button
                testID="goal-clear"
                variant="ghost"
                disabled={disabled}
                onPress={() => control("clear")}
              >
                {t("ui-chat.goal.clear")}
              </Button>
            ) : null}
          </>
        ) : null}
      </View>
      {draft ? (
        <Text style={[s.muted, { fontSize: 12 }]}>
          {t("ui-chat.goal.hint")}
        </Text>
      ) : (
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded }}
          onPress={() => setExpanded(!expanded)}
        >
          <Text
            style={{ color: C.ink, fontSize: 13, lineHeight: 19 }}
            numberOfLines={expanded ? 6 : 1}
          >
            {current?.objective}
          </Text>
        </Pressable>
      )}
      {!draft && state === "budgetLimited" ? (
        <Text style={s.muted}>{t("ui-chat.goal.limitHint")}</Text>
      ) : null}
    </View>
  );
}
