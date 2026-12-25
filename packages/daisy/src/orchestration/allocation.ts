import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { supportsOrchestration } from "../../../contracts/src/orchestration-capabilities.ts";
import type { Session } from "../../../contracts/src/session.ts";
import type { OrchestrationTask } from "../../../contracts/src/api/orchestration.ts";
import {
  PERMISSION_POLICIES,
  type PermissionPolicy,
} from "../../../contracts/src/permission-policy.ts";
import { nodeCapabilities } from "../sessions/features.ts";
import type { Store } from "../store/index.ts";

export const NODE_SLOTS = 6;
export const RETAINED_WORKERS = 12;
const IDLE_AGE = 7 * 24 * 60 * 60 * 1000;

export function workerPolicy(main: Session, role?: PermissionPolicy | null) {
  const policy = main.settings?.permissionPolicy || "auto";
  return role &&
    PERMISSION_POLICIES.indexOf(role) < PERMISSION_POLICIES.indexOf(policy)
    ? role
    : policy;
}

export const jsonList = (raw: string | null | undefined): string[] => {
  try {
    const v = JSON.parse(raw || "[]");
    return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
};

export function resourceKey(raw: string) {
  const name = raw.trim();
  if (!name) return null;
  if (/^workspace$/i.test(name)) return "workspace";
  if (/^(?:read:)?snapshot:\s*$/i.test(name)) return null;
  if (/^(?:read:)?snapshot:/i.test(name))
    return name.replace(/^(?:read:)?snapshot:/i, (prefix) =>
      prefix.toLowerCase(),
    );
  if (!/^path:/i.test(name)) return name;
  const path = name.slice(5).trim().replaceAll("\\", "/");
  if (!path || /^(?:\/|[a-z]:)/i.test(path) || path.split("/").includes(".."))
    return null;
  const parts = path.split("/").filter((p) => p && p !== ".");
  return parts.length ? "path:" + parts.join("/") : "workspace";
}

// Unknown or malformed legacy claims fail closed. Only a fixed snapshot can explicitly claim a read lock.
export function resourceClaims(raw: string) {
  const claims = jsonList(raw).map((r) => {
    const key = resourceKey(r) || "workspace";
    return key.startsWith("path:") ? key.toLowerCase() : key;
  });
  return claims.length ? claims : ["workspace"];
}

export function outputClaims(paths: string[]) {
  return paths.map((p) =>
    (resourceKey("path:" + p) ?? "workspace").toLowerCase(),
  );
}

// Declaring a publishable output also declares the write. In particular a
// repair cannot bypass a downstream reader by claiming only an unrelated GPU.
export function writeClaims(task: any) {
  return [
    ...resourceClaims(task.resources),
    ...outputClaims(jsonList(task.review_outputs)),
    ...outputClaims(
      task.dependency_gate
        ? (JSON.parse(task.dependency_gate).writes ?? [])
        : [],
    ),
  ];
}

// Starting a new attempt invalidates the previous handoff, but the repair
// can still modify those files. Retain their claims independently of the
// publication until the worker and any background writes have stopped.
export function holdRepairWrites(s: Store, task: any) {
  if (!jsonList(task.review_outputs).length) return;
  s.run(
    `UPDATE orchestration_tasks SET dependency_gate=json_set(
    coalesce(dependency_gate,'{"ids":[],"resources":[],"unreviewed":[]}'),'$.writes',json(review_outputs)
  ) WHERE id=?`,
    task.id,
  );
}

export function activeClaims(s: Store, workspaceId: string, except = "") {
  return s.all(
    `SELECT t.run_id,t.title,t.resources,t.review_outputs,t.dependency_gate, EXISTS(SELECT 1 FROM orchestration_reviews v
     WHERE v.task_id=t.id AND v.status IN ('planning','checking','verdict') AND v.digest IS NOT NULL
     AND (t.review_policy='classic' OR (t.review_requirement='report' AND v.manifest='[]'))) frozen
    FROM orchestration_tasks t JOIN orchestration_runs r ON r.id=t.run_id
    WHERE r.workspace_id=? AND t.id<>? AND (t.status IN ('running','ready','reviewing') OR (t.status='queued' AND t.dependency_gate IS NOT NULL) OR EXISTS(
      SELECT 1 FROM orchestration_assignments a WHERE a.task_id=t.id AND a.status IN ('queued','running')) OR EXISTS(
      SELECT 1 FROM orchestration_assignments a JOIN jobs j ON j.id=a.job_id
      WHERE a.task_id=t.id AND j.status IN ('pending','queued','running','appended')))`,
    workspaceId,
    except,
  );
}

export function overlaps(left: string[], right: string[]) {
  return left.some((a) =>
    right.some((b) => {
      if (a === "workspace" || b === "workspace") return true;
      const readA = a.startsWith("read:snapshot:");
      const readB = b.startsWith("read:snapshot:");
      if (readA && readB) return false;
      if (readA || readB)
        return (readA ? a.slice(5) : a) === (readB ? b.slice(5) : b);
      return (
        a === b ||
        (a.startsWith("path:") &&
          b.startsWith("path:") &&
          (a.startsWith(b + "/") || b.startsWith(a + "/")))
      );
    }),
  );
}

export function workerBusy(s: Store, session: string) {
  return !!s.one(
    `SELECT 1 FROM jobs WHERE session_id=? AND status IN ('pending','queued','running','appended')
     UNION ALL SELECT 1 FROM orchestration_assignments WHERE actor_session=? AND status IN ('queued','running')
     UNION ALL SELECT 1 FROM live_sessions WHERE session_id=? AND (json_extract(data,'$.busy')=1 OR json_array_length(json_extract(data,'$.pending'))>0) LIMIT 1`,
    session,
    session,
    session,
  );
}

// A worktree is a routing constraint only. Never create paths, inspect another
// machine's filesystem, or treat a path as proof of isolated execution.
function checkedTree(root: string, requested: string) {
  try {
    const path = resolve(root, requested);
    const inside = (base: string, target: string) => {
      const rel = relative(base, target);
      return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
    };
    if (!inside(root, path)) return null;
    const real = realpathSync(path);
    return inside(realpathSync(root), real) && statSync(real).isDirectory()
      ? real
      : null;
  } catch {
    return null;
  }
}

export type WorkerPlan = {
  name: string;
  instructions: string;
  responsibilities: string;
  capabilities: string[];
  worktreePath?: string;
  workspaceMode: NonNullable<Session["workspaceMode"]>;
  settings?: Session["settings"];
};

export function workerWorkspaceMode(main: Session, capabilities: string[]) {
  if (
    !capabilities.some((c) => ["read", "read-only"].includes(c.toLowerCase()))
  )
    return main.workspaceMode || "shared";
  return ["isolated", "snapshot"].includes(main.workspaceMode || "")
    ? "snapshot"
    : "read-only";
}

type Choice =
  | { worker: { name: string; session_id: string } }
  | { prepare: WorkerPlan }
  | { wait: string; detail?: string; decision?: boolean };

export function chooseWorker(
  s: Store,
  main: Session,
  task: OrchestrationTask,
): Choice {
  const required = jsonList(task.required_capabilities);
  const profile = s.one(
    "SELECT data FROM profiles WHERE id=? AND owner_id=? AND node_id=?",
    task.profile_id,
    main.ownerId,
    main.nodeId,
  );
  const config = profile && JSON.parse(profile.data);
  if (
    !config ||
    config.internal ||
    config.kind === "orchestration-reviewer" ||
    config.agent !== task.agent ||
    !supportsOrchestration(task.agent, "worker")
  )
    return { wait: "profile", decision: true };
  const workspace = s.one(
    `SELECT w.path,n.kind FROM workspaces w JOIN nodes n ON n.id=w.node_id
       WHERE w.id=? AND n.id=? AND NOT n.revoked_at`,
    main.workspaceId,
    main.nodeId,
  );
  if (!workspace) return { wait: "tools", decision: true };
  const tree = task.worktree_path;
  const localTree =
    tree &&
    workspace.kind === "local" &&
    checkedTree(workspace.path, tree);
  if (tree && !localTree) return { wait: "worktree", decision: true };
  const caps = nodeCapabilities(s, main.nodeId);
  const mode = workerWorkspaceMode(main, required);
  const restricted = mode === "read-only" || mode === "snapshot";
  if (
    (caps[task.agent]?.installed === false && !caps[task.agent]?.failed) ||
    (restricted &&
      !(caps.workspaceAccess?.version >= 2 && caps.workspaceAccess.readOnly)) ||
    (required.length &&
      (!caps[task.agent]?.installed || !(caps.daisyTools?.version >= 1)))
  )
    return { wait: "tools", decision: true };
  const workers = s.all(
    `SELECT * FROM orchestration_workers WHERE run_id=? AND agent=? AND profile_id=?
       AND retired_at IS NULL ORDER BY CASE WHEN name=? THEN 0 ELSE 1 END,updated,created,name`,
    task.run_id,
    task.agent,
    task.profile_id,
    task.preferred_worker || "",
  );
  const pinned = task.required_worker;
  const original = task.attempt > 0 && !pinned ? task.worker_session : null;
  if (task.attempt > 0 && !pinned && !original)
    return { wait: "original_unavailable", decision: true };
  if (
    original &&
    !required.length &&
    !tree &&
    !s.one("SELECT 1 FROM orchestration_workers WHERE session_id=?", original)
  )
    workers.push({
      name: task.worker_name || "legacy-" + task.id.slice(0, 8),
      session_id: original,
    });
  const target = pinned || original;
  const custom = required.filter(
    (c) => !["general", "read", "read-only"].includes(c.toLowerCase()),
  );
  const sourceId =
    task.worker_session ||
    workers.find((w) => w.name === task.preferred_worker)?.session_id;
  const source = sourceId ? s.session(sourceId)?.settings : undefined;
  const sameModel = (settings: Session["settings"]) =>
    (settings?.model || config.model) === (source?.model || config.model) &&
    (!source ||
      workerPolicy(main, settings?.permissionPolicy) ===
        workerPolicy(main, source.permissionPolicy)) &&
    (settings?.serviceTier || config.serviceTier) ===
      (source?.serviceTier || config.serviceTier);
  const compatible = workers.filter((w) => {
    if (
      (pinned && w.name !== pinned) ||
      (original && w.session_id !== original)
    )
      return false;
    const session = s.session(w.session_id);
    if (
      !session ||
      session.archived ||
      session.deleting ||
      session.nodeId !== main.nodeId ||
      session.ownerId !== main.ownerId ||
      session.workspaceId !== main.workspaceId ||
      session.agent !== task.agent ||
      session.profileId !== task.profile_id ||
      (session.workspaceMode || "shared") !== mode ||
      session.orchestration?.role !== "worker" ||
      session.orchestration.runId !== task.run_id
    )
      return false;
    if (!sameModel(session.settings)) return false;
    if (
      w.worktree_path &&
      (!localTree || checkedTree(workspace.path, w.worktree_path) !== localTree)
    )
      return false;
    return custom.every((c) => jsonList(w.capabilities).includes(c));
  });
  const idle = compatible.find(
    (w) => (!tree || w.worktree_path) && !workerBusy(s, w.session_id),
  );
  if (idle) return { worker: idle };
  if (target)
    return compatible.some((w) => !tree || w.worktree_path)
      ? { wait: "original_busy" }
      : { wait: "original_unavailable", decision: true };

  // Optional domain skills come exclusively from a registered role, never from the request.
  const template =
    custom.length || compatible[0]?.name === task.preferred_worker
      ? compatible[0]
      : undefined;
  if (custom.length && !template)
    return { wait: "capability", detail: custom.join(", "), decision: true };
  const name =
    (task.routing_mode === "new" && task.preferred_worker) ||
    "task-" + task.id.replaceAll("-", "");
  if (
    s.one(
      "SELECT 1 FROM orchestration_workers WHERE run_id=? AND name=?",
      task.run_id,
      name,
    )
  )
    return { wait: "capability", detail: name, decision: true };
  const builtins = restricted ? ["read", "read-only"] : ["general"];
  const role = template && s.session(template.session_id)?.settings;
  return {
    prepare: {
      name,
      instructions: template?.instructions || "",
      responsibilities: template?.responsibilities || "",
      capabilities: template ? jsonList(template.capabilities) : builtins,
      worktreePath: tree || undefined,
      workspaceMode: mode,
      settings: {
        model: source?.model,
        reasoningEffort: source?.reasoningEffort ?? role?.reasoningEffort,
        serviceTier: source?.serviceTier,
        permissionPolicy: workerPolicy(
          main,
          source?.permissionPolicy ?? role?.permissionPolicy,
        ),
      },
    },
  };
}

// Called only in the launch savepoint. Retirement never deletes sessions or history.
export function reserveRoster(s: Store, runId: string, preflight = false) {
  const count = s.one(
    "SELECT count(*) n FROM orchestration_workers WHERE run_id=? AND retired_at IS NULL",
    runId,
  ).n;
  if (count < RETAINED_WORKERS) return true;
  if (count > RETAINED_WORKERS) return false;
  const cutoff = Date.now() - IDLE_AGE;
  const old = s
    .all(
      `SELECT w.session_id FROM orchestration_workers w WHERE w.run_id=? AND w.auto_created=1
      AND w.retired_at IS NULL AND w.updated<?
      AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.session_id=w.session_id AND j.created>=?)
      AND NOT EXISTS (SELECT 1 FROM orchestration_messages m WHERE m.recipient_session=w.session_id AND m.read_at IS NULL AND m.kind<>'status')
      AND NOT EXISTS (SELECT 1 FROM orchestration_tasks t WHERE t.run_id=w.run_id
        AND (t.worker_session=w.session_id OR t.required_worker=w.name OR t.preferred_worker=w.name)
        AND t.status NOT IN ('approved','accepted','delivered','cancelled','superseded'))
      ORDER BY w.updated`,
      runId,
      cutoff,
      cutoff,
    )
    .find((w) => !workerBusy(s, w.session_id));
  if (!old) return false;
  if (preflight) return true;
  s.run(
    "UPDATE orchestration_workers SET retired_at=? WHERE session_id=?",
    Date.now(),
    old.session_id,
  );
  return true;
}
