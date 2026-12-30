import { CardSizePicker } from "@/components/settings/CardSizePicker";
import { LabeledGlyph } from "@/components/settings/LabeledGlyph";
import { ListRow } from "@/components/settings/ListRow";
import { SectionFooter } from "@/components/settings/SectionFooter";
import { settingsStyles } from "@/components/settings/styles";
import { CARD_SIZES } from "@/constants/app";
import { useCardZoom, useCardZoomCeiling } from "@/hooks/useCardZoom";
import { useUiPreferences } from "@/hooks/useUiPreferences";
import { setCardZoom } from "@/services/cardZoom";
import { t } from "@/services/i18n";
import { CARD_BADGE_KINDS, updateUiPreferences } from "@/services/uiPreferences";
import { cardSizePicks, nearestCardSize, shownCardSize } from "@/utils/cardZoom";
import { THIS_DEVICE } from "@/utils/hostEnvironment";
import React from "react";
import { Platform, Text, View } from "react-native";

const IS_TV = Platform.isTV;
const BADGE_ROWS = {
  count: { icon: ({ color }: { color: string }) => <LabeledGlyph name="folder-outline" label="#" color={color} />, title: "appearance.badgeCount", hint: "appearance.badgeCountHint" },
  index: { icon: ({ color }: { color: string }) => <LabeledGlyph name="tv-outline" label="E1" color={color} />, title: "appearance.badgeIndex", hint: "appearance.badgeIndexHint" },
  live: { icon: "radio-outline", title: "appearance.badgeLive", hint: "appearance.badgeLiveHint" },
} as const;

/** The cards on the Appearance screen: a switch per kind of corner badge, the generated posters switch, then the saved size as miniature cards, every step on TV and each size the window takes elsewhere. */
export function CardsSection() {
  const { cardSize, cardBadges, devicePosters } = useUiPreferences();
  const zoom = useCardZoom();
  const ceiling = useCardZoomCeiling();
  const percent = (size: number) => t("appearance.cardSizePercent").replace("{percent}", String(Math.round(size * 100)));
  const sizes: readonly number[] = IS_TV ? CARD_SIZES : cardSizePicks(ceiling);
  const selected = IS_TV ? shownCardSize(cardSize, CARD_SIZES) : nearestCardSize(zoom, sizes);
  const hint = THIS_DEVICE === "Mac" ? t("appearance.cardSizeHintMac") : THIS_DEVICE === "iPad" ? t("appearance.cardSizeHintPinch") : t("appearance.cardSizeHint");

  return (
    <>
      <View style={settingsStyles.sectionHeader}>
        <Text style={settingsStyles.sectionHeaderText}>{t("appearance.cardsHeader")}</Text>
      </View>
      <View style={settingsStyles.section}>
        {CARD_BADGE_KINDS.map((kind, index) => (
          <ListRow
            key={kind}
            icon={BADGE_ROWS[kind].icon}
            title={t(BADGE_ROWS[kind].title)}
            subtitle={t(BADGE_ROWS[kind].hint)}
            switchedOn={cardBadges[kind]}
            onPress={() => updateUiPreferences({ cardBadges: { ...cardBadges, [kind]: !cardBadges[kind] } })}
            isFirst={index === 0}
          />
        ))}
        <ListRow
          icon="image"
          title={t("settings.devicePosters")}
          subtitle={t("settings.devicePostersHint")}
          switchedOn={devicePosters}
          onPress={() => updateUiPreferences({ devicePosters: !devicePosters })}
        />
        <CardSizePicker sizes={sizes} selected={selected} format={percent} onSelect={setCardZoom} />
        <SectionFooter>
          <Text style={settingsStyles.sectionNote}>{hint}</Text>
        </SectionFooter>
      </View>
    </>
  );
}
