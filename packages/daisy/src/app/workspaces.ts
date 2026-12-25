import { posix, win32 } from "node:path";
import type { FastifyInstance } from "fastify";
import { id } from "../store/index.ts";
import { LocalizedError } from "./errors.ts";
import { requestT } from "./language.ts";
import { namedFor } from "../platform/default-names.ts";
import { serve } from "./serve.ts";
import { NativeFolderPickers } from "./native-folder-picker.ts";
import { api } from "../../../contracts/src/api/index.ts";
import type { AppContext } from "./context.ts";

type PathRules = typeof posix;
/** No trailing separator, except on a root (`/`, `C:\\`). */
export function stripTrailing(P: PathRules, p: string): string {
  const root = P.parse(p).root;
  return p.length > root.length ? p.replace(/[\\/]+$/, "") : p;
}
/** `path` is `root` or inside it (Windows: case-insensitive, either separator). */
export function within(P: PathRules, root: string, path: string): boolean {
  if (!P.isAbsolute(root)) return false;
  const r = P.relative(P.normalize(root), path);
  return (
    r === "" || (r !== ".." && !r.startsWith(".." + P.sep) && !P.isAbsolute(r))
  );
}

/**
 * What a person picks from (nodes, workspaces, identities) and adding a
 * local workspace (P1-00: moved from app.ts). Local-only: workspaces are
 * directories on this machine's nodes.
 */
export function registerWorkspaceRoutes(
  app: FastifyInstance,
  ctx: AppContext,
): void {
  const {
    store,
    lifecycle,
    user,
    canUseNode,
    nodeView,
    usableNode,
    profileView,
  } = ctx;
  const W = api.workspaces;
  const pickers = new NativeFolderPickers();
  app.addHook("onClose", async () => pickers.close());
  const localOnly = (req: any) => {
    const principal = req.daisyPrincipal;
    if (
      principal?.face !== "local" ||
      !["web", "cli"].includes(principal.channel)
    )
      throw new LocalizedError(
        403,
        "native_picker_local_only",
        "server-app.workspace.nativePickerLocalOnly",
      );
  };
  const checkedPath = (req: any, n: any, raw: string) => {
    // Manual registration: an absolute, normalised path inside the roots the
    // node reported. (The folder picker's ensure flow resolves real paths on
    // the node; the runner re-checks realpath + allowedRoots on every run.)
    // P5-05: the node is this machine — its own path rules (Windows: C:\…).
    const P = process.platform === "win32" ? win32 : posix;
    if (!P.isAbsolute(raw) || /[\x00-\x1f\x7f]/.test(raw))
      throw new LocalizedError(
        400,
        "workspace_path_invalid",
        "server-app.workspace.notAbsolute",
      );
    const path = stripTrailing(P, P.normalize(raw));
    const roots: unknown = JSON.parse(n.capabilities || "{}").filesystem?.roots;
    if (
      Array.isArray(roots) &&
      roots.length &&
      !roots.some((r) => typeof r === "string" && within(P, r, path))
    )
      throw new LocalizedError(
        400,
        "workspace_outside_roots",
        "server-app.workspace.outsideRoots",
        {
          roots: roots.join(requestT(req)("server.list.separator")),
        },
      );
    return path;
  };
  serve(app, W.catalog, async (req) => {
    const u = user(req),
      nodes = store.all("SELECT * FROM nodes").filter((n) => canUseNode(u, n)),
      ids = new Set(nodes.map((n) => n.id)),
      // P6-28: Daisy's own names in the request's language.
      t = requestT(req);
    return {
      // The control plane's release, for the node table's version column.
      release: lifecycle.release,
      canToggleReview: req.daisyPrincipal?.kind === "owner",
      nodes: nodes.map((n) => nodeView(n, t)),
      workspaces: store
        .all("SELECT * FROM workspaces WHERE hidden_at IS NULL")
        .filter((w) => ids.has(w.node_id))
        .map((w) => ({
          id: w.id,
          nodeId: w.node_id,
          ...namedFor("workspace", w.label, t),
          path: w.path,
          kind: "local" as const,
        })),
      profiles: store
        .all("SELECT * FROM profiles WHERE owner_id=?", u.id)
        .map((r) => profileView(r, t)),
    };
  });
  serve(app, W.add, async (req) => {
    const u = user(req);
    const b = W.add.body.parse(req.body);
    const n = usableNode(u, b.nodeId);
    if (!b.path?.trim())
      throw new LocalizedError(
        400,
        "workspace_path_invalid",
        "server-app.workspace.notAbsolute",
      );
    const path = checkedPath(req, n, b.path);
    const hidden = store.one(
      "SELECT * FROM workspaces WHERE node_id=? AND path=? AND hidden_at IS NOT NULL ORDER BY rowid LIMIT 1",
      b.nodeId,
      path,
    );
    if (hidden) {
      store.run(
        "UPDATE workspaces SET label=?,hidden_at=NULL WHERE id=?",
        b.label,
        hidden.id,
      );
      return {
        id: hidden.id,
        nodeId: hidden.node_id,
        label: b.label,
        path: hidden.path,
        kind: "local" as const,
      };
    }
    const wid = id();
    store.run(
      "INSERT INTO workspaces(id,node_id,label,path) VALUES(?,?,?,?)",
      wid,
      b.nodeId,
      b.label,
      path,
    );
    return { id: wid, nodeId: b.nodeId, label: b.label, path, kind: "local" as const };
  });
  serve(app, W.nativePickerStart, async (req) => {
    localOnly(req);
    try {
      return pickers.start(
        requestT(req)("server-app.workspace.nativePickerDescription"),
      );
    } catch {
      throw new LocalizedError(
        409,
        "native_picker_unsupported",
        "server-app.workspace.nativePickerUnsupported",
      );
    }
  });
  serve(app, W.nativePickerResult, async (req) => {
    localOnly(req);
    const result = pickers.get((req.params as any).id);
    if (!result)
      throw new LocalizedError(
        404,
        "native_picker_not_found",
        "server-app.workspace.nativePickerNotFound",
      );
    return result;
  });
  serve(app, W.update, async (req) => {
    const u = user(req),
      pid = (req.params as any).id;
    const row = store.one("SELECT * FROM workspaces WHERE id=?", pid);
    if (!row)
      throw new LocalizedError(
        404,
        "workspace_not_found",
        "server-app.workspace.notFound",
      );
    const n = usableNode(u, row.node_id);
    const b = W.update.body.parse(req.body);
    const label = b.label === undefined ? row.label : b.label;
    const path = b.path === undefined ? row.path : checkedPath(req, n, b.path);
    store.run(
      "UPDATE workspaces SET label=?,path=? WHERE id=?",
      label,
      path,
      pid,
    );
    return {
      id: pid,
      nodeId: row.node_id,
      label,
      path,
      kind: "local" as const,
    };
  });
  serve(app, W.remove, async (req) => {
    const u = user(req),
      pid = (req.params as any).id;
    const row = store.one("SELECT * FROM workspaces WHERE id=?", pid);
    if (!row)
      throw new LocalizedError(
        404,
        "workspace_not_found",
        "server-app.workspace.notFound",
      );
    usableNode(u, row.node_id);
    store.run("UPDATE workspaces SET hidden_at=? WHERE id=?", Date.now(), pid);
    return { ok: true };
  });
}
