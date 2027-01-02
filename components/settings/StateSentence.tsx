import { settingsStyles } from "@/components/settings/styles";
import type { ServerTranscodingSentence } from "@/components/settings/transcodingCopy";
import { COLORS } from "@/constants/colors";
import { StyleSheet, Text } from "react-native";

/** A footer sentence about something the server has on or off, its state word inked. */
export function StateSentence({ sentence }: { sentence: ServerTranscodingSentence }) {
  return (
    <Text style={settingsStyles.sectionNote}>
      {sentence.before}
      <Text style={sentence.enabled ? styles.enabled : styles.disabled}>{sentence.state}</Text>
      {sentence.after}
    </Text>
  );
}

const styles = StyleSheet.create({
  enabled: {
    color: COLORS.SUCCESS,
  },
  // The softer red: the one that clears 4.5:1 on the sunken band (ListRow's destructive ink).
  disabled: {
    color: COLORS.DESTRUCTIVE_SOFT,
  },
});
