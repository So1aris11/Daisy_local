import React, { useEffect, useState } from "react";
import { Pressable, ScrollView, Switch, View } from "react-native";
import type { DaisyClient } from "@daisy-ai/client";
import type {
  OrchestrationReport,
  OrchestrationRun,
  OrchestrationStatus,
  OrchestrationTask,
  Session,
} from "@daisy-ai/contracts";
import { agentLetter } from "@daisy-ai/contracts";
import { Explain, Fold } from "./fold";
import type { BoardItem } from "./orchestration-board";
import { TaskBoard } from "./orchestration-panel";
import { ReviewFollowUp } from "./orchestration-follow-up";
import { ReviewPolicyPicker } from "./orchestration-role-picker";
import { useDaisyCopy } from "./host";
import { useT } from "./i18n";
import { Badge, Button, Text } from "./primitives";
import { useDaisyTheme, withAlpha } from "./theme";
import {
  orchestrationFiles,
  orchestrationRole,
  REVIEW_LEVELS,
  REVIEW_MINIMUMS,
  reviewCheckDetails,
  reviewCriteria,
  reviewPolicy,
  changeReviewMode,
  reviewMode,
  reviewPolicyOwner,
  reviewLoad,
  reviewReportState,
  reviewRetryAction,
  reviewWaitReason,
  reviewToggleCounts,
  type Review,
  type ReviewCheck,
} from "./orchestration-view";

export { orchestrationRunForSession } from "./orchestration-view";

export function useOrchestrationRuns(client: DaisyClient) {
  const [runs, setRuns] = useState<OrchestrationRun[]>([]);
  useEffect(() => {
    let live = true;
    setRuns([]);
    const load = async () => {
      try {
        const next = await client.request<OrchestrationRun[]>(
          "/orchestration/runs",
        );
        if (live) setRuns(next);
      } catch {}
    };
    void load();
    const timer = setInterval(() => void load(), 2000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [client]);
  return runs;
}

function statusColor(
  status: string,
  colors: ReturnType<typeof useDaisyTheme>["C"],
) {
  if (["approved", "completed", "idle", "pass", "passed"].includes(status))
    return colors.green;
  if (["rejected", "blocked", "failed", "fail", "stale"].includes(status))
    return colors.red;
  if (
    [
      "ready",
      "reviewing",
      "review_wait",
      "unverified",
      "confirmed",
      "reviewPending",
      "reviewHelp",
      "needsVerification",
    ].includes(status)
  )
    return colors.orange;
  if (["accepted", "decision", "delivered", "settling", "running"].includes(status)) return colors.blue;
  return colors.muted;
}

/** The owner can manage the same project from its sidebar or session settings. */
export function ReviewPolicySettings({
  client,
  ownerId,
  runId,
  run,
  sessionId,
}: {
  client: DaisyClient;
  ownerId: string;
  runId: string;
  run?: OrchestrationRun;
  sessionId?: string;
}) {
  const { C, s } = useDaisyTheme();
  const t = useT();
  const [owner, setOwner] = useState(false);
  const [projectInfo, setProjectInfo] = useState(run);
  const [limit, setLimit] = useState<number>();
  const [switchTo, setSwitchTo] = useState<boolean>();
  const [includeWaiting, setIncludeWaiting] = useState(false);
  const [policy, setPolicy] = useState<ReturnType<typeof reviewPolicy>>();
  const [draft, setDraft] = useState<ReturnType<typeof reviewPolicy>>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const level = run?.review_level;
  const mode = run?.review_policy;
  const minimum = run?.review_minimum;
  const cross = run?.cross_review;
  const sidebar = !!run;
  useEffect(() => {
    let active = true;
    setOwner(false);
    setError("");
    void (async () => {
      try {
        const me = await client.me();
        if (!active || !reviewPolicyOwner(ownerId, me)) return;
        if (!sidebar) {
          const project = await client.request<OrchestrationRun>(
            `/orchestration/runs/${runId}`,
          );
          if (
            !active ||
            project.review_level === undefined ||
            project.scheduling !== "automatic" ||
            !sessionId ||
            (sessionId !== project.main_session &&
              sessionId !== project.reviewer_session &&
              sessionId !== project.second_reviewer &&
              !project.review_pool?.includes(sessionId))
          )
            return;
          setProjectInfo(project);
          setPolicy(
            reviewPolicy(
              project.review_level,
              project.review_minimum,
              project.cross_review,
              project.review_policy,
            ),
          );
        }
        setOwner(true);
      } catch (e) {
        if (active) setError((e as Error).message);
      }
    })();
    return () => {
      active = false;
    };
  }, [client, ownerId, runId, sessionId, sidebar]);
  useEffect(() => {
    if (sidebar) setPolicy(reviewPolicy(level, minimum, cross, mode));
  }, [sidebar, level, minimum, cross, mode]);
  useEffect(() => {
    if (run) setProjectInfo(run);
  }, [run]);
  if (sidebar && level === undefined) return null;
  if (!owner || !policy)
    return error ? <Text style={{ color: C.red }}>{error}</Text> : null;
  const enabled = projectInfo?.review_enabled !== false;
  const canToggle =
    projectInfo?.review_enabled !== undefined &&
    (sidebar || sessionId === projectInfo.main_session);
  const target = switchTo ?? enabled;
  const counts = projectInfo && reviewToggleCounts(projectInfo, target);
  const pending = switchTo !== undefined;
  const resetToggle = () => {
    setSwitchTo(undefined);
    setIncludeWaiting(false);
  };
  const applyToggle = async (value: boolean, bulk = false) => {
    setBusy(true);
    setError("");
    setSaved(false);
    try {
      const next = await client.request<OrchestrationRun>(
        `/orchestration/runs/${runId}/actions`,
        "POST",
        {
          action: "review_toggle",
          reviewEnabled: value,
          applyToUnstarted: bulk,
        },
      );
      setProjectInfo(next);
      setPolicy(
        reviewPolicy(
          next.review_level,
          next.review_minimum,
          next.cross_review,
          next.review_policy,
        ),
      );
      setDraft(undefined);
      setLimit(undefined);
      resetToggle();
    } catch (e) {
      setError((e as Error).message);
      resetToggle();
    } finally {
      setBusy(false);
    }
  };
  const changeMode = (value: boolean) => {
    setError("");
    if (value === enabled) return resetToggle();
    if (projectInfo && reviewToggleCounts(projectInfo, value).eligible > 0) {
      setSwitchTo(value);
      setIncludeWaiting(false);
    } else void applyToggle(value);
  };
  const selected = draft || policy;
  const canUseStrict = t.has("ui-orchestration.review.policy.strict");
  const preset = canUseStrict ? reviewMode(selected) : selected.reviewPolicy;
  const savedPreset = canUseStrict ? reviewMode(policy) : policy.reviewPolicy;
  const locked = preset === "strict";
  const {
    reviewLevel,
    reviewMinimum,
    crossReview,
    reviewPolicy: method,
  } = selected;
  const select = (next: typeof selected) => {
    setDraft(next);
    setSaved(false);
    setError("");
  };
  const save = async () => {
    setBusy(true);
    setError("");
    try {
      const next = await client.request<OrchestrationRun>(
        `/orchestration/runs/${runId}/actions`,
        "POST",
        {
          action: "review_policy",
          ...selected,
          ...(limit ? { reviewParallelism: limit } : {}),
        },
      );
      setPolicy(
        reviewPolicy(
          next.review_level,
          next.review_minimum,
          next.cross_review,
          next.review_policy,
        ),
      );
      setDraft(undefined);
      setProjectInfo(next);
      setLimit(undefined);
      setSaved(true);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <View style={{ gap: 8 }}>
      {canToggle && counts ? (
        <View style={{ gap: 6, paddingTop: 6 }}>
          <View style={[s.row, { gap: 8 }]}>
            <Text style={[s.label, { flex: 1 }]}>
              {t("ui-orchestration.review.switch")}
            </Text>
            <Text style={{ fontSize: 11, color: target ? C.accent : C.muted }}>
              {pending
                ? t(
                    target
                      ? "ui-orchestration.review.turnOn"
                      : "ui-orchestration.review.turnOff",
                  )
                : t(
                    target
                      ? "ui-orchestration.review.on"
                      : "ui-orchestration.review.off",
                  )}
            </Text>
            <Switch
              testID="project-review-toggle"
              accessibilityLabel={t("ui-orchestration.review.switch")}
              disabled={busy}
              trackColor={{ true: C.accent, false: C.line }}
              value={target}
              onValueChange={changeMode}
            />
          </View>
          {!sidebar || pending ? (
            <Explain
              text={t(
                target
                  ? "ui-orchestration.review.onHint"
                  : "ui-orchestration.review.directHint",
              )}
            />
          ) : null}
          {pending ? (
            <>
              <Explain text={t("ui-orchestration.review.toggleScope")} />
              {counts.eligible > 0 ? (
                <Pressable
                  testID="review-include-waiting"
                  accessibilityRole="checkbox"
                  accessibilityState={{ checked: includeWaiting }}
                  disabled={busy}
                  onPress={() => setIncludeWaiting(!includeWaiting)}
                  style={[s.row, { gap: 8, paddingVertical: 5 }]}
                >
                  <View
                    style={{
                      width: 17,
                      height: 17,
                      borderRadius: 4,
                      borderWidth: 1,
                      borderColor: includeWaiting ? C.accent : C.muted,
                      backgroundColor: includeWaiting ? C.accent : C.paper,
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    {includeWaiting ? (
                      <Text style={{ fontSize: 12, color: C.paper }}>✓</Text>
                    ) : null}
                  </View>
                  <Text style={{ fontSize: 12, color: C.ink, flex: 1 }}>
                    {t("ui-orchestration.review.bulk", {
                      count: counts.eligible,
                    })}
                  </Text>
                </Pressable>
              ) : null}
              <View style={[s.row, { gap: 8, flexWrap: "wrap" }]}>
                <Button
                  testID="review-toggle-apply"
                  busy={busy}
                  variant="primary"
                  onPress={() =>
                    void applyToggle(
                      target,
                      includeWaiting && counts.eligible > 0,
                    )
                  }
                >
                  {t("ui-orchestration.review.saveToggle")}
                </Button>
                <Button disabled={busy} variant="soft" onPress={resetToggle}>
                  {t("ui-orchestration.review.keep")}
                </Button>
              </View>
            </>
          ) : counts.remaining > 0 ? (
            <Text style={{ color: C.muted, fontSize: 11 }}>
              {t(
                enabled
                  ? "ui-orchestration.review.unreviewed"
                  : "ui-orchestration.review.kept",
                { count: counts.remaining },
              )}
            </Text>
          ) : null}
          {!pending && !enabled && !counts.remaining ? (
            <Text style={{ color: C.muted, fontSize: 11 }}>
              {t("ui-orchestration.review.standby")}
            </Text>
          ) : null}
        </View>
      ) : !enabled ? (
        <Explain text={t("ui-orchestration.review.directHint")} />
      ) : null}
      {error ? (
        <Text style={{ color: C.red, fontSize: 12 }}>{error}</Text>
      ) : null}
      {enabled && !pending ? (
        <Fold
          testID="orchestration-review-policy"
          card={false}
          title={t("ui-orchestration.review.settings")}
          summary={
            savedPreset === "standard"
              ? t("ui-orchestration.review.policy.standard")
              : policy.reviewLevel === "legacy"
                ? t("ui-orchestration.review.level.legacy")
                : (savedPreset && t.has("ui-orchestration.review.policy")
                    ? `${t(`ui-orchestration.review.policy.${savedPreset}`)} · `
                    : "") +
                  t("ui-orchestration.review.current", {
                    level: t(
                      `ui-orchestration.review.level.${policy.reviewLevel}`,
                    ),
                    minimum: policy.reviewMinimum,
                  }) +
                  (policy.crossReview
                    ? ` · ${t("ui-orchestration.review.crossOn")}`
                    : "")
          }
        >
          <View style={{ gap: 8 }}>
            {preset && reviewLevel !== "legacy" ? (
              <ReviewPolicyPicker
                value={preset}
                disabled={busy}
                onChange={(value) => select(changeReviewMode(selected, value))}
              />
            ) : null}
            {method !== "standard" && !locked ? (
              <>
                <Text style={s.label}>
                  {t("ui-orchestration.review.default")}
                </Text>
                <View style={[s.row, { flexWrap: "wrap", gap: 6 }]}>
                  {REVIEW_LEVELS.map((value) => (
                    <Button
                      key={value}
                      testID={`review-level-${value}`}
                      variant={reviewLevel === value ? "primary" : "soft"}
                      disabled={busy || locked}
                      accessibilityLabel={t(
                        `ui-orchestration.review.level.${value}`,
                      )}
                      onPress={() =>
                        select(
                          reviewPolicy(
                            value,
                            reviewMinimum,
                            crossReview,
                            method,
                          ),
                        )
                      }
                    >
                      {value === "legacy"
                        ? t("ui-orchestration.review.legacy")
                        : value}
                    </Button>
                  ))}
                </View>
                <Explain
                  text={
                    method === "adaptive" &&
                    reviewLevel !== "legacy" &&
                    t.has(`ui-orchestration.review.adaptiveHint.${reviewLevel}`)
                      ? t(`ui-orchestration.review.adaptiveHint.${reviewLevel}`)
                      : t(`ui-orchestration.review.hint.${reviewLevel}`)
                  }
                />
              </>
            ) : null}
            {reviewLevel !== "legacy" ? (
              <>
                {method !== "standard" && !locked ? (
                  <>
                    <Text style={s.label}>
                      {t("ui-orchestration.review.minimum")}
                    </Text>
                    <View style={[s.row, { flexWrap: "wrap", gap: 6 }]}>
                      {REVIEW_MINIMUMS.map((value) => (
                        <Button
                          key={value}
                          testID={`review-minimum-${value}`}
                          variant={reviewMinimum === value ? "primary" : "soft"}
                          disabled={busy || locked || value > reviewLevel}
                          onPress={() =>
                            select(
                              reviewPolicy(
                                reviewLevel,
                                value,
                                crossReview,
                                method,
                              ),
                            )
                          }
                        >
                          {value}
                        </Button>
                      ))}
                    </View>
                  </>
                ) : null}
                {method !== "standard" ? (
                  <>
                    <View style={[s.row, { gap: 8 }]}>
                      <Text style={[s.label, { flex: 1 }]}>
                        {t("ui-orchestration.review.cross")}
                      </Text>
                      <Switch
                        testID="review-cross-toggle"
                        accessibilityLabel={t("ui-orchestration.review.cross")}
                        disabled={busy}
                        value={crossReview}
                        trackColor={{ true: C.accent, false: C.line }}
                        onValueChange={(value) =>
                          select(
                            reviewPolicy(
                              reviewLevel,
                              reviewMinimum,
                              value,
                              method,
                            ),
                          )
                        }
                      />
                    </View>
                    <Explain text={t("ui-orchestration.review.crossHint")} />
                  </>
                ) : null}
                {projectInfo?.review_parallelism &&
                t.has("ui-orchestration.review.pool") ? (
                  <>
                    <Text style={s.label}>
                      {t("ui-orchestration.review.pool")}
                    </Text>
                    <View style={[s.row, { flexWrap: "wrap", gap: 6 }]}>
                      {[1, 2, 3].map((n) => (
                        <Button
                          key={n}
                          testID={"review-pool-" + n}
                          disabled={busy}
                          variant={
                            (limit ?? projectInfo.review_parallelism) === n
                              ? "primary"
                              : "soft"
                          }
                          onPress={() => {
                            setLimit(n);
                            setSaved(false);
                            setError("");
                          }}
                        >
                          {t.dynamic("ui-orchestration.review.pool" + n)}
                        </Button>
                      ))}
                    </View>
                    <Explain text={t("ui-orchestration.review.poolHint")} />
                  </>
                ) : null}
              </>
            ) : null}
            <Explain text={t("ui-orchestration.review.scope")} />
            {saved ? (
              <Text style={{ color: C.green, fontSize: 12 }}>
                {t("ui-orchestration.review.saved")}
              </Text>
            ) : null}
            <Button
              testID="review-policy-save"
              variant="soft"
              busy={busy}
              disabled={
                reviewLevel === policy.reviewLevel &&
                method === policy.reviewPolicy &&
                reviewMinimum === policy.reviewMinimum &&
                crossReview === policy.crossReview &&
                (limit === undefined ||
                  limit === projectInfo?.review_parallelism)
              }
              onPress={() => void save()}
            >
              {t("ui-orchestration.review.save")}
            </Button>
          </View>
        </Fold>
      ) : null}
    </View>
  );
}

// The polling list omits scripts and output. Fetch them only when a check
// opens, using the precise task, review and check even across a retry.
function CheckDetails({
  client,
  task,
  reviewId,
  check,
}: {
  client?: DaisyClient;
  task: OrchestrationTask;
  reviewId: string;
  check: ReviewCheck;
}) {
  const t = useT();
  const { C, s } = useDaisyTheme();
  const [full, setFull] = useState<ReviewCheck>();
  const [error, setError] = useState("");
  const inline = check.script !== undefined && check.output !== undefined;
  useEffect(() => {
    if (!client || inline) return;
    let active = true;
    setFull(undefined);
    setError("");
    void client
      .request<OrchestrationRun>(`/orchestration/runs/${task.run_id}`)
      .then((run) => {
        if (!active) return;
        const detail = reviewCheckDetails(run, task.id, reviewId, check.id);
        if (detail) setFull(detail);
        else setError(t("ui-orchestration.review.unavailable"));
      })
      .catch((e) => {
        if (active) setError((e as Error).message);
      });
    return () => {
      active = false;
    };
  }, [
    client,
    task.run_id,
    task.id,
    reviewId,
    check.id,
    check.status,
    inline,
    t,
  ]);
  if (error) return <Text style={{ color: C.red, fontSize: 11 }}>{error}</Text>;
  const detail = inline || !client ? check : full;
  if (!detail)
    return <Text style={s.muted}>{t("ui-orchestration.review.loading")}</Text>;
  return (
    <View style={{ gap: 6 }}>
      <Text selectable style={[s.mono, { color: C.muted, fontSize: 10 }]}>
        {[
          detail.language,
          detail.exitCode != null
            ? t("ui-orchestration.review.exit", { code: detail.exitCode })
            : "",
          detail.started != null && detail.ended != null
            ? t("ui-orchestration.review.duration", {
                ms: detail.ended - detail.started,
              })
            : "",
        ]
          .filter(Boolean)
          .join(" · ")}
      </Text>
      <Text selectable style={[s.mono, { color: C.muted, fontSize: 10 }]}>
        {t("ui-orchestration.review.id", { id: detail.id })}
      </Text>
      {detail.hash ? (
        <Text selectable style={[s.mono, { color: C.muted, fontSize: 10 }]}>
          {t("ui-orchestration.review.hash", { hash: detail.hash })}
        </Text>
      ) : null}
      {(["script", "output"] as const).map((field) =>
        detail[field] ? (
          <View key={field} style={{ gap: 4 }}>
            <Text style={s.label}>{t(`ui-orchestration.review.${field}`)}</Text>
            <Text
              selectable
              style={[
                s.mono,
                {
                  backgroundColor: C.surfaceAlt,
                  color: C.ink,
                  fontSize: 11,
                  lineHeight: 17,
                  padding: 8,
                },
              ]}
            >
              {detail[field]}
            </Text>
          </View>
        ) : null,
      )}
      {!detail.script && !detail.output ? (
        <Explain text={t("ui-orchestration.review.noOutput")} />
      ) : null}
    </View>
  );
}

function ReviewEvidence({
  client,
  task,
  review,
}: {
  client?: DaisyClient;
  task: OrchestrationTask;
  review: Review;
}) {
  const { C, s } = useDaisyTheme();
  const t = useT();
  const reasonKey = t.has("ui-orchestration.review." + review.reason)
    ? "ui-orchestration.review." + review.reason
    : "ui-orchestration.wait." + review.reason;
  return (
    <View style={{ gap: 10 }}>
      {review.digest ? (
        <Text selectable style={[s.mono, { color: C.muted, fontSize: 10 }]}>
          {t("ui-orchestration.review.snapshot", { digest: review.digest })}
        </Text>
      ) : null}
      {review.reason ? (
        <Text selectable style={{ color: C.orange, fontSize: 11 }}>
          {t.has(reasonKey)
            ? `${t.dynamic(reasonKey)} (${review.reason})`
            : review.reason}
        </Text>
      ) : null}
      {task.review_policy !== "standard" &&
        reviewCriteria(review).map(
          ({ criterion, text, status, note, references, issue }) => (
            <View key={criterion} style={{ gap: 4 }}>
              <Text
                selectable
                style={{ color: C.ink, fontSize: 12, lineHeight: 18 }}
              >
                <Text
                  style={{ color: statusColor(status, C), fontWeight: "600" }}
                >
                  {criterion}. {t(`ui-orchestration.state.${status}`)} ·{" "}
                </Text>
                {text}
                {issue &&
                issue !== "passed" &&
                t.has("ui-orchestration.review." + issue)
                  ? " · " + t.dynamic("ui-orchestration.review." + issue)
                  : ""}
              </Text>
              {note ? (
                <Text
                  selectable
                  style={{ color: C.muted, fontSize: 11, lineHeight: 17 }}
                >
                  {note}
                </Text>
              ) : null}
              {references ? (
                <Text style={{ color: C.muted, fontSize: 11 }}>
                  {t("ui-orchestration.review.references", { references })}
                </Text>
              ) : null}
            </View>
          ),
        )}
      {review.checks.map((check, index) => {
        const kindKey = `ui-orchestration.review.kind.${check.kind}`;
        const prior = review.checks.findIndex(
          (c) => c.id === check.replacesCheckId,
        );
        const replaced = review.checks.some(
          (c) => c.replacesCheckId === check.id,
        );
        return (
          <Fold
            key={check.id}
            testID={`review-check-${check.id}`}
            card={false}
            title={t("ui-orchestration.review.check", {
              number: index + 1,
              criterion: check.criterion,
              kind: t.has(kindKey) ? t.dynamic(kindKey) : check.kind,
              status:
                replaced && t.has("ui-orchestration.review.replaced")
                  ? t("ui-orchestration.review.replaced", {
                      status: t.dynamic(
                        `ui-orchestration.state.${check.status}`,
                      ),
                    })
                  : t.dynamic(`ui-orchestration.state.${check.status}`),
            })}
          >
            {check.source_check ? (
              <Text selectable style={{ color: C.muted, fontSize: 11 }}>
                {t("ui-orchestration.review.sourceCheck", {
                  id: check.source_check,
                })}
              </Text>
            ) : null}
            {prior >= 0 && t.has("ui-orchestration.review.correction") ? (
              <Text selectable style={{ color: C.muted, fontSize: 11 }}>
                {t("ui-orchestration.review.correction", {
                  number: prior + 1,
                  reason: check.repairReason || "",
                })}
              </Text>
            ) : null}
            <CheckDetails
              client={client}
              task={task}
              reviewId={review.id}
              check={check}
            />
          </Fold>
        );
      })}
    </View>
  );
}

function TaskReviews({
  client,
  task,
}: {
  client?: DaisyClient;
  task: OrchestrationTask;
}) {
  const t = useT();
  const reviews = task.reviews;
  const latest = reviews?.at(-1);
  if (!latest || !reviews) return null;
  if (task.review_policy === "standard" && !reviews.some(r => r.checks.length || r.reason)) return null;
  const current = latest.attempt === task.attempt;
  const older = current ? reviews.slice(0, -1) : reviews;
  return (
    <Fold
      key={latest.id}
      card={false}
      testID={`task-reviews-${task.id}`}
      title={
        current
          ? t("ui-orchestration.review.evidence", {
              count: latest.checks.length,
            })
          : t("ui-orchestration.review.history", { count: reviews.length })
      }
    >
      {current ? (
        <ReviewEvidence client={client} task={task} review={latest} />
      ) : null}
      {[...older].reverse().map((review, i) => (
        <Fold
          key={review.id}
          card={false}
          title={t("ui-orchestration.review.round", {
            review: older.length - i,
            attempt: review.attempt,
            level:
              review.round === 2
                ? `${review.level} · ${t("ui-orchestration.review.second")}`
                : review.level,
            status: t.dynamic(
              `ui-orchestration.state.${review.status === "blocked" ? (task.review_policy === "standard" && review.reason === "review_blocked" ? "reviewHelp":"needsVerification") : review.status}`,
            ),
          })}
        >
          <ReviewEvidence client={client} task={task} review={review} />
        </Fold>
      ))}
    </Fold>
  );
}

export function DaisyOrchestrationAside({
  client,
  run,
  sessionId,
  sessions,
  onNavigate,
}: {
  client?: DaisyClient;
  run: OrchestrationRun;
  sessionId: string;
  sessions: Session[];
  onNavigate: (sessionId: string) => void;
}) {
  const { C, s, rad, sp, agents } = useDaisyTheme();
  const { labels } = useDaisyCopy();
  const t = useT();
  const [tab, setTab] = useState<"tasks" | "reports" | "files">("tasks");
  const [confirmCancel, setConfirmCancel] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const manage = async (
    action: "retry" | "cancel" | "enable",
    taskId?: string,
  ) => {
    if (!client) return;
    setBusy(true);
    setError("");
    try {
      await client.request(`/orchestration/runs/${run.id}/actions`, "POST", {
        action,
        taskId,
        ...(action === "cancel"
          ? { reason: t("ui-orchestration.cancelReason") }
          : {}),
      });
      setConfirmCancel(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    setTab("tasks");
    setConfirmCancel(null);
    setError("");
  }, [run.id]);
  const state = (value: string) => t.dynamic(`ui-orchestration.state.${value}`);
  const files = tab === "files" ? orchestrationFiles(run) : [];

  const load = reviewLoad(run);
  const cooling = (run.review_cooldown ?? 0) > Date.now();
  const reviewerState = (id: string) => {
    const reviewing = run.tasks.some(
      (task) =>
        task.assignments?.some(
          (a) =>
            a.role === "reviewer" &&
            a.actor_session === id &&
            ["queued", "running"].includes(a.status),
        ) ||
        (run.scheduling === "manual" &&
          task.status === "reviewing" &&
          id === run.reviewer_session),
    );
    if (reviewing) return "reviewing";
    const needed =
      run.review_enabled !== false ||
      run.tasks.some(
        (task) =>
          task.review_enabled !== false &&
          !["approved", "accepted", "delivered", "cancelled", "superseded"].includes(
            task.status,
          ),
      );
    return !needed && t.has("ui-orchestration.board.standby")
      ? "standby"
      : "idle";
  };
  const roleRow = (
    role: "main" | "worker" | "reviewer",
    id: string | null,
    status: string,
    name?: string | null,
    fallbackAgent?: Session["agent"],
  ) => {
    const agent =
      sessions.find((session) => session.id === id)?.agent || fallbackAgent;
    const color = (agent && agents[agent]) || C.accent;
    return (
      <Pressable
        key={id || role}
        testID={`orchestration-open-${role}`}
        accessibilityRole="button"
        disabled={!id}
        onPress={() => id && onNavigate(id)}
        style={({ pressed }) => ({
          flexDirection: "row",
          alignItems: "center",
          gap: sp(10),
          paddingVertical: sp(9),
          opacity: id ? 1 : 0.45,
          backgroundColor: pressed ? C.soft : "transparent",
          borderRadius: rad(7),
        })}
      >
        <View
          style={{
            width: 28,
            height: 28,
            borderRadius: rad(8),
            alignItems: "center",
            justifyContent: "center",
            backgroundColor: withAlpha(color, "18"),
          }}
        >
          <Text style={{ color, fontSize: 12, fontWeight: "700" }}>
            {agent ? agentLetter(agent) : "·"}
          </Text>
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text
            style={{
              color: id === sessionId ? C.accent : C.ink,
              fontSize: 12,
              fontWeight: "600",
            }}
          >
            {role === "reviewer" && id && id === run.second_reviewer
              ? t("ui-orchestration.review.second")
              : role === "reviewer" && id && run.review_pool?.includes(id)
                ? t("ui-orchestration.review.slot", {
                    slot: run.review_pool.indexOf(id) + 2,
                  })
                : t(`ui-orchestration.role.${role}`)}
          </Text>
          <Text numberOfLines={1} style={{ color: C.muted, fontSize: 10 }}>
            {[
              agent && labels[agent],
              name,
              id === sessionId && t("ui-orchestration.current"),
            ]
              .filter(Boolean)
              .join(" · ")}
          </Text>
        </View>
        <Text
          style={{
            color: statusColor(status, C),
            fontSize: 10,
            fontWeight: "600",
          }}
        >
          {status === "standby"
            ? t("ui-orchestration.board.standby")
            : role === "worker" &&
                t.has(`ui-orchestration.availability.${status}`)
              ? t.dynamic(`ui-orchestration.availability.${status}`)
              : state(status)}
        </Text>
        {id ? <Text style={{ color: C.faint }}>→</Text> : null}
      </Pressable>
    );
  };

  const taskDetails = ({
    task,
    dependencies,
    dependencyOutputs,
    references,
    satisfied,
    repairs,
  }: BoardItem) => {
    const latest = task.reports.at(-1);
    const reportState = latest ? reviewReportState(run, task, latest) : "";
    const review = task.reviews?.at(-1);
    const current = review?.attempt === task.attempt ? review : undefined;
    const second = current?.round === 2;
    const first = second
      ? task.reviews?.find(
          (r) => r.attempt === task.attempt && r.status === "confirmed",
        )
      : undefined;
    const direct = task.review_enabled === false;
    const paused = task.status === "review_wait";
    const level = current?.level || task.review_level;
    const requirement = task.review_runtime ? "run" : task.review_requirement;
    const retry = reviewRetryAction(task);
    const taskBadge =
      (direct || task.wait_reason === "worker_end") && task.status === "ready"
        ? "settling"
        : (task.status === "failed" || task.status === "blocked") &&
            task.wait_reason === "review_blocked"
          ? "needsVerification"
          : task.status;
    const waitKey = `ui-orchestration.wait.${reviewWaitReason(task)}`;
    const wait =
      task.wait_reason &&
      (t.has(waitKey)
        ? t.dynamic(waitKey)
        : t("ui-orchestration.wait", { reason: task.wait_reason }));
    const waitCode = `ui-orchestration.wait.${task.wait_detail}`;
    const waitDetail =
      task.wait_reason === task.wait_detail ||
      (task.wait_reason === "clarification" &&
        task.review_clarifications?.at(-1)?.question === task.wait_detail)
        ? null
        : (paused || task.wait_reason === "review_blocked") && t.has(waitCode)
          ? t.dynamic(waitCode)
          : task.wait_detail;
    const lastAssignment = task.assignments?.at(-1);
    const reportError =
      lastAssignment?.attempt === task.attempt
        ? lastAssignment.report_error
        : null;
    const reviewerStatus: OrchestrationStatus =
      task.status === "decision" || task.status === "accepted"
        ? (([...task.reports]
            .reverse()
            .find(
              (r) =>
                r.attempt === task.attempt &&
                ["approved", "rejected", "blocked"].includes(r.status),
            )?.status as OrchestrationStatus) ?? "pending")
        : ["reviewing", "review_wait", "approved", "rejected"].includes(
              task.status,
            )
          ? task.status
          : "pending";
    return (
      <View
        testID={`orchestration-details-${task.id}`}
        style={{
          gap: sp(10),
          padding: sp(12),
          borderTopWidth: 1,
          borderColor: C.line,
          backgroundColor: C.paper,
        }}
      >
        <Text style={{ color: C.muted, fontSize: 11, lineHeight: 16 }}>
          {[
            reviewWaitReason(task) === "reviewHelp"
              ? state("decision")
              : state(taskBadge),
            task.phase && t.has(`ui-orchestration.phase.${task.phase}`)
              ? t.dynamic(`ui-orchestration.phase.${task.phase}`)
              : null,
            task.attempt
              ? t("ui-orchestration.attempt", { count: task.attempt })
              : null,
            repairs && t.has("ui-orchestration.board.repairs")
              ? t("ui-orchestration.board.repairs", { count: repairs })
              : null,
            direct
              ? t("ui-orchestration.review.noReview")
              : level && task.review_policy !== "standard"
                ? t.dynamic(`ui-orchestration.review.level.${level}`)
                : null,
            !direct &&
            level !== "legacy" &&
            task.review_policy &&
            t.has("ui-orchestration.review.policy")
              ? task.review_policy === "adaptive" &&
                level === "L3" &&
                t.has("ui-orchestration.review.policy.strict")
                ? t("ui-orchestration.review.policy.strict")
                : t(`ui-orchestration.review.policy.${task.review_policy}`)
              : null,
            !direct &&
            task.review_policy === "adaptive" &&
            requirement &&
            requirement !== "auto" &&
            t.has(`ui-orchestration.review.requirement.${requirement}`)
              ? t(`ui-orchestration.review.requirement.${requirement}`)
              : null,
          ]
            .filter(Boolean)
            .join(" · ")}
        </Text>
        {task.acceptance_mode === "main" && !task.decisions?.length ? (
          <Text style={{ color: C.muted, fontSize: 11 }}>
            {t("ui-orchestration.mainConfirmation")}
          </Text>
        ) : null}
        {task.decisions?.map((d, i) => (
          <Text
            selectable
            key={i}
            style={{ color: C.ink, fontSize: 12, lineHeight: 18 }}
          >
            {[
              t.dynamic("ui-orchestration.decision." + d.action),
              d.releaseTasks
                ?.map((id) => run.tasks.find((x) => x.id === id)?.title || id)
                .join(", "),
              d.reason,
            ]
              .filter(Boolean)
              .join(" · ")}
          </Text>
        ))}
        {dependencies.length && t.has("ui-orchestration.board.dependencies") ? (
          <View style={{ gap: 4 }}>
            <Text style={{ fontSize: 11, color: C.muted, fontWeight: "600" }}>
              {t("ui-orchestration.board.dependencies", {
                done: satisfied,
                total: dependencies.length,
              })}
            </Text>
            {dependencies.map((dep, index) => (
              <Text
                key={index}
                selectable
                style={{
                  fontSize: 11,
                  lineHeight: 16,
                  color: dep ? C.ink : C.red,
                }}
              >
                {dep
                  ? [
                      dep.title,
                      state(dep.status),
                      task.released_dependencies?.includes(dep.id)
                        ? t("ui-orchestration.releasedForTask")
                        : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")
                  : t("ui-orchestration.board.unavailable")}
                {dependencyOutputs[index]?.length &&
                t.has("ui-orchestration.review.requiredOutputs")
                  ? ` · ${t("ui-orchestration.review.requiredOutputs", { paths: dependencyOutputs[index].join(", ") })}`
                  : null}
              </Text>
            ))}
          </View>
        ) : null}
        {references.length && t.has("ui-orchestration.board.references") ? (
          <View style={{ gap: 4 }}>
            <Text style={{ fontSize: 11, color: C.muted, fontWeight: "600" }}>
              {t("ui-orchestration.board.references")}
            </Text>
            {references.map((ref, index) => (
              <Text
                key={index}
                selectable
                style={{ fontSize: 11, color: C.muted }}
              >
                {ref
                  ? [ref.title, state(ref.status)].join(" · ")
                  : t("ui-orchestration.board.referenceUnavailable")}
              </Text>
            ))}
          </View>
        ) : null}
        {!task.worker_session && run.scheduling === "automatic" ? (
          <Text style={{ color: C.muted, fontSize: 10 }}>
            {t("ui-orchestration.pool")}
          </Text>
        ) : null}
        {task.required_worker ? (
          <Text style={{ color: C.muted, fontSize: 11 }}>
            {t("ui-orchestration.requiredWorker", {
              name: task.required_worker,
            })}
          </Text>
        ) : null}
        {wait ? (
          <Text style={{ color: C.orange, fontSize: 11, lineHeight: 16 }}>
            {waitDetail
              ? t("ui-orchestration.waitDetail", {
                  reason: wait,
                  detail: waitDetail,
                })
              : wait}
          </Text>
        ) : null}
        <ReviewFollowUp task={task} />
        {reportError ? (
          <Text style={{ color: C.orange, fontSize: 10 }}>
            {t("ui-orchestration.reportError", {
              reason: t.has(`ui-orchestration.reportError.${reportError}`)
                ? t.dynamic(`ui-orchestration.reportError.${reportError}`)
                : reportError,
            })}
          </Text>
        ) : null}
        {client &&
        run.scheduling === "automatic" &&
        run.status === "active" &&
        ![
          "approved",
          "accepted",
          "delivered",
          "cancelled",
          "superseded",
        ].includes(task.status) ? (
          <View style={{ gap: 6 }}>
            {retry ? (
              <Button
                testID={`orchestration-retry-${task.id}`}
                disabled={busy}
                onPress={() => void manage("retry", task.id)}
              >
                {t(`ui-orchestration.${retry}`)}
              </Button>
            ) : null}
            <Button
              variant={confirmCancel === task.id ? "danger" : "outline"}
              disabled={busy}
              onPress={() =>
                confirmCancel === task.id
                  ? void manage("cancel", task.id)
                  : setConfirmCancel(task.id)
              }
            >
              {t(
                confirmCancel === task.id
                  ? "ui-orchestration.confirmCancel"
                  : "ui-orchestration.cancel",
              )}
            </Button>
            {confirmCancel === task.id ? (
              <Text style={{ color: C.muted, fontSize: 10 }}>
                {t("ui-orchestration.cancelHint")}
              </Text>
            ) : null}
          </View>
        ) : null}
        {task.routing_mode ? (
          <Text style={{ color: C.muted, fontSize: 10 }}>
            {t(`ui-orchestration.routing.${task.routing_mode}`, {
              name: task.worker_name || task.title,
              reason:
                task.routing_reason || t("ui-orchestration.routing.legacy"),
            })}
            {task.execution_mode
              ? ` · ${t(`ui-orchestration.execution.${task.execution_mode}`)}`
              : ""}
          </Text>
        ) : null}
        <View
          style={{
            borderTopWidth: 1,
            borderBottomWidth: 1,
            borderColor: C.line,
          }}
        >
          {roleRow(
            "worker",
            task.worker_session,
            current || paused ? "completed" : taskBadge,
            task.worker_name,
            task.agent,
          )}
          {!direct &&
            roleRow(
              "reviewer",
              (second ? first : current)?.reviewer_session ??
                run.reviewer_session,
              second
                ? first?.status || "pending"
                : reviewWaitReason(task) === "reviewHelp"
                  ? "reviewHelp"
                  : task.review_policy === "standard" &&
                      current?.status === "planning"
                    ? "reviewing"
                    : paused || current?.status === "blocked"
                      ? "needsVerification"
                      : current?.status || reviewerStatus,
            )}
          {second && run.second_reviewer
            ? roleRow(
                "reviewer",
                run.second_reviewer,
                paused || current.status === "blocked"
                  ? "needsVerification"
                  : current.status,
              )
            : null}
        </View>
        <Text style={{ color: C.muted, fontSize: 10, fontWeight: "600" }}>
          {t("ui-orchestration.acceptance")}
        </Text>
        <Text selectable style={{ color: C.ink, fontSize: 11, lineHeight: 17 }}>
          {task.acceptance}
        </Text>
        {task.review_policy === "standard" &&
          task.criteria
            ?.filter((c) => c !== task.acceptance)
            .map((c, n) => (
              <Text
                selectable
                key={n}
                style={{ color: C.ink, fontSize: 11, lineHeight: 17 }}
              >
                {n + 1}. {c}
              </Text>
            ))}
        <TaskReviews client={client} task={task} />
        {latest ? (
          <View
            style={{
              backgroundColor: C.surfaceAlt,
              borderRadius: rad(8),
              padding: sp(10),
              gap: sp(4),
            }}
          >
            <Text
              style={{
                color: statusColor(reportState, C),
                fontSize: 10,
                fontWeight: "600",
              }}
            >
              {state(reportState)}
            </Text>
            <Text
              selectable
              style={{ color: C.ink, fontSize: 11, lineHeight: 17 }}
            >
              {latest.summary}
            </Text>
          </View>
        ) : null}
      </View>
    );
  };

  const reportCard = (task: OrchestrationTask, report: OrchestrationReport) => {
    const role = orchestrationRole(run, task, report.actor_session);
    const reportState = reviewReportState(run, task, report);
    return (
      <View
        key={report.id}
        style={[
          s.card,
          { padding: sp(13), gap: sp(8), backgroundColor: C.paper },
        ]}
      >
        <View
          style={{ flexDirection: "row", alignItems: "center", gap: sp(8) }}
        >
          <Text
            style={{ flex: 1, color: C.ink, fontSize: 12, fontWeight: "600" }}
          >
            {role === "reviewer" && report.actor_session === run.second_reviewer
              ? t("ui-orchestration.review.second")
              : t(`ui-orchestration.role.${role}`)}
          </Text>
          <Badge
            text={state(reportState)}
            color={statusColor(reportState, C)}
          />
        </View>
        <Text style={{ color: C.muted, fontSize: 10 }}>
          {task.title} ·{" "}
          {t("ui-orchestration.attempt", { count: report.attempt })}
        </Text>
        <Text selectable style={{ color: C.ink, fontSize: 12, lineHeight: 18 }}>
          {report.summary}
        </Text>
        {report.evidence ? (
          <>
            <Text style={{ color: C.muted, fontSize: 10, fontWeight: "600" }}>
              {t("ui-orchestration.evidence")}
            </Text>
            <Text
              selectable
              style={{ color: C.ink, fontSize: 11, lineHeight: 17 }}
            >
              {report.evidence}
            </Text>
          </>
        ) : null}
      </View>
    );
  };

  return (
    <View testID="orchestration-aside" style={{ flex: 1, minHeight: 0 }}>
      <View
        style={{
          paddingHorizontal: sp(14),
          paddingVertical: sp(11),
          gap: sp(9),
          borderBottomWidth: 1,
          borderColor: C.line,
        }}
      >
        <View
          style={{ flexDirection: "row", alignItems: "center", gap: sp(8) }}
        >
          <Text
            style={{ flex: 1, color: C.ink, fontSize: 15, fontWeight: "700" }}
          >
            {t("ui-orchestration.title")}
          </Text>
          <Text
            selectable
            numberOfLines={1}
            style={[s.mono, { color: C.muted, fontSize: 10 }]}
          >
            {run.id.slice(0, 8)}
          </Text>
          <Badge text={state(run.status)} color={statusColor(run.status, C)} />
        </View>
        <View style={{ flexDirection: "row", gap: sp(4) }}>
          {(["tasks", "reports", "files"] as const).map((item) => (
            <Pressable
              key={item}
              testID={`orchestration-tab-${item}`}
              accessibilityRole="button"
              onPress={() => {
                setConfirmCancel(null);
                setTab(item);
              }}
              style={{
                paddingHorizontal: sp(10),
                paddingVertical: sp(8),
                borderRadius: rad(7),
                backgroundColor: tab === item ? C.soft : "transparent",
              }}
            >
              <Text
                style={{
                  color: tab === item ? C.accent : C.muted,
                  fontSize: 11,
                  fontWeight: "600",
                }}
              >
                {t(`ui-orchestration.tab.${item}`)}
              </Text>
            </Pressable>
          ))}
        </View>
      </View>
      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{
          padding: sp(14),
          gap: sp(10),
          paddingBottom: sp(28),
        }}
      >
        {error ? (
          <Text style={{ color: C.red, fontSize: 11 }}>{error}</Text>
        ) : null}
        {client &&
        run.scheduling !== "automatic" &&
        ["active", "idle", "completed"].includes(run.status) ? (
          <View style={{ gap: 6 }}>
            <Text style={{ color: C.muted, fontSize: 11 }}>
              {t("ui-orchestration.legacyHint")}
            </Text>
            <Button disabled={busy} onPress={() => void manage("enable")}>
              {t("ui-orchestration.enable")}
            </Button>
          </View>
        ) : null}
        {tab === "tasks" ? (
          <TaskBoard
            key={run.id}
            run={run}
            sessions={sessions}
            details={taskDetails}
            clearCancel={() => setConfirmCancel(null)}
            main={
              <View
                style={[
                  s.card,
                  {
                    paddingHorizontal: sp(10),
                    paddingVertical: 0,
                    gap: 0,
                    backgroundColor: C.paper,
                  },
                ]}
              >
                {roleRow("main", run.main_session, run.status)}
                {run.review_parallelism &&
                run.scheduling === "automatic" &&
                (run.review_enabled ||
                  load.busy ||
                  load.waiting ||
                  load.scripts) &&
                t.has("ui-orchestration.review.load") ? (
                  <View style={{ paddingBottom: 6 }}>
                    <Text style={{ color: C.muted, fontSize: 11 }}>
                      {t("ui-orchestration.review.load", {
                        busy: load.busy,
                        limit: cooling ? 1 : run.review_parallelism,
                        waiting: load.waiting,
                        scripts: load.scripts,
                      })}
                      {load.waiting
                        ? " · " +
                          t("ui-orchestration.review.age", {
                            seconds: load.seconds,
                          })
                        : ""}
                    </Text>
                    {cooling ? (
                      <Text style={{ color: C.orange, fontSize: 11 }}>
                        {t("ui-orchestration.review.cooling")}
                      </Text>
                    ) : null}
                  </View>
                ) : null}
                {client && run.scheduling === "automatic" ? (
                  <View style={{ paddingBottom: sp(10) }}>
                    <ReviewPolicySettings
                      key={run.id}
                      client={client}
                      ownerId={
                        sessions.find((s) => s.id === run.main_session)
                          ?.ownerId || ""
                      }
                      runId={run.id}
                      run={run}
                    />
                  </View>
                ) : null}
              </View>
            }
            members={() => (
              <View
                style={[
                  s.card,
                  { paddingHorizontal: sp(10), paddingVertical: 0, gap: 0 },
                ]}
              >
                {run.workers?.map((worker) => (
                  <View
                    key={worker.session_id}
                    style={{
                      gap: 3,
                      paddingBottom: 6,
                      borderBottomWidth: 1,
                      borderColor: C.line,
                    }}
                  >
                    {roleRow(
                      "worker",
                      worker.session_id,
                      worker.availability || "idle",
                      worker.name,
                      worker.agent,
                    )}
                    {worker.responsibilities ? (
                      <Text
                        style={{
                          color: C.muted,
                          fontSize: 10,
                          paddingHorizontal: sp(10),
                        }}
                      >
                        {worker.responsibilities}
                      </Text>
                    ) : null}
                    {worker.currentTask || worker.queuedTasks ? (
                      <Text
                        style={{
                          color: C.muted,
                          fontSize: 10,
                          paddingHorizontal: sp(10),
                        }}
                      >
                        {worker.currentTask &&
                          t(
                            t.has("ui-orchestration.board.currentTask") &&
                              ["running", "queued"].includes(
                                worker.currentTask.status,
                              )
                              ? "ui-orchestration.board.currentTask"
                              : "ui-orchestration.worker.recent",
                            {
                              title: worker.currentTask.title,
                            },
                          )}
                        {worker.queuedTasks
                          ? `${worker.currentTask ? " · " : ""}${t("ui-orchestration.worker.queued", { count: worker.queuedTasks })}`
                          : ""}
                      </Text>
                    ) : null}
                    {worker.context_summary ? (
                      <Text
                        numberOfLines={2}
                        style={{
                          color: C.faint,
                          fontSize: 10,
                          paddingHorizontal: sp(10),
                        }}
                      >
                        {worker.context_summary}
                      </Text>
                    ) : null}
                    {worker.worktree_path ? (
                      <Text
                        numberOfLines={1}
                        style={{
                          color: C.faint,
                          fontSize: 9,
                          paddingHorizontal: sp(10),
                        }}
                      >
                        {t("ui-orchestration.worker.worktree", {
                          path: worker.worktree_path,
                        })}
                      </Text>
                    ) : null}
                  </View>
                ))}

                {run.reviewer_session
                  ? roleRow(
                      "reviewer",
                      run.reviewer_session,
                      reviewerState(run.reviewer_session),
                    )
                  : null}
                {run.review_pool?.map((id) => (
                  <View key={id}>
                    {roleRow("reviewer", id, reviewerState(id))}
                  </View>
                ))}
                {run.second_reviewer
                  ? roleRow(
                      "reviewer",
                      run.second_reviewer,
                      reviewerState(run.second_reviewer),
                    )
                  : null}
              </View>
            )}
          />
        ) : null}
        {tab === "reports" ? (
          <>
            {run.tasks.flatMap((task) =>
              task.reports.map((report) => reportCard(task, report)),
            )}
            {!run.tasks.some((task) => task.reports.length) ? (
              <Text style={[s.muted, { padding: sp(12) }]}>
                {t("ui-orchestration.empty.reports")}
              </Text>
            ) : null}
          </>
        ) : null}
        {tab === "files" ? (
          <>
            {files.map((file) => (
              <View
                key={file}
                style={[s.card, { padding: sp(12), backgroundColor: C.paper }]}
              >
                <Text
                  selectable
                  style={[
                    s.mono,
                    { color: C.ink, fontSize: 11, lineHeight: 17 },
                  ]}
                >
                  {file}
                </Text>
              </View>
            ))}
            {!files.length ? (
              <Text style={[s.muted, { padding: sp(12) }]}>
                {t("ui-orchestration.empty.files")}
              </Text>
            ) : null}
          </>
        ) : null}
      </ScrollView>
    </View>
  );
}
