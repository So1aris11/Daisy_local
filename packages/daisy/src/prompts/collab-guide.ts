/**
 * The workspace notes the Runner adds to a turn: a shared-edit
 * workspace, or a read-only / snapshot one (the same words as the layered
 * prompt's). P6-24: in the session's language.
 */
import "./lang.ts";
import { readOnlyText, sharedWorkspaceText } from "../../../contracts/src/guide.ts";
import type { PromptT } from "../../../contracts/src/prompt-i18n.ts";
/**
 * Shared-edit workspaces only: read-only and isolated sessions
 * get their own line already.
 */
export const sharedWorkspaceNote = (t: PromptT) => "\n" + sharedWorkspaceText(t);
/** Read-only / snapshot sessions (the same words as the layered prompt's). */
export const readOnlyNote = (t: PromptT) => "\n" + readOnlyText(t);
