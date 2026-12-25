import { createDaisyTheme, type DaisyTheme } from "./theme";

export const THEME_PRESETS = ["daylight", "black-orange"] as const;
export type ThemePreset = (typeof THEME_PRESETS)[number];

const BLACK_ORANGE: DaisyTheme["colors"] = {
  bg: "#0d0f10",
  paper: "#141617",
  ink: "#f2ede7",
  muted: "#a59a8f",
  faint: "#756c64",
  line: "#34302c",
  lineStrong: "#4a3a2d",
  accent: "#f28c38",
  onAccent: "#1a1c1d",
  soft: "#3a2a1c",
  focusRing: "#f5a65b",
  blue: "#82aaff",
  green: "#f5a65b",
  neutral: "#a59a8f",
  red: "#ff7b72",
  redSoft: "#3b2020",
  orange: "#f5a65b",
  orangeSoft: "#342416",
  orangeLine: "#6b4930",
  sidebar: "#141617",
  sidebarPressed: "#2a241f",
  sidebarSelected: "#242322",
  avatar: "#3a2a1c",
  overlay: "#000000b3",
  userBubble: "#2a2521",
  surfaceAlt: "#1c1e1f",
  field: "#1a1c1d",
  code: "#202222",
  codeInline: "#2b2824",
  codeInk: "#e5d5c5",
  trackDone: "#8b5b31",
  trackRunning: "#f28c38",
  terminalBg: "#0b0c0d",
  terminalInk: "#f2ede7",
  terminalMuted: "#a59a8f",
  terminalKey: "#2c2520",
  terminalKeyInk: "#f5a65b",
  heroBg: "#181a1b",
  heroInk: "#f2ede7",
  heroAccent: "#f5a65b",
  heroMuted: "#a59a8f",
  heroLine: "#4a3a2d",
  heroChip: "#3a2a1c",
  heroFaint: "#756c64",
};

export function themePreset(name: ThemePreset): DaisyTheme {
  return createDaisyTheme(
    name === "black-orange" ? { colors: BLACK_ORANGE } : {},
  );
}
