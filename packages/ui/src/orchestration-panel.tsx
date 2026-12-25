import React, { useState } from "react";
import { Pressable, View } from "react-native";
import type { OrchestrationRun, Session } from "@daisy-ai/contracts";
import { useDaisyCopy } from "./host";
import { hostConventions } from "./host-conventions";
import { useT } from "./i18n";
import { Text } from "./primitives";
import { ReviewFollowUp } from "./orchestration-follow-up";
import { useDaisyTheme, withAlpha } from "./theme";
import {
  BOARD_PAGE,
  orchestrationBoard,
  readBoardSections,
  type BoardItem,
  type BoardSections,
} from "./orchestration-board";
import {
  orchestrationProgress,
  reviewStatistics,
  reviewWaitReason,
} from "./orchestration-view";

type Section = keyof BoardSections | "history";

// The previous host can still serve a cached language pack until it restarts.
function useBoardCopy() {
  const t = useT();
  return { t, current: t.has("ui-orchestration.board.active") };
}

function useBoardColors() {
  const { C } = useDaisyTheme();
  // The black-orange preset uses the same chip colour for running and done.
  const dark = C.green === C.orange;
  return {
    success: dark ? "#74d5a2" : C.green,
    review: dark ? "#c5a7ff" : "#7551b1",
  };
}

function BoardProgress({
  run,
  alerts,
  progress,
  outcomes,
}: {
  run: OrchestrationRun;
  alerts: string;
  progress: ReturnType<typeof orchestrationProgress>;
  outcomes: string;
}) {
  const { C } = useDaisyTheme();
  const { t, current } = useBoardCopy();
  const { success } = useBoardColors();
  const [open, setOpen] = useState(false);
  const { approved, delivered, total } = progress;
  const stats = open && reviewStatistics(run);
  const completed = approved + delivered + (progress.accepted ?? 0);
  const percent = total ? Math.floor((100 * completed) / total) : 0;
  const title = current
    ? t("ui-orchestration.board.progress")
    : t("ui-orchestration.scheduler");
  return (
    <View style={{ gap: 7 }}>
      <Pressable
        testID="orchestration-progress"
        accessibilityRole="button"
        aria-expanded={open}
        onPress={() => setOpen(!open)}
        style={{ gap: 8 }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Text
            style={{ fontSize: 13, fontWeight: "700", color: C.ink, flex: 1 }}
          >
            {title}
          </Text>
          <Text style={{ fontSize: 12, fontWeight: "600", color: C.ink }}>
            {completed} / {total}
          </Text>
          <Text style={{ fontSize: 11, color: C.muted }}>{percent}%</Text>
          <Text style={{ fontSize: 12, color: C.muted }}>
            {open ? "▾" : "▸"}
          </Text>
        </View>
        <View
          accessibilityRole="progressbar"
          accessibilityLabel={title}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
          style={{
            height: 5,
            borderRadius: 3,
            overflow: "hidden",
            backgroundColor: C.line,
            flexDirection: "row",
          }}
        >
          <View
            style={{
              backgroundColor: success,
              width: `${(100 * approved) / (total || 1)}%`,
            }}
          />
          <View
            style={{
              backgroundColor: C.blue,
              width: `${(100 * (delivered + (progress.accepted ?? 0))) / (total || 1)}%`,
            }}
          />
        </View>
        <View
          style={{
            flexDirection: "row",
            gap: 6,
            alignItems: "center",
            flexWrap: "wrap",
          }}
        >
          <Text
            testID="orchestration-outcomes"
            style={{ color: C.muted, fontSize: 11, flexShrink: 1 }}
          >
            {outcomes}
          </Text>
          {alerts ? (
            <Text style={{ color: C.red, fontSize: 11, fontWeight: "600" }}>
              · {alerts}
            </Text>
          ) : null}
        </View>
      </Pressable>
      {stats ? (
        <View testID="orchestration-review-stats" style={{ gap: 4 }}>
          <Text style={{ color: C.muted, fontSize: 11, lineHeight: 16 }}>
            {t("ui-orchestration.review.statsTasks", {
              submitted: stats.submitted,
              approved: stats.approved,
              blocked: stats.blocked,
            })}
          </Text>
          <Text style={{ color: C.muted, fontSize: 11, lineHeight: 16 }}>
            {t("ui-orchestration.review.statsEvents", {
              rejections: stats.rejections,
              passed: stats.passed,
            })}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

function GroupHeader({
  name,
  count,
  open,
  toggle,
  note,
  alert,
}: {
  name: Section;
  count: number;
  open: boolean;
  toggle: () => void;
  note?: string;
  alert?: boolean;
}) {
  const { C } = useDaisyTheme();
  const { t, current } = useBoardCopy();
  const { success } = useBoardColors();
  const color =
    name === "active" ? C.accent : name === "done" ? success : C.muted;
  const title = current
    ? t(`ui-orchestration.board.${name}`)
    : {
        active: t("ui-orchestration.state.running"),
        waiting: t("ui-orchestration.state.queued"),
        done: t("ui-orchestration.state.completed"),
        workers: t("ui-orchestration.workers"),
        history: [
          t("ui-orchestration.state.cancelled"),
          t("ui-orchestration.state.superseded"),
        ].join(" · "),
      }[name];
  return (
    <Pressable
      testID={`orchestration-group-${name}`}
      accessibilityRole="button"
      aria-expanded={open}
      onPress={toggle}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        minHeight: 34,
        gap: 7,
        paddingHorizontal: 2,
        backgroundColor: pressed ? C.soft : "transparent",
        borderRadius: 6,
      })}
    >
      <Text style={{ fontSize: 13, color: C.muted, width: 10 }}>
        {open ? "▾" : "▸"}
      </Text>
      <Text
        style={{
          fontSize: name === "history" ? 11 : 13,
          fontWeight: "700",
          color: name === "history" ? C.muted : C.ink,
        }}
      >
        {title}
      </Text>
      <View
        style={{
          paddingHorizontal: 7,
          paddingVertical: 2,
          borderRadius: 9,
          backgroundColor: withAlpha(color, "1c"),
        }}
      >
        <Text style={{ fontSize: 11, fontWeight: "700", color }}>{count}</Text>
      </View>
      {note ? (
        <Text
          style={{
            flex: 1,
            textAlign: "right",
            fontSize: 11,
            lineHeight: 16,
            color: alert ? C.red : C.muted,
            fontWeight: alert ? "600" : "400",
          }}
        >
          {note}
        </Text>
      ) : null}
    </Pressable>
  );
}

function TaskRow({
  item,
  run,
  sessions,
  open,
  toggle,
  children,
}: React.PropsWithChildren<{
  item: BoardItem;
  run: OrchestrationRun;
  sessions: Map<string, Session>;
  open: boolean;
  toggle: () => void;
}>) {
  const { t, current } = useBoardCopy();
  const { C } = useDaisyTheme();
  const { success, review } = useBoardColors();
  const { labels } = useDaisyCopy();
  const { task, badge, group } = item;
  const active = group === "active";
  const issue = active && item.rank === 0;
  const deciding = badge === "decision";
  const paused = task.status === "review_wait" || deciding;
  const reviewing =
    paused ||
    task.status === "reviewing" ||
    (task.status === "ready" && badge !== "settling") ||
    (issue &&
      (task.wait_reason === "review_blocked" ||
        task.assignments?.at(-1)?.role === "reviewer"));
  const color = paused
    ? C.orange
    : issue
      ? C.red
      : group === "done"
        ? task.status === "approved"
          ? success
          : C.blue
        : !active
          ? C.muted
          : reviewing
            ? review
            : badge === "settling"
              ? C.blue
              : C.orange;
  const key = `ui-orchestration.board.badge.${badge}`;
  const state = deciding
    ? t("ui-orchestration.state.decision")
    : reviewWaitReason(task) === "reviewHelp"
      ? t("ui-orchestration.state.reviewHelp")
      : t.has(key)
        ? t.dynamic(key)
        : t.has(`ui-orchestration.state.${badge}`)
          ? t.dynamic(`ui-orchestration.state.${badge}`)
          : t.dynamic(`ui-orchestration.state.${task.status}`);
  const last = task.assignments?.at(-1);
  const latest = task.reviews?.at(-1);
  const round = latest?.attempt === task.attempt ? latest.round : undefined;
  const actor = deciding
    ? run.main_session
    : reviewing
      ? round === 2
        ? run.second_reviewer
        : latest?.attempt === task.attempt
          ? (latest?.reviewer_session ?? run.reviewer_session)
          : run.reviewer_session
      : task.worker_session;
  const session = actor ? sessions.get(actor) : undefined;
  const agent = session?.agent ?? (!reviewing ? task.agent : undefined);
  const role = deciding
    ? t("ui-orchestration.role.main")
    : reviewing
      ? t(
          round === 2
            ? "ui-orchestration.review.second"
            : "ui-orchestration.role.reviewer",
        )
      : task.worker_name ||
        task.required_worker ||
        t("ui-orchestration.role.worker");
  const model = session?.settings?.model || (agent && labels[agent]);
  const minutes =
    last?.status === "running" && last.attempt === task.attempt && last.started
      ? Math.max(0, Math.floor((Date.now() - last.started) / 60000))
      : null;
  const elapsed =
    current && minutes !== null
      ? minutes
        ? t("ui-orchestration.board.elapsed", { minutes })
        : t("ui-orchestration.board.justStarted")
      : "";
  const phase =
    current && reviewing && round
      ? t("ui-orchestration.board.reviewRound", { round })
      : task.attempt
        ? t("ui-orchestration.attempt", { count: task.attempt })
        : "";
  const hint = () => {
    if (deciding)
      return task.wait_detail || t("ui-orchestration.wait.main_decision");
    const reason = reviewWaitReason(task);
    if (reason === "reviewHelp")
      return task.wait_detail || t("ui-orchestration.wait.reviewHelp");
    if (issue || paused) {
      const detail = `ui-orchestration.wait.${task.wait_detail}`;
      if (
        (paused || reason === "review_blocked") &&
        task.wait_reason !== task.wait_detail &&
        t.has(detail)
      )
        return t.dynamic(detail);
      if (paused) {
        const signal = `ui-orchestration.wait.${reason}`;
        return reason && t.has(signal)
          ? t.dynamic(signal)
          : t("ui-orchestration.wait.review_blocked");
      }
      const error = `ui-orchestration.reportError.${last?.report_error}`;
      if (last?.report_error && t.has(error)) return t.dynamic(error);
      const wait = `ui-orchestration.wait.${reason}`;
      if (reason && t.has(wait)) return t.dynamic(wait);
      const report = task.reports.at(-1);
      if (report?.attempt === task.attempt && report.status === task.status)
        return report.summary;
      return t.dynamic(`ui-orchestration.state.${task.status}`);
    }
    if (badge === "dependency" && current && item.dependencies.length)
      return t("ui-orchestration.board.dependencies", {
        done: item.satisfied,
        total: item.dependencies.length,
      });
    if (badge === "resource" || badge === "dependency")
      return task.wait_detail !== task.wait_reason ? task.wait_detail : null;
    if (badge === "worker") return task.required_worker || task.worker_name;
    return null;
  };
  const reason = open ? null : hint();
  return (
    <View
      testID={`orchestration-task-${task.id}`}
      style={{
        backgroundColor: active || open ? C.surfaceAlt : C.paper,
        borderRadius: 10,
        borderWidth: 1,
        overflow: "hidden",
        borderColor: issue
          ? withAlpha(color, "68")
          : open
            ? C.lineStrong
            : C.line,
      }}
    >
      <Pressable
        testID={`orchestration-task-toggle-${task.id}`}
        accessibilityRole="button"
        aria-expanded={open}
        accessibilityLabel={`${task.title} · ${state}`}
        onPress={toggle}
        style={({ pressed }) => ({
          paddingHorizontal: 10,
          paddingVertical: active ? 11 : 9,
          backgroundColor: pressed ? C.soft : "transparent",
          gap: 5,
        })}
      >
        <View
          style={{ flexDirection: "row", alignItems: "flex-start", gap: 6 }}
        >
          <Text
            style={{ fontSize: 12, lineHeight: 18, width: 9, color: C.muted }}
          >
            {open ? "▾" : "▸"}
          </Text>
          <Text
            numberOfLines={open ? undefined : active ? 2 : 1}
            style={{
              fontSize: 12,
              fontWeight: active || open ? "600" : "500",
              flex: 1,
              minWidth: 0,
              lineHeight: 18,
              color: C.ink,
            }}
          >
            {task.title}
          </Text>
          <View
            style={{
              borderRadius: 5,
              paddingHorizontal: 6,
              paddingVertical: 2,
              backgroundColor: withAlpha(color, "17"),
              maxWidth: "48%",
            }}
          >
            <Text
              style={{ fontSize: 10, fontWeight: "600", lineHeight: 15, color }}
            >
              {state}
            </Text>
          </View>
        </View>
        {active && !open ? (
          <View style={{ paddingLeft: 15, gap: 2 }}>
            <Text
              numberOfLines={1}
              style={{ fontSize: 11, lineHeight: 16, color: C.muted }}
            >
              {[model, role].filter(Boolean).join(" · ")}
            </Text>
            {!issue && (phase || elapsed) ? (
              <Text
                numberOfLines={1}
                style={{ fontSize: 11, lineHeight: 16, color: C.muted }}
              >
                {[
                  reviewing &&
                    task.review_level !== "legacy" &&
                    task.review_level,
                  phase,
                  elapsed,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </Text>
            ) : null}
          </View>
        ) : null}
        {reason ? (
          <Text
            numberOfLines={issue ? 2 : 1}
            style={{
              paddingLeft: 15,
              fontSize: 11,
              lineHeight: 16,
              color: issue ? color : C.muted,
            }}
          >
            {reason}
          </Text>
        ) : null}
        {active && !open ? <ReviewFollowUp task={task} compact /> : null}
      </Pressable>
      {children}
    </View>
  );
}

export function TaskBoard({
  run,
  sessions,
  main,
  members,
  details,
  clearCancel,
}: {
  run: OrchestrationRun;
  sessions: Session[];
  main: React.ReactNode;
  members: () => React.ReactNode;
  details: (item: BoardItem) => React.ReactNode;
  clearCancel: () => void;
}) {
  const { t, current } = useBoardCopy();
  const { C } = useDaisyTheme();
  const key = hostConventions().sidebarKeyPrefix + "orchestration." + run.id;
  const [sections, setSections] = useState(() => readBoardSections(key));
  const [history, setHistory] = useState(false);
  const [limit, setLimit] = useState(BOARD_PAGE);
  const [expanded, setExpanded] = useState(new Set<string>());
  const board = orchestrationBoard(run);
  const progress = orchestrationProgress(run);
  const outcomes = progress.accepted
    ? t("ui-orchestration.review.withAcceptance", {
        approved: progress.approved,
        accepted: progress.accepted,
        delivered: progress.delivered,
      })
    : t.has("ui-orchestration.review.outcomes")
      ? t("ui-orchestration.review.outcomes", {
          approved: progress.approved,
          delivered: progress.delivered,
        })
      : t("ui-orchestration.progress", {
          completed: progress.approved + progress.delivered,
          total: progress.total,
        });
  const lookup = new Map(sessions.map((s) => [s.id, s]));
  const workers = run.workers || [];
  const busy = workers.filter((w) => w.availability === "running").length;
  const idle = workers.filter((w) => w.availability === "idle").length;
  const queued = workers.filter((w) => w.availability === "queued").length;
  const other = workers.length - busy - idle - queued;
  const summary =
    current && workers.length
      ? [
          t("ui-orchestration.board.busy", { count: busy }),
          t("ui-orchestration.board.idle", { count: idle }),
          queued && t("ui-orchestration.board.queued", { count: queued }),
          other && t("ui-orchestration.board.other", { count: other }),
        ]
          .filter(Boolean)
          .join(" · ")
      : "";
  const toggle = (name: keyof BoardSections) => {
    clearCancel();
    const next = { ...sections, [name]: !sections[name] };
    setSections(next);
    try {
      window.localStorage.setItem(key, JSON.stringify(next));
    } catch {
      // Keep the preference for this view even without storage.
    }
  };
  const row = (item: BoardItem) => {
    // Live details follow dispatch. On completion the new history row starts folded.
    const id =
      (item.group === "active" || item.group === "waiting"
        ? "live"
        : item.group) +
      ":" +
      item.task.id;
    const open = expanded.has(id);
    return (
      <TaskRow
        key={id}
        item={item}
        run={run}
        sessions={lookup}
        open={open}
        toggle={() => {
          clearCancel();
          const next = new Set(expanded);
          if (open) next.delete(id);
          else next.add(id);
          setExpanded(next);
        }}
      >
        {open ? details(item) : null}
      </TaskRow>
    );
  };
  const issues =
    board.issues && current
      ? t("ui-orchestration.board.issues", { count: board.issues })
      : board.issues
        ? `! ${board.issues}`
        : "";
  return (
    <>
      <BoardProgress
        run={run}
        alerts={issues}
        progress={progress}
        outcomes={outcomes}
      />
      {main}
      {workers.length || run.reviewer_session ? (
        <View>
          <GroupHeader
            name="workers"
            count={workers.length}
            note={summary}
            open={sections.workers}
            toggle={() => toggle("workers")}
          />
          {sections.workers ? members() : null}
        </View>
      ) : null}
      {(["active", "waiting", "done"] as const).map((name) => {
        const items = board[name];
        const done = name === "done";
        const show = done ? items.slice(0, limit) : items;
        const more = Math.min(BOARD_PAGE, items.length - limit);
        const note =
          name === "active"
            ? issues
            : done && items.length
              ? outcomes
              : done && current && board.history.length
                ? t("ui-orchestration.board.retired", {
                    count: board.history.length,
                  })
                : "";
        return (
          <View
            key={name}
            style={{
              gap: 6,
              borderTopWidth: 1,
              borderTopColor: C.line,
              paddingTop: 4,
            }}
          >
            <GroupHeader
              name={name}
              count={items.length}
              open={sections[name]}
              toggle={() => toggle(name)}
              note={note}
              alert={name === "active" && !!board.issues}
            />
            {sections[name] ? (
              <>
                {show.map(row)}
                {show.length < items.length ? (
                  <Pressable
                    accessibilityRole="button"
                    testID="orchestration-more"
                    style={{ paddingVertical: 8 }}
                    onPress={() => setLimit(limit + BOARD_PAGE)}
                  >
                    <Text
                      style={{
                        fontSize: 12,
                        color: C.accent,
                        textAlign: "center",
                      }}
                    >
                      {current
                        ? t("ui-orchestration.board.more", { count: more })
                        : `+ ${more} ↓`}
                    </Text>
                  </Pressable>
                ) : null}
                {done && board.history.length ? (
                  <>
                    <GroupHeader
                      name="history"
                      count={board.history.length}
                      open={history}
                      toggle={() => setHistory(!history)}
                    />
                    {history ? board.history.map(row) : null}
                  </>
                ) : null}
              </>
            ) : null}
          </View>
        );
      })}
      {!run.tasks.length ? (
        <Text style={{ fontSize: 12, color: C.muted }}>
          {t("ui-orchestration.empty.tasks")}
        </Text>
      ) : null}
    </>
  );
}
