import { test } from "node:test";
import assert from "node:assert/strict";
import {
  PERMISSION_POLICIES,
  permissionPolicyOf,
  permissionPolicyTarget,
  type PermissionPolicy,
  type PermissionPolicyTarget,
} from "../packages/contracts/src/permission-policy.ts";

const AGENTS = ["claude", "codex", "kimi", "deepseek"] as const;
type Agent = (typeof AGENTS)[number];

const TARGETS: Record<
  Agent,
  Record<PermissionPolicy, PermissionPolicyTarget>
> = {
  claude: {
    ask: { permissionMode: "manual" },
    auto: { permissionMode: "auto" },
    bypass: { permissionMode: "bypassPermissions" },
  },
  codex: {
    ask: { permissionMode: "on-request", sandboxMode: "workspace-write" },
    auto: { permissionMode: "auto", sandboxMode: "workspace-write" },
    bypass: { permissionMode: "never", sandboxMode: "danger-full-access" },
  },
  kimi: {
    ask: { permissionMode: "default" },
    auto: { permissionMode: "auto" },
    bypass: { permissionMode: "yolo" },
  },
  deepseek: {
    ask: { permissionMode: "workspace-write" },
    auto: { permissionMode: "auto" },
    bypass: { permissionMode: "danger-full-access" },
  },
};

test("PERMISSION_POLICIES: the three policies in order", () => {
  assert.deepEqual(PERMISSION_POLICIES, ["ask", "auto", "bypass"]);
});

test("permissionPolicyTarget: every agent's three policies map to its native modes", () => {
  for (const agent of AGENTS)
    for (const policy of PERMISSION_POLICIES)
      assert.deepEqual(
        permissionPolicyTarget(agent, policy),
        TARGETS[agent][policy],
        `${agent} ${policy}`,
      );
});

test("permissionPolicyOf: every target maps back to its policy", () => {
  for (const agent of AGENTS)
    for (const policy of PERMISSION_POLICIES) {
      const target = permissionPolicyTarget(agent, policy)!;
      assert.equal(
        permissionPolicyOf(agent, target.permissionMode, target.sandboxMode),
        policy,
        `${agent} ${policy}`,
      );
    }
});

test("permissionPolicyOf: Codex never is bypass whatever the sandbox", () => {
  for (const sandboxMode of [
    undefined,
    "",
    "read-only",
    "workspace-write",
    "danger-full-access",
    "not-a-sandbox",
  ])
    assert.equal(
      permissionPolicyOf("codex", "never", sandboxMode),
      "bypass",
      String(sandboxMode),
    );
});

test("permissionPolicyTarget: unknown agents and unknown policies are null", () => {
  for (const agent of ["", "dsh", "unknown", "Claude"])
    for (const policy of PERMISSION_POLICIES)
      assert.equal(permissionPolicyTarget(agent, policy), null, agent);
  assert.equal(
    permissionPolicyTarget("claude", "yolo" as PermissionPolicy),
    null,
  );
});

test("permissionPolicyOf: unknown agents are null", () => {
  for (const agent of ["", "dsh", "unknown", "Claude"]) {
    assert.equal(permissionPolicyOf(agent, "manual"), null, agent);
    assert.equal(permissionPolicyOf(agent, "auto"), null, agent);
    assert.equal(permissionPolicyOf(agent, "workspace-write"), null, agent);
  }
});

test("permissionPolicyOf: unset and unknown permission modes are null", () => {
  const cases: [string, string | undefined][] = [
    ["claude", undefined],
    ["claude", ""],
    ["claude", "default"],
    ["codex", undefined],
    ["codex", ""],
    ["codex", "untrusted"],
    ["codex", "bypass"],
    ["kimi", undefined],
    ["kimi", ""],
    ["kimi", "plan"],
    ["deepseek", undefined],
    ["deepseek", ""],
    ["deepseek", "read-only"],
  ];
  for (const [agent, mode] of cases)
    assert.equal(
      permissionPolicyOf(agent, mode),
      null,
      `${agent} ${String(mode)}`,
    );
});
