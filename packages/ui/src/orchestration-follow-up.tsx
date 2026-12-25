import React, { useEffect, useState } from "react";
import { View } from "react-native";
import type { OrchestrationTask } from "@daisy-ai/contracts";
import { useT } from "./i18n";
import { Text } from "./primitives";
import { useDaisyTheme } from "./theme";
import { reviewCountdown, reviewRetryAction } from "./orchestration-view";
import { releasedOutputs } from "./orchestration-board";

type Props = { task: OrchestrationTask };

// Keep the timer local. Reaching zero means the review is due, not that it
// started. The scheduler might still be waiting for a free reviewer.
function ReviewTimer({ task }: Props) {
  const t = useT();
  const { C } = useDaisyTheme();
  const [, tick] = useState(0);
  const countdown = reviewCountdown(task);
  const running = !!countdown?.seconds;
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, [running]);
  if (!countdown) return null;
  const { seconds, count } = countdown;
  return (
    <Text style={{ color: C.muted, fontSize: 11, lineHeight: 16 }}>
      {!seconds && t.has("ui-orchestration.review.retryDue")
        ? t("ui-orchestration.review.retryDue")
        : count && t.has("ui-orchestration.review.retryNumber")
          ? t("ui-orchestration.review.retryNumber", { seconds, count })
          : t("ui-orchestration.review.retryAfter", { seconds })}
    </Text>
  );
}

export function ReviewFollowUp({
  task,
  compact,
}: Props & { compact?: boolean }) {
  const t = useT();
  const { C } = useDaisyTheme();
  const paused = task.status === "review_wait";
  const scheduled = paused && !!task.review_retry_at;
  const outputs = releasedOutputs(task);
  const gaps = task.review_gaps;
  const open = gaps?.find((gap) => !gap.resolvedPath);
  const clarifications = task.review_clarifications;
  const recent = t.has("ui-orchestration.review.partial");
  const summary = { color: C.muted, fontSize: 11, lineHeight: 16 };
  const line = { ...summary, color: C.ink };
  const showPartial = recent && !!outputs.length && task.status !== "approved";
  const retry =
    !scheduled &&
    task.wait_reason !== "clarification" &&
    reviewRetryAction(task) === "retryReview";
  const replan = task.wait_reason === "replan";
  if (compact) {
    if (!scheduled && !showPartial && !(recent && paused && open)) return null;
    return (
      <View style={{ paddingLeft: 15, gap: 2 }}>
        {scheduled ? <ReviewTimer task={task} /> : null}
        {showPartial ? (
          <Text style={summary}>
            {t("ui-orchestration.review.partial", { count: outputs.length })}
          </Text>
        ) : null}
        {recent && paused && open ? (
          <Text numberOfLines={1} style={summary}>
            {t("ui-orchestration.review.missing", { path: open.path })}
          </Text>
        ) : null}
      </View>
    );
  }
  if (!recent) return scheduled ? <ReviewTimer task={task} /> : null;
  if (
    !scheduled &&
    !outputs?.length &&
    !gaps?.length &&
    !clarifications?.length &&
    !retry &&
    !replan &&
    !task.repair_streak
  )
    return null;
  return (
    <View style={{ gap: 5 }}>
      {scheduled ? <ReviewTimer task={task} /> : null}
      {!scheduled && paused && task.review_retry_count ? (
        <Text style={summary}>
          {t("ui-orchestration.review.retryCount", {
            count: task.review_retry_count,
          })}
        </Text>
      ) : null}
      {task.repair_streak ? (
        <Text style={summary}>
          {t("ui-orchestration.review.streak", { count: task.repair_streak })}
        </Text>
      ) : null}
      {outputs?.length ? (
        <>
          <Text style={{ ...summary, fontWeight: "600" }}>
            {showPartial
              ? t("ui-orchestration.review.partial", { count: outputs.length })
              : t("ui-orchestration.review.outputs")}
          </Text>
          <Text selectable style={line}>
            {outputs.join("\n")}
          </Text>
        </>
      ) : null}
      {gaps?.map(({ path, reason, resolvedPath }, i) => {
        const key = `ui-orchestration.wait.${reason}`;
        return (
          <Text key={i} selectable style={line}>
            {resolvedPath
              ? t("ui-orchestration.review.resolved", { path, resolvedPath })
              : t("ui-orchestration.review.missing", { path })}
            {reason && !resolvedPath
              ? ` · ${t.has(key) ? t.dynamic(key) : reason}`
              : null}
          </Text>
        );
      })}
      {clarifications?.length ? (
        <>
          <Text style={{ ...summary, fontWeight: "600" }}>
            {t("ui-orchestration.review.clarifications")}
          </Text>
          {clarifications.map(({ question, answer }, i) => (
            <View key={i} style={{ gap: 2 }}>
              <Text selectable style={line}>
                {t("ui-orchestration.review.question", { question })}
              </Text>
              <Text selectable style={summary}>
                {answer
                  ? t("ui-orchestration.review.answer", { answer })
                  : t("ui-orchestration.review.unanswered")}
              </Text>
            </View>
          ))}
        </>
      ) : null}
      {replan || retry ? (
        <Text style={summary}>
          {replan
            ? t("ui-orchestration.review.replanHint")
            : t("ui-orchestration.review.retryHint")}
        </Text>
      ) : null}
    </View>
  );
}
