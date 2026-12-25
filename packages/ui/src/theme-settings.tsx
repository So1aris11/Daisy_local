import React from "react";
import { View } from "react-native";
import { useT } from "./i18n";
import { Button, Text } from "./primitives";
import { useDaisyTheme } from "./theme";
import { THEME_PRESETS, type ThemePreset } from "./theme-presets";

export function ThemeSettings({
  value,
  onChange,
}: {
  value: ThemePreset;
  onChange: (theme: ThemePreset) => void;
}) {
  const { C, s, rad, sp } = useDaisyTheme();
  const t = useT();
  return (
    <View style={[s.card, { gap: sp(12) }]} testID="theme-settings">
      <Text style={s.h3}>{t("ui-settings.theme.title")}</Text>
      <Text style={s.muted}>{t("ui-settings.theme.explain")}</Text>
      <View style={[s.row, { flexWrap: "wrap" }]}>
        {THEME_PRESETS.map((preset) => (
          <Button
            key={preset}
            testID={`theme-preset-${preset}`}
            variant={value === preset ? "primary" : "soft"}
            onPress={() => onChange(preset)}
          >
            {t(`ui-settings.theme.${preset}`)}
          </Button>
        ))}
      </View>
      <View style={{ flexDirection: "row", gap: sp(5), alignItems: "center" }}>
        {(value === "black-orange"
          ? ["#0d0f10", "#181a1b", "#f28c38", "#f2ede7"]
          : ["#f6f8f9", "#ffffff", "#137d70", "#172a33"]
        ).map((color) => (
          <View
            key={color}
            style={{
              width: 24,
              height: 24,
              borderRadius: rad(7),
              backgroundColor: color,
              borderWidth: 1,
              borderColor: C.line,
            }}
          />
        ))}
        <Text style={{ color: C.muted, fontSize: 11, marginLeft: sp(4) }}>
          {t("ui-settings.theme.current", {
            name: t(`ui-settings.theme.${value}`),
          })}
        </Text>
      </View>
    </View>
  );
}
