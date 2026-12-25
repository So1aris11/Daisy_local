import React, { useState } from "react";
import { Pressable, View } from "react-native";
import { agentName, type Item } from "@daisy-ai/contracts";
import { Text } from "./primitives";
import Markdown from "./markdown";
import { reportBadge } from "./orchestration-view";
import { useT } from "./i18n";
import { useDaisyTheme } from "./theme";

export type ReportLevel = 0 | 1 | 2;

/** Display-only disclosure; the model always receives the complete input. */
export function AgentReportCard({ item }: { item: Item }) {
  const [level, setLevel] = useState<ReportLevel>(0);
  return <AgentReportView item={item} level={level} onLevelChange={setLevel} />;
}

export function AgentReportView({
  item,
  level,
  onLevelChange,
}: {
  item: Item;
  level: ReportLevel;
  onLevelChange: (level: ReportLevel) => void;
}) {
  const source = item.origin?.orchestration;
  const { C, rad, sp } = useDaisyTheme();
  const t = useT();
  if (!source) return null;
  const badge = reportBadge(source);
  const failed = ["failed", "blocked", "rejected"].includes(source.status);
  const toggle = (
    key:
      "expandSummary" | "collapseSummary" | "expandReport" | "collapseReport",
    target: ReportLevel,
  ) => (
    <Pressable
      testID={`agent-report-${key}-${item.id}`}
      accessibilityRole="button"
      accessibilityLabel={t(`ui-orchestration.card.${key}`)}
      accessibilityState={{
        expanded: key.includes("Summary") ? level > 0 : level === 2,
      }}
      aria-expanded={key.includes("Summary") ? level > 0 : level === 2}
      onPress={() => onLevelChange(target)}
      hitSlop={8}
    >
      <Text style={{ color: C.accent, fontSize: 11 }}>
        {t(`ui-orchestration.card.${key}`)}
      </Text>
    </Pressable>
  );
  return (
    <View
      testID={`agent-report-${item.id}`}
      style={{
        marginVertical: sp(8),
        padding: sp(12),
        borderWidth: 1,
        borderColor: C.line,
        borderRadius: rad(10),
        backgroundColor: C.surfaceAlt,
        gap: sp(10),
        minWidth: 0,
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          flexWrap: "wrap",
          gap: sp(8),
        }}
      >
        <Text
          numberOfLines={1}
          style={{
            flex: 1,
            minWidth: 160,
            fontSize: 12,
            fontWeight: "600",
            color: C.ink,
          }}
        >
          {t(`ui-orchestration.role.${source.role}`)} ·{" "}
          {item.origin!.senderName} · {source.model || agentName(source.agent)}
        </Text>
        <Text
          style={{
            color:
              badge === "delivered" ? C.blue :
              badge === "reviewHelp" || badge === "reviewPending" || badge === "review_wait" ? C.orange :
              failed ? C.red : C.accent,
            fontSize: 11,
            fontWeight: "600",
          }}
        >
          {t.dynamic(`ui-orchestration.state.${badge}`)}
        </Text>
        {level === 0
          ? toggle("expandSummary", 1)
          : toggle("collapseSummary", 0)}
      </View>
      {level > 0 ? (
        <>
          {source.title ? (
            <Text style={{ color: C.ink, fontSize: 13, fontWeight: "600" }}>
              {source.title}
            </Text>
          ) : null}
          {level === 1 ? (
            <Text
              selectable
              numberOfLines={3}
              style={{ color: C.muted, fontSize: 12, lineHeight: 19 }}
            >
              {source.summary}
            </Text>
          ) : (
            <Markdown>{source.summary}</Markdown>
          )}
          {level === 2 ? (
            <View
              testID={`agent-report-details-${item.id}`}
              style={{
                gap: sp(9),
                borderTopWidth: 1,
                borderTopColor: C.line,
                paddingTop: sp(10),
              }}
            >
              {source.evidence ? (
                <>
                  <Text
                    style={{ color: C.ink, fontSize: 12, fontWeight: "600" }}
                  >
                    {t("ui-orchestration.evidence")}
                  </Text>
                  <Markdown>{source.evidence}</Markdown>
                </>
              ) : null}
              {source.files?.length ? (
                <>
                  <Text
                    style={{ color: C.ink, fontSize: 12, fontWeight: "600" }}
                  >
                    {t("ui-orchestration.card.files")}
                  </Text>
                  {source.files.map((file, i) => (
                    <Text
                      key={`${i}:${file}`}
                      selectable
                      style={{ color: C.muted, fontSize: 12 }}
                    >
                      {file}
                    </Text>
                  ))}
                </>
              ) : null}
              {source.attempt ? (
                <Text style={{ color: C.muted, fontSize: 11 }}>
                  {t("ui-orchestration.attempt", { count: source.attempt })}
                </Text>
              ) : null}
            </View>
          ) : null}
          <View style={{ flexDirection: "row", gap: sp(12) }}>
            {level === 1
              ? toggle("expandReport", 2)
              : toggle("collapseReport", 1)}
          </View>
        </>
      ) : null}
    </View>
  );
}
