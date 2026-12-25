import React, { useState } from "react";
import { Pressable, View } from "react-native";
import type { OrchestrationRun, Session, Workspace } from "@daisy-ai/contracts";
import { shownName } from "@daisy-ai/contracts";
import { daisySessionPhase, phaseLabelKey, useDaisyCopy } from "./host";
import { useT } from "./i18n";
import { SessionMark } from "./notifications";
import { Text } from "./primitives";
import { useDaisyTheme } from "./theme";
import {
  projectGroups,
  toggleWorkItemOpen,
  visibleWorkGroups,
  workItemActivitySession,
  workItemForSession,
  workItemOpen,
  workItemSessions,
  type WorkItemView,
} from "./work-items";

export function WorkItemNav({
  groups,
  sessions,
  runs,
  workspaces,
  selected,
  noticeBySession,
  onOpen,
  onNewSession,
  onAddProject,
  onProjectAction,
}: {
  groups: ReturnType<typeof visibleWorkGroups>;
  sessions: Session[];
  runs: OrchestrationRun[];
  workspaces: Workspace[];
  selected: string | null;
  noticeBySession: Map<string, any[]>;
  onOpen: (sessionId: string) => void;
  onNewSession?: (workspaceId: string) => void;
  onAddProject?: () => void;
  onProjectAction?: (
    action: "copy" | "rename" | "edit" | "remove",
    workspace: Workspace,
  ) => void;
}) {
  const { C, rad, sp, agents } = useDaisyTheme();
  const { labels } = useDaisyCopy();
  const t = useT();
  const [openOverrides, setOpenOverrides] = useState<Record<string, boolean>>(
    {},
  );
  const [collapsedProjects, setCollapsedProjects] = useState<Set<string>>(
    new Set(),
  );
  const [projectMenu, setProjectMenu] = useState<string | null>(null);
  const current = selected
    ? workItemForSession(selected, sessions, runs)?.id
    : undefined;

  const itemView = (item: WorkItemView) => {
    const members = workItemSessions(item, sessions, runs);
    const main = sessions.find((session) => session.id === item.mainSessionId);
    const activity = workItemActivitySession(item, sessions) || main;
    if (!activity) return null;
    const phase = daisySessionPhase(activity);
    const open = workItemOpen(openOverrides, item.id, current);
    const toggle = () =>
      setOpenOverrides((old) => toggleWorkItemOpen(old, item.id, current));
    const waiting = members.filter(
      ({ session }) => session.status === "waiting",
    ).length;
    const notices = members.flatMap(
      ({ session }) => noticeBySession.get(session.id) || [],
    );
    return (
      <View key={item.id} style={{ gap: sp(3) }}>
        <View style={{ flexDirection: "row", alignItems: "center" }}>
          <Pressable
            testID={`work-item-${item.id}`}
            accessibilityRole="button"
            onPress={() => {
              onOpen(item.mainSessionId);
              if (item.sessionIds.length > 1) toggle();
            }}
            style={({ pressed }) => ({
              flex: 1,
              minWidth: 0,
              flexDirection: "row",
              alignItems: "center",
              gap: sp(8),
              paddingVertical: sp(10),
              paddingHorizontal: sp(10),
              borderRadius: rad(9),
              backgroundColor:
                current === item.id
                  ? C.sidebarSelected
                  : pressed
                    ? C.sidebarPressed
                    : "transparent",
            })}
          >
            <View
              style={{
                width: 7,
                height: 7,
                borderRadius: 4,
                backgroundColor:
                  phase === "idle" ? agents[activity.agent] : C.accent,
              }}
            />
            <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
              <Text
                numberOfLines={1}
                style={{
                  color: C.ink,
                  fontSize: 12,
                  fontWeight: current === item.id ? "600" : "500",
                }}
              >
                {item.title}
              </Text>
              <Text numberOfLines={1} style={{ color: C.muted, fontSize: 10 }}>
                {labels[phaseLabelKey[phase]]}
                {item.sessionIds.length > 1
                  ? ` · ${t("ui-app.work.sessionCount", { count: item.sessionIds.length })}`
                  : ""}
              </Text>
            </View>
            <SessionMark items={notices} />
            {waiting ? (
              <Text
                style={{ color: C.orange, fontSize: 10, fontWeight: "600" }}
              >
                ! {waiting}
              </Text>
            ) : null}
          </Pressable>
          {item.sessionIds.length > 1 ? (
            <Pressable
              testID={`work-item-toggle-${item.id}`}
              accessibilityRole="button"
              accessibilityLabel={t(
                open ? "ui-app.work.collapse" : "ui-app.work.expand",
              )}
              onPress={toggle}
              style={{
                width: 32,
                minHeight: 40,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Text style={{ color: C.muted }}>{open ? "▾" : "▸"}</Text>
            </Pressable>
          ) : null}
        </View>
        {open && item.sessionIds.length > 1 ? (
          <View
            style={{
              marginLeft: sp(14),
              borderLeftWidth: 1,
              borderColor: C.line,
              paddingLeft: sp(7),
              gap: sp(2),
            }}
          >
            {members.map(({ session, role }) => (
              <Pressable
                key={session.id}
                testID={`work-item-session-${session.id}`}
                accessibilityRole="button"
                onPress={() => onOpen(session.id)}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: sp(7),
                  paddingVertical: sp(7),
                  paddingHorizontal: sp(8),
                  borderRadius: rad(7),
                  backgroundColor:
                    selected === session.id
                      ? C.soft
                      : pressed
                        ? C.sidebarPressed
                        : "transparent",
                })}
              >
                <View
                  style={{
                    width: 5,
                    height: 5,
                    borderRadius: 3,
                    backgroundColor: agents[session.agent],
                  }}
                />
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text
                    numberOfLines={1}
                    style={{ color: C.ink, fontSize: 11 }}
                  >
                    {session.title}
                  </Text>
                  <Text
                    numberOfLines={1}
                    style={{
                      color: role === "reviewer" ? C.accent : C.muted,
                      fontSize: 9,
                    }}
                  >
                    {t(`ui-app.work.role.${role}`)} · {labels[session.agent]}
                  </Text>
                </View>
                {session.status === "waiting" ? (
                  <Text style={{ color: C.orange, fontSize: 10 }}>!</Text>
                ) : null}
              </Pressable>
            ))}
          </View>
        ) : null}
      </View>
    );
  };

  const allGroups = projectGroups(groups, workspaces);
  const projectActions = ["copy", "rename", "edit", "remove"] as const;
  return (
    <View style={{ gap: sp(12) }}>
      {allGroups.map((group) => {
        const workspace = workspaces.find(
          (item) => item.id === group.workspaceId,
        );
        if (!workspace) return null;
        const collapsed = collapsedProjects.has(workspace.id);
        return (
          <View key={group.workspaceId} style={{ gap: sp(4) }}>
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                paddingLeft: sp(8),
              }}
            >
              <Pressable
                testID={`project-toggle-${workspace.id}`}
                accessibilityRole="button"
                accessibilityLabel={t(
                  collapsed
                    ? "ui-app.work.projectExpand"
                    : "ui-app.work.projectCollapse",
                )}
                onPress={() =>
                  setCollapsedProjects((old) => {
                    const next = new Set(old);
                    if (next.has(workspace.id)) next.delete(workspace.id);
                    else next.add(workspace.id);
                    return next;
                  })
                }
                style={{
                  flex: 1,
                  minWidth: 0,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: sp(7),
                  minHeight: 38,
                }}
              >
                <Text style={{ color: C.muted, fontSize: 10 }}>
                  {collapsed ? "▸" : "▾"}
                </Text>
                <Text
                  numberOfLines={1}
                  style={{
                    color: C.ink,
                    fontSize: 12,
                    fontWeight: "600",
                    flex: 1,
                  }}
                >
                  {shownName("workspace", workspace, t)}
                </Text>
              </Pressable>
              {onNewSession ? (
                <Pressable
                  testID={`project-new-${workspace.id}`}
                  accessibilityRole="button"
                  accessibilityLabel={t("ui-app.work.newHere")}
                  onPress={() => onNewSession(workspace.id)}
                  style={{
                    width: 32,
                    minHeight: 36,
                    alignItems: "center",
                    justifyContent: "center",
                    borderRadius: rad(7),
                    backgroundColor: "transparent",
                  }}
                >
                  <Text style={{ color: C.accent, fontSize: 14 }}>+</Text>
                </Pressable>
              ) : null}
              {onProjectAction ? (
                <Pressable
                  testID={`project-menu-${workspace.id}`}
                  accessibilityRole="button"
                  accessibilityLabel={t("ui-app.work.projectMenu")}
                  onPress={() =>
                    setProjectMenu(
                      projectMenu === workspace.id ? null : workspace.id,
                    )
                  }
                  style={{
                    width: 32,
                    minHeight: 36,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <Text style={{ color: C.muted, fontSize: 15 }}>⋯</Text>
                </Pressable>
              ) : null}
            </View>
            {!collapsed && !workspace.labelDefault ? (
              <Text
                numberOfLines={1}
                style={{
                  color: C.faint,
                  fontSize: 9,
                  paddingHorizontal: sp(10),
                }}
              >
                {workspace.path}
              </Text>
            ) : null}
            {projectMenu === workspace.id && onProjectAction ? (
              <View
                style={{
                  marginHorizontal: sp(8),
                  padding: sp(6),
                  borderRadius: rad(9),
                  borderWidth: 1,
                  borderColor: C.line,
                  backgroundColor: C.paper,
                }}
              >
                {projectActions.map((action) => (
                  <Pressable
                    key={action}
                    testID={`project-${action}-${workspace.id}`}
                    accessibilityRole="button"
                    onPress={() => {
                      setProjectMenu(null);
                      onProjectAction(action, workspace);
                    }}
                    style={{
                      paddingVertical: sp(9),
                      paddingHorizontal: sp(10),
                      borderRadius: rad(6),
                    }}
                  >
                    <Text
                      style={{
                        color: action === "remove" ? C.red : C.ink,
                        fontSize: 12,
                      }}
                    >
                      {t(`ui-app.work.project.${action}`)}
                    </Text>
                  </Pressable>
                ))}
              </View>
            ) : null}
            {!collapsed ? group.items.map(itemView) : null}
          </View>
        );
      })}
      {onAddProject ? (
        <Pressable
          testID="project-add"
          accessibilityRole="button"
          onPress={onAddProject}
          style={{
            marginHorizontal: sp(8),
            marginTop: sp(4),
            minHeight: 40,
            alignItems: "center",
            justifyContent: "center",
            borderWidth: 1,
            borderColor: C.line,
            borderStyle: "dashed",
            borderRadius: rad(9),
          }}
        >
          <Text style={{ color: C.accent, fontSize: 12 }}>
            {t("ui-app.work.addProject")}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}
