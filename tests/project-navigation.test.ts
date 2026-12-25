import { test } from "node:test";
import assert from "node:assert/strict";
import type { Workspace } from "@daisy-ai/contracts";
import { projectGroups } from "../packages/ui/src/work-items.ts";

const workspace = (id: string, label = id): Workspace => ({
  id,
  nodeId: "node",
  label,
  path: `/projects/${id}`,
});

test("project navigation keeps an empty visible project", () => {
  assert.deepEqual(projectGroups([], [workspace("empty")]), [
    { workspaceId: "empty", items: [] },
  ]);
});

test("project navigation does not repeat a project that already has work", () => {
  const groups = [
    {
      workspaceId: "busy",
      items: [
        {
          id: "session:one",
          workspaceId: "busy",
          title: "One",
          mainSessionId: "one",
          sessionIds: ["one"],
        },
      ],
    },
  ];
  const result = projectGroups(groups, [workspace("busy"), workspace("empty")]);
  assert.deepEqual(
    result.map((group) => group.workspaceId),
    ["busy", "empty"],
  );
  assert.equal(
    result.filter((group) => group.workspaceId === "busy").length,
    1,
  );
});
