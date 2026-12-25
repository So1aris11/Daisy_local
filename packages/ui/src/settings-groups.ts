/**
 * R2: the settings page's groups, in order (settings.tsx renders them;
 * ADR-162 says what is in each). Each group's
 * title and summary are `ui-settings.group.<id>.title` / `.summary`.
 * `danger`: drawn last and marked — what interrupts running work or
 * cannot be undone.
 */
export const SETTINGS_GROUPS = [
  { id: "ai", danger: false },
  { id: "language", danger: false },
  { id: "security", danger: false },
  { id: "machine", danger: false },
  { id: "advanced", danger: false },
  { id: "danger", danger: true },
] as const satisfies readonly { id: string; danger: boolean }[];

export type SettingsGroupId = (typeof SETTINGS_GROUPS)[number]["id"];
