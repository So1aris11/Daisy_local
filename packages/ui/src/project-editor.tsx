import React, { useState } from "react";
import { View } from "react-native";
import type { Catalog, Workspace } from "@daisy-ai/contracts";
import { shownName } from "@daisy-ai/contracts";
import type { DaisyClient } from "@daisy-ai/client";
import { Button, ErrorBox, Field, Text } from "./primitives";
import { Dialog } from "./index";
import { WorkspacePicker } from "./workspace";
import { useT } from "./i18n";
import { useDaisyTheme } from "./theme";

export type ProjectEditorMode = "add" | "rename" | "edit";

export function ProjectEditor({
  client,
  catalog,
  mode,
  workspace,
  onClose,
  onSaved,
  onError,
}: {
  client: DaisyClient;
  catalog: Catalog;
  mode: ProjectEditorMode;
  workspace?: Workspace;
  onClose: () => void;
  onSaved: () => Promise<void>;
  onError?: (message: string) => void;
}) {
  const t = useT();
  const { C, s } = useDaisyTheme();
  const node = catalog.nodes.find((item) => item.online) || catalog.nodes[0];
  const home =
    ((node?.capabilities?.filesystem as any)?.home as string | undefined) || "";
  const [label, setLabel] = useState(
    workspace ? shownName("workspace", workspace, t) : "",
  );
  const [path, setPath] = useState(workspace?.path || home);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const recent = catalog.workspaces.filter(
    (item) => !node || item.nodeId === node.id,
  );
  const save = async () => {
    setBusy(true);
    setError("");
    try {
      if (mode === "add") {
        if (!node) throw Error(t("ui-app.project.noNode"));
        if (!path.trim()) throw Error(t("ui-app.project.pathRequired"));
        const made = await client.ensureWorkspace(node.id, path.trim());
        if (label.trim())
          await client.request(
            `/workspaces/${encodeURIComponent(made.id)}`,
            "PATCH",
            { label: label.trim() },
          );
      } else {
        if (!workspace) return;
        if (!label.trim()) throw Error(t("ui-app.project.nameRequired"));
        if (mode === "edit" && !path.trim())
          throw Error(t("ui-app.project.pathRequired"));
        await client.request(
          `/workspaces/${encodeURIComponent(workspace.id)}`,
          "PATCH",
          mode === "rename"
            ? { label: label.trim() }
            : { label: label.trim(), path: path.trim() },
        );
      }
      await onSaved();
    } catch (e) {
      const message = (e as Error).message;
      setError(message);
      onError?.(message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      title={
        mode === "add"
          ? t("ui-app.project.addTitle")
          : mode === "rename"
            ? t("ui-app.project.renameTitle")
            : t("ui-app.work.project.edit")
      }
      onClose={onClose}
    >
      <Field
        label={
          mode === "add"
            ? t("ui-app.project.labelOptional")
            : t("ui-app.project.label")
        }
        value={label}
        onChange={setLabel}
        placeholder={t("ui-app.project.labelPlaceholder")}
        testID="project-label"
      />
      {mode === "rename" ? null : (
        <WorkspacePicker
          client={client}
          nodeId={node?.id || ""}
          nodeLabel={node ? shownName("node", node, t) : ""}
          path={path}
          onChange={setPath}
          recent={recent}
          disabled={busy}
        />
      )}
      {workspace ? (
        <Text style={{ color: C.muted, fontSize: 12 }}>
          {shownName("workspace", workspace, t)}
        </Text>
      ) : null}
      <ErrorBox text={error} />
      <View style={[s.row, { justifyContent: "flex-end" }]}>
        <Button variant="ghost" onPress={onClose}>
          {t("ui-app.project.cancel")}
        </Button>
        <Button
          busy={busy}
          disabled={mode === "add" ? !node || !path.trim() : !label.trim()}
          onPress={() => void save()}
          testID="project-save"
        >
          {mode === "add"
            ? t("ui-app.project.addTitle")
            : t("ui-app.project.save")}
        </Button>
      </View>
    </Dialog>
  );
}

export function ProjectRemoveDialog({
  client,
  workspace,
  onClose,
  onRemoved,
  onError,
}: {
  client: DaisyClient;
  workspace: Workspace;
  onClose: () => void;
  onRemoved: () => Promise<void>;
  onError?: (message: string) => void;
}) {
  const t = useT();
  const { C, s } = useDaisyTheme();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const remove = async () => {
    setBusy(true);
    setError("");
    try {
      await client.request(
        `/workspaces/${encodeURIComponent(workspace.id)}`,
        "DELETE",
      );
      await onRemoved();
    } catch (e) {
      const message = (e as Error).message;
      setError(message);
      onError?.(message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog title={t("ui-app.project.removeTitle")} onClose={onClose}>
      <Text style={{ color: C.ink }}>
        {shownName("workspace", workspace, t)}
      </Text>
      <Text style={{ color: C.muted, fontSize: 12 }}>
        {t("ui-app.project.removeBody")}
      </Text>
      <ErrorBox text={error} />
      <View style={[s.row, { justifyContent: "flex-end" }]}>
        <Button variant="ghost" onPress={onClose}>
          {t("ui-app.project.cancel")}
        </Button>
        <Button
          busy={busy}
          onPress={() => void remove()}
          testID="project-remove"
        >
          {t("ui-app.project.removeAction")}
        </Button>
      </View>
    </Dialog>
  );
}
