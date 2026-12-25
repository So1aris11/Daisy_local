/**
 * R2: a part of a page that folds — a heading, one or two plain sentences
 * saying what is inside, and the content once opened. Used for the
 * settings page's groups, a session's advanced settings and a resident
 * agent's advanced settings.
 */
import React, { useState } from "react";
import { Pressable, View } from "react-native";
import { Text } from "./primitives";
import { useDaisyTheme } from "./theme";
import { useT } from "./i18n";

export function Fold({
  title,
  summary,
  open: initial = false,
  tone = "normal",
  badge,
  testID,
  children,
  card = true,
}: React.PropsWithChildren<{
  title: string;
  /** What is inside, in plain words (shown folded and open). */
  summary?: string;
  /** Open at first (default: folded). */
  open?: boolean;
  /** "danger": things that cannot be undone or stop running work. */
  tone?: "normal" | "danger";
  /** A short mark beside the title (e.g. something needs doing). */
  badge?: string;
  testID?: string;
  /** Drawn as a card (default); false: a plain fold inside another card. */
  card?: boolean;
}>) {
  const { C, s } = useDaisyTheme();
  const t = useT();
  const [open, setOpen] = useState(initial);
  const danger = tone === "danger";
  return (
    <View
      testID={testID}
      style={[
        card ? s.card : null,
        { gap: open ? 14 : 0 },
        danger ? { borderColor: C.red, borderWidth: 1 } : null,
        !card ? { borderTopWidth: 1, borderColor: C.line, paddingTop: 10 } : null,
      ]}
    >
      <Pressable
        testID={testID ? `${testID}-toggle` : undefined}
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={t(open ? "ui.fold.a11yOpen" : "ui.fold.a11yClosed", { title })}
        onPress={() => setOpen(!open)}
        style={{ flexDirection: "row", gap: 10, alignItems: "flex-start" }}
      >
        <Text style={{ fontSize: card ? 15 : 13, color: danger ? C.red : C.muted, width: 14, marginTop: card ? 1 : 0 }}>
          {open ? "▾" : "▸"}
        </Text>
        <View style={{ flex: 1, gap: 4 }}>
          <View style={{ flexDirection: "row", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            <Text style={card ? [s.h3, danger ? { color: C.red } : null] : [s.label, { fontSize: 13, color: C.ink }]}>{title}</Text>
            {badge ? (
              <Text
                style={{
                  fontSize: 11,
                  color: C.orange,
                  borderWidth: 1,
                  borderColor: C.orange,
                  borderRadius: 6,
                  paddingHorizontal: 6,
                  paddingVertical: 1,
                }}
              >
                {badge}
              </Text>
            ) : null}
          </View>
          {summary ? <Text style={[s.muted, { fontSize: 12, lineHeight: 19 }]}>{summary}</Text> : null}
        </View>
      </Pressable>
      {open ? <View style={{ gap: 14 }}>{children}</View> : null}
    </View>
  );
}

/** One setting's plain explanation: what it is, when to change it, what changes. */
export function Explain({ text, testID }: { text: string; testID?: string }) {
  const { s } = useDaisyTheme();
  return (
    <Text testID={testID} style={[s.muted, { fontSize: 12, lineHeight: 19 }]}>
      {text}
    </Text>
  );
}
