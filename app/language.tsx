import { AmbientBackground } from "@/components/ambient-background";
import { ListRow } from "@/components/settings/ListRow";
import { settingsStyles, sideInsets } from "@/components/settings/styles";
import { tick } from "@/components/settings/tick";
import { useLanguageChoice } from "@/hooks/useLocale";
import { LANGUAGE_NAMES, setLanguage, SUPPORTED_LOCALES, systemLocale, t, type Locale } from "@/services/i18n";
import { useHeaderHeight } from "expo-router/react-navigation";
import React from "react";
import { Platform, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

const IS_TV = Platform.isTV;

/** The named rows under System: every language but the device's, which System already is, unless it was picked by name. */
export function languageRows(system: Locale, choice: Locale | null): Locale[] {
  return SUPPORTED_LOCALES.filter((tag) => tag !== system || tag === choice);
}

/** The app's language: the device's by default, or one picked here. A press applies at once and the page stays. */
export default function LanguageScreen() {
  const insets = useSafeAreaInsets();
  const headerHeight = useHeaderHeight();
  const choice = useLanguageChoice();
  const rows = languageRows(systemLocale(), choice);

  return (
    <View style={styles.container}>
      <AmbientBackground />
      <ScrollView
        contentContainerStyle={[styles.page, { paddingTop: IS_TV ? 40 + insets.top : headerHeight + 12, paddingBottom: (IS_TV ? 60 : 24) + insets.bottom }, sideInsets(insets)]}
        showsVerticalScrollIndicator={false}>
        <View style={settingsStyles.contentContainer}>
          <View style={settingsStyles.sectionHeader}>
            <Text style={settingsStyles.sectionHeaderText}>{t("settings.languageHeader")}</Text>
          </View>
          <View style={settingsStyles.section}>
            <ListRow
              title={t("settings.languageSystem")}
              subtitle={LANGUAGE_NAMES[systemLocale()]}
              trailingIcon={choice === null ? tick : undefined}
              onPress={() => setLanguage(null)}
              hasTVPreferredFocus={choice === null}
              accessibilityState={{ selected: choice === null }}
              isFirst
            />
            {rows.map((tag, index) => (
              <ListRow
                key={tag}
                title={LANGUAGE_NAMES[tag]}
                trailingIcon={choice === tag ? tick : undefined}
                onPress={() => setLanguage(tag)}
                hasTVPreferredFocus={choice === tag}
                accessibilityState={{ selected: choice === tag }}
                isLast={index === rows.length - 1}
              />
            ))}
          </View>
        </View>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  page: {
    alignItems: "center",
  },
});
