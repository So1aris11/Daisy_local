import { test } from "node:test";
import assert from "node:assert/strict";
import {
  selectableProfiles,
  type Profile,
} from "../packages/contracts/src/profile.ts";
import {
  createOrchestrationRun,
  defaultRoleProfile,
  newWorkProfiles,
  resolveRoleSelection,
  roleProfileChoices,
} from "../packages/ui/src/orchestration-role-options.ts";

const profile = (id: string, agent: any, internal = false): Profile => ({
  id,
  ownerId: "owner",
  nodeId: "node",
  agent,
  label: id,
  authMode: "subscription",
  model: "",
  baseUrl: "",
  configDir: "",
  hasSecret: false,
  ...(internal ? { internal: true } : {}),
});
const profiles = [
  profile("kimi", "kimi"),
  profile("dsh", "deepseek"),
  profile("open", "opencode"),
  profile("claude", "claude"),
  profile("gpt", "codex"),
  profile("internal-review", "kimi", true),
];

test("orchestration role choices include Codex in every role and hide internal identities", () => {
  assert.deepEqual(
    roleProfileChoices(profiles, "node", "main").map((p) => p.id),
    ["kimi", "dsh", "open", "gpt"],
  );
  assert.deepEqual(
    roleProfileChoices(profiles, "node", "worker").map((p) => p.id),
    ["kimi", "dsh", "open", "gpt"],
  );
  assert.deepEqual(
    roleProfileChoices(profiles, "node", "reviewer").map((p) => p.id),
    ["kimi", "dsh", "open", "gpt"],
  );
  assert.deepEqual(roleProfileChoices(profiles, "other-node", "main"), []);
});

test("a profile hidden from new work stays available to existing sessions and identity management", () => {
  const scoped = {
    ...profile("project-worker", "opencode"),
    hiddenFromNewWork: true,
    model: "custom-flash",
  };
  const other = { ...scoped, id: "custom", hiddenFromNewWork: false };
  const entries = [scoped, ...profiles, other];
  assert.ok(selectableProfiles(entries).includes(scoped));
  assert.deepEqual(
    newWorkProfiles(entries)
      .filter((p) => p.agent === "opencode")
      .map((p) => p.id),
    ["open", "custom"],
  );
  for (const role of ["main", "worker", "reviewer"] as const) {
    const choices = roleProfileChoices(entries, "node", role);
    assert.ok(!choices.includes(scoped));
    assert.ok(choices.includes(other));
    assert.notEqual(
      defaultRoleProfile(entries, "node", role, scoped.id)?.id,
      scoped.id,
    );
  }
  assert.deepEqual(
    resolveRoleSelection(entries, "node", "gpt", scoped.id, scoped.id),
    {
      workerProfileId: "dsh",
      reviewerProfileId: "gpt",
    },
  );
});

test("role defaults prefer the current main, DSH worker and a read-only independent reviewer", () => {
  assert.equal(defaultRoleProfile(profiles, "node", "main", "dsh")?.id, "dsh");
  assert.equal(defaultRoleProfile(profiles, "node", "worker")?.id, "dsh");
  assert.equal(
    defaultRoleProfile(profiles, "node", "reviewer", "dsh")?.id,
    "dsh",
  );
  assert.equal(defaultRoleProfile(profiles, "node", "main")?.id, "kimi");
  assert.equal(defaultRoleProfile(profiles, "other-node", "worker"), undefined);
});

test("role selections keep valid choices and reset to defaults when main or node changes", () => {
  assert.deepEqual(resolveRoleSelection(profiles, "node", "kimi"), {
    workerProfileId: "dsh",
    reviewerProfileId: "kimi",
  });
  assert.deepEqual(
    resolveRoleSelection(profiles, "node", "kimi", "open", "open"),
    { workerProfileId: "open", reviewerProfileId: "open" },
  );
  assert.deepEqual(
    resolveRoleSelection(profiles, "node", "dsh", "open", "open"),
    { workerProfileId: "open", reviewerProfileId: "open" },
  );
  assert.deepEqual(resolveRoleSelection(profiles, "node", "dsh"), {
    workerProfileId: "dsh",
    reviewerProfileId: "dsh",
  });
  assert.deepEqual(
    resolveRoleSelection(
      profiles,
      "node",
      "kimi",
      "missing",
      "internal-review",
    ),
    { workerProfileId: "dsh", reviewerProfileId: "kimi" },
  );
  assert.deepEqual(resolveRoleSelection(profiles, "other-node", "kimi"), {
    workerProfileId: "",
    reviewerProfileId: "",
  });
});

test("single-agent creation creates no run; multi-agent creation posts both roles", async () => {
  const calls: unknown[][] = [];
  const client = {
    request: async (...args: unknown[]) => {
      calls.push(args);
      return { id: "run-1" };
    },
  };
  const roles = { workerProfileId: "dsh", reviewerProfileId: "kimi" };
  assert.equal(
    await createOrchestrationRun(client as any, "single", "main-1", roles),
    undefined,
  );
  assert.deepEqual(calls, []);
  const run = await createOrchestrationRun(
    client as any,
    "multi",
    "main-1",
    roles,
  );
  assert.equal(run?.id, "run-1");
  assert.deepEqual(calls, [
    [
      "/orchestration/runs",
      "POST",
      {
        mainSessionId: "main-1",
        reviewerProfileId: "kimi",
        workerProfileId: "dsh",
      },
    ],
  ]);
  await createOrchestrationRun(client as any, "multi", "main-2", roles, false);
  assert.deepEqual(calls[1]?.[2], {
    mainSessionId: "main-2",
    ...roles,
    reviewEnabled: false,
  });
  await createOrchestrationRun(
    client as any,
    "multi",
    "main-3",
    roles,
    true,
    "classic",
  );
  assert.deepEqual(calls[2]?.[2], {
    mainSessionId: "main-3",
    ...roles,
    reviewPolicy: "classic",
  });
  await createOrchestrationRun(
    client as any,
    "multi",
    "strict",
    roles,
    true,
    "strict",
  );
  assert.deepEqual(calls[3]?.[2], {
    mainSessionId: "strict",
    ...roles,
    reviewPolicy: "adaptive",
    reviewLevel: "L3",
    reviewMinimum: "L3",
  });
  await createOrchestrationRun(
    client as any,
    "multi",
    "off",
    roles,
    false,
    "strict",
  );
  assert.deepEqual(calls[4]?.[2], {
    mainSessionId: "off",
    ...roles,
    reviewEnabled: false,
  });
  await assert.rejects(
    () =>
      createOrchestrationRun(client as any, "multi", "main-1", {
        workerProfileId: "",
        reviewerProfileId: "kimi",
      }),
    /roles unavailable/,
  );
});
