import { ListRow } from "@/components/settings/ListRow";
import { QualityMark } from "@/components/settings/QualityMark";
import { qualityLabel, qualityRowSubtitle } from "@/components/settings/qualityRows";
import { SectionFooter } from "@/components/settings/SectionFooter";
import { StateSentence } from "@/components/settings/StateSentence";
import { settingsStyles } from "@/components/settings/styles";
import { tick } from "@/components/settings/tick";
import { alwaysToneFooter } from "@/components/settings/transcodingCopy";
import { useServerToneMapping } from "@/hooks/useServerToneMapping";
import { useUiPreferences } from "@/hooks/useUiPreferences";
import { t } from "@/services/i18n";
import { ALWAYS_QUALITIES, updateUiPreferences } from "@/services/uiPreferences";
import React from "react";
import { Text, View } from "react-native";

/** The quality the Always level converts larger videos down to. */
export function AlwaysQualityList() {
  const { alwaysQuality } = useUiPreferences();
  const toneSentence = alwaysToneFooter(useServerToneMapping());
  return (
    <>
      <View style={settingsStyles.sectionHeader}>
        <Text style={settingsStyles.sectionHeaderText} accessibilityRole="header">
          {t("settings.transcoding.quality")}
        </Text>
      </View>
      <View style={settingsStyles.section}>
        {ALWAYS_QUALITIES.map((value, index) => {
          const selected = alwaysQuality === value;
          return (
            <ListRow
              key={value}
              icon={({ color }) => <QualityMark value={value} color={color} />}
              title={qualityLabel(value)}
              subtitle={qualityRowSubtitle(value)}
              trailingIcon={selected ? tick : undefined}
              onPress={() => updateUiPreferences({ alwaysQuality: value })}
              isFirst={index === 0}
              accessibilityLabel={qualityLabel(value)}
              accessibilityHint={qualityRowSubtitle(value)}
              accessibilityState={{ selected }}
            />
          );
        })}
        <SectionFooter>{toneSentence ? <StateSentence sentence={toneSentence} /> : <Text style={settingsStyles.sectionNote}>{t("settings.transcoding.alwaysFooter")}</Text>}</SectionFooter>
      </View>
    </>
  );
}
