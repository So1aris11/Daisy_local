export const PERMISSION_POLICIES = ["ask", "auto", "bypass"] as const;

export type PermissionPolicy = (typeof PERMISSION_POLICIES)[number];

export interface PermissionPolicyTarget {
  permissionMode: string;
  sandboxMode?: "read-only" | "workspace-write" | "danger-full-access";
}

const TARGETS: Record<
  string,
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

const MODES: Record<string, Record<string, PermissionPolicy>> = {
  claude: { manual: "ask", auto: "auto", bypassPermissions: "bypass" },
  codex: { "on-request": "ask", auto: "auto", never: "bypass" },
  kimi: { default: "ask", auto: "auto", yolo: "bypass" },
  deepseek: {
    "workspace-write": "ask",
    auto: "auto",
    "danger-full-access": "bypass",
  },
};

export function permissionPolicyTarget(
  agent: string,
  policy: PermissionPolicy,
): PermissionPolicyTarget | null {
  const targets = Object.hasOwn(TARGETS, agent) ? TARGETS[agent] : undefined;
  return targets?.[policy] ?? null;
}

export function permissionPolicyOf(
  agent: string,
  permissionMode: string | undefined,
  sandboxMode?: string,
): PermissionPolicy | null {
  if (!permissionMode) return null;
  const modes = Object.hasOwn(MODES, agent) ? MODES[agent] : undefined;
  if (!modes || !Object.hasOwn(modes, permissionMode)) return null;
  return modes[permissionMode];
}
