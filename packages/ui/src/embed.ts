/**
 * ADR-163: what another web app needs to show the owner's AI conversations
 * as its own — the conversation component, the theme and wording hooks,
 * the UI's language — without Daisy's
 * workbench, settings and login screen (`@daisy-ai/ui/embed`; the full
 * set stays at `@daisy-ai/ui`). See ADR-163.
 *
 * Nothing here imports the package index: an embedding host's bundle gets
 * the conversation, not the workbench.
 */
export { DaisyChat, daisyChatPhase } from "./chat";
export type { DaisyChatProps, DaisyChatLoadError } from "./chat";
export {
  DaisyThemeProvider,
  daisyThemeFromTokens,
  createDaisyTheme,
  defaultDaisyTheme,
  useDaisyTheme,
  useDaisyFocusScope,
  daisyPhaseColor,
  type DaisyTheme,
  type DaisyThemeInput,
  type DaisyBrandTokens,
} from "./theme";
export {
  DaisyHostProvider,
  defaultDaisyCopy,
  toolAuthorizationCopy,
  daisySessionPhase,
  phaseLabelKey,
  type DaisyCopy,
  type DaisyHostAdapters,
  type DaisyChatPhase,
  type DaisyChatStatus,
} from "./host";
export { daisyPhaseTone, daisyTimeFormat, type DaisyPhaseTone } from "./present";
export { loadUiLanguage, setUiPack, useT, t as uiText, uiLanguageLoaded } from "./i18n";
export { clearSessionCache, prefetchSnapshot as prefetchSession } from "./session-cache";
