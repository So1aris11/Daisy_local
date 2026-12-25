/**
 * R2 (ADR-162): the web page's simplification — what the words and the
 * layout promise, checked without a browser.
 *
 * - The settings page: seven groups in order, the dangerous one last; each
 *   group has a title and a plain summary in both shipped languages.
 * - Every text the pages pick by name (a resident's state, a session's
 *   working-folder mode, an optional prompt section's explanation) is in
 *   both languages.
 * - The reading-width setting is gone: no control, no texts, no stored
 *   width read; the chat has a fixed cap.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { SETTINGS_GROUPS } from "../packages/ui/src/settings-groups.ts";
import { PROMPT_OPTIONAL } from "../packages/contracts/src/guide.ts";
import { uiMessages } from "./ui-pack.ts";

const LANGS = ["en", "zh-CN"];
const own = (lang: string) => {
  // Only the language's own texts (uiMessages lays English underneath).
  const m = uiMessages(lang);
  const en = uiMessages("en");
  return { m, isOwn: (k: string) => lang === "en" || m[k] !== en[k] };
};

test("settings: six local groups, the dangerous one last; each with a title and a summary in en and zh-CN", () => {
  assert.deepEqual(
    SETTINGS_GROUPS.map((g) => g.id),
    ["ai", "language", "security", "machine", "advanced", "danger"],
  );
  assert.deepEqual(
    SETTINGS_GROUPS.filter((g) => g.danger).map((g) => g.id),
    ["danger"],
  );
  assert.equal(SETTINGS_GROUPS.at(-1)!.id, "danger", "the dangerous group is last");
  for (const lang of LANGS) {
    const { m, isOwn } = own(lang);
    for (const g of SETTINGS_GROUPS)
      for (const part of ["title", "summary"]) {
        const k = `ui-settings.group.${g.id}.${part}`;
        assert.ok(m[k]?.trim(), `${lang}: ${k}`);
        assert.ok(isOwn(k), `${lang}: ${k} is translated`);
      }
  }
  // The page renders them in that order, the host's bottom content before the dangerous part.
  const src = readFileSync("packages/ui/src/settings.tsx", "utf8");
  assert.match(src, /filter\(\(g\) => !g\.danger\)\.map\(group\)\}[\s\S]*\{bottom\}[\s\S]*filter\(\(g\) => g\.danger\)\.map\(group\)/);
});

test("texts picked by name are in both languages: folder modes and prompt sections", () => {
  for (const lang of LANGS) {
    const { m } = own(lang);
    // Local-only: the external resident-agent pages and labels are gone.
    assert.deepEqual(Object.keys(m).filter((k) => k.startsWith("ui-residents.")), [], lang);
    for (const mode of ["shared", "isolated", "read-only", "snapshot"])
      assert.ok(m[`ui-settings.session.facts.folderMode.${mode}`], `${lang}: folder mode ${mode}`);
    for (const k of PROMPT_OPTIONAL) assert.ok(m[`ui-prompts.optional.explain.${k}`], `${lang}: optional section ${k}`);
  }
  // The session settings dialog folds the rest under 「高级设置」.
  const dlg = readFileSync("packages/ui/src/session-settings.tsx", "utf8");
  assert.match(dlg, /<Fold[\s\S]*testID="session-advanced"[\s\S]*<SessionPromptSection/);
  assert.doesNotMatch(dlg, /PublicAgentSection|ResidentSection/);
});

test("the reading width is gone: no control, no texts, no stored width read; a fixed cap instead", () => {
  assert.ok(!existsSync("packages/ui/src/reading-width.tsx"));
  for (const lang of LANGS) {
    const m = uiMessages(lang);
    assert.deepEqual(Object.keys(m).filter((k) => k.includes("readingWidth")), [], lang);
  }
  const chat = readFileSync("packages/ui/src/chat.tsx", "utf8");
  assert.doesNotMatch(chat, /useReadingWidth|getItem\([^)]*chat\.width/);
  assert.match(chat, /export const CHAT_MAX_WIDTH = \d+;/);
  assert.equal((chat.match(/maxWidth: CHAT_MAX_WIDTH/g) ?? []).length, 2, "the conversation and the composer");
});
