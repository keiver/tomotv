import { ListRow } from "@/components/settings/ListRow";
import { settingsStyles } from "@/components/settings/styles";
import { tick } from "@/components/settings/tick";
import { useUiPreferences } from "@/hooks/useUiPreferences";
import { t } from "@/services/i18n";
import { HOME_FAVORITES, HOME_LAYOUTS, updateUiPreferences } from "@/services/uiPreferences";
import React from "react";
import { Text, View } from "react-native";

const LAYOUT_ROWS = {
  tomo: { icon: "reorder-two-outline", title: "appearance.homeMinimal", hint: "appearance.homeMinimalHint" },
  jellyfin: { icon: "reorder-four-outline", title: "appearance.homeJellyfin", hint: "appearance.homeJellyfinHint" },
} as const;
const FAVORITES_ROWS = {
  together: { icon: "heart-outline", title: "appearance.favoritesTogether", hint: "appearance.favoritesTogetherHint" },
  byType: { icon: "albums-outline", title: "appearance.favoritesByType", hint: "appearance.favoritesByTypeHint" },
  hidden: { icon: "eye-off-outline", title: "appearance.favoritesHidden", hint: "appearance.favoritesHiddenHint" },
} as const;

/** Home on the Appearance screen: which rows it draws, how it titles the libraries' rows, then how it draws favorites. */
export function HomeSection() {
  const { homeLayout, homeNewInTitles, homeFavorites } = useUiPreferences();

  return (
    <>
      <View style={settingsStyles.sectionHeader}>
        <Text style={settingsStyles.sectionHeaderText}>{t("appearance.homeHeader")}</Text>
      </View>
      <View style={settingsStyles.section}>
        {HOME_LAYOUTS.map((layout, index) => (
          <ListRow
            key={layout}
            icon={LAYOUT_ROWS[layout].icon}
            title={t(LAYOUT_ROWS[layout].title)}
            subtitle={t(LAYOUT_ROWS[layout].hint)}
            trailingIcon={homeLayout === layout ? tick : undefined}
            onPress={() => updateUiPreferences({ homeLayout: layout })}
            accessibilityState={{ selected: homeLayout === layout }}
            isFirst={index === 0}
            isLast={homeLayout !== "jellyfin" && index === HOME_LAYOUTS.length - 1}
          />
        ))}
        {homeLayout === "jellyfin" ? (
          <ListRow
            icon="pricetag-outline"
            title={t("appearance.homeNewIn")}
            subtitle={t("appearance.homeNewInHint")}
            switchedOn={homeNewInTitles}
            onPress={() => updateUiPreferences({ homeNewInTitles: !homeNewInTitles })}
            isLast
          />
        ) : null}
      </View>

      <View style={settingsStyles.sectionHeader}>
        <Text style={settingsStyles.sectionHeaderText}>{t("appearance.favoritesHeader")}</Text>
      </View>
      <View style={settingsStyles.section}>
        {HOME_FAVORITES.map((mode, index) => (
          <ListRow
            key={mode}
            icon={FAVORITES_ROWS[mode].icon}
            title={t(FAVORITES_ROWS[mode].title)}
            subtitle={t(FAVORITES_ROWS[mode].hint)}
            trailingIcon={homeFavorites === mode ? tick : undefined}
            onPress={() => updateUiPreferences({ homeFavorites: mode })}
            accessibilityState={{ selected: homeFavorites === mode }}
            isFirst={index === 0}
            isLast={index === HOME_FAVORITES.length - 1}
          />
        ))}
      </View>
    </>
  );
}
