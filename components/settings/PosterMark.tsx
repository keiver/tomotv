import { standFillPercent } from "@/components/card-stand";
import { CARD_FOCUS } from "@/constants/app";
import { COLORS } from "@/constants/colors";
import { useCardPalette } from "@/hooks/useCardPalette";
import { Image } from "expo-image";
import { Platform, StyleSheet, View } from "react-native";

const IS_TV = Platform.isTV;

/**
 * The artwork a list row leads with. Fills the row's leading tile inside the rim every
 * card carries at rest; falls back to the brand face, which is what a card with no
 * artwork shows.
 */
export function PosterMark({ uri, progress }: { uri: string | null; progress?: number }) {
  const { accent } = useCardPalette();
  return (
    <View style={styles.frame} accessibilityElementsHidden>
      {uri ? (
        <Image source={{ uri }} style={styles.art} contentFit="cover" transition={0} cachePolicy="memory-disk" />
      ) : (
        <Image source={require("@/assets/brand/layer-front.png")} style={styles.art} contentFit="cover" transition={0} />
      )}
      {progress != null ? (
        <View style={styles.track} testID="poster-mark-progress">
          <View style={[styles.fill, { width: `${standFillPercent(progress)}%`, backgroundColor: accent }]} />
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  frame: {
    width: "100%",
    height: "100%",
    borderRadius: IS_TV ? 8 : 6,
    borderWidth: IS_TV ? 2 : 1,
    borderColor: CARD_FOCUS.BORDER_COLOR,
    overflow: "hidden",
    backgroundColor: COLORS.SURFACE,
  },
  art: {
    flex: 1,
    borderRadius: IS_TV ? 6 : 5,
  },
  track: {
    height: IS_TV ? 5 : 3,
    backgroundColor: COLORS.SURFACE,
  },
  fill: {
    height: "100%",
  },
});
