import { CARD_FOCUS, DESIGN } from "@/constants/app";
import { COLORS } from "@/constants/colors";
import { useCardPalette } from "@/hooks/useCardPalette";
import { getItemImageUrl, type LibraryPicture } from "@/services/jellyfinApi";
import { Image } from "expo-image";
import React, { memo, useState } from "react";
import { PixelRatio, StyleSheet, TouchableOpacity } from "react-native";

const SAVING_OPACITY = 0.4;

interface BackgroundPictureTileProps {
  picture: LibraryPicture;
  width: number;
  height: number;
  /** Its file is being saved as the background. */
  saving: boolean;
  hasTVPreferredFocus?: boolean;
  onPress: (picture: LibraryPicture) => void;
}

/** One library picture, cropped the way the tile's own shape crops it. Focus is the tile's border in the accent. */
function BackgroundPictureTileComponent({ picture, width, height, saving, hasTVPreferredFocus, onPress }: BackgroundPictureTileProps) {
  const { accent } = useCardPalette();
  const [focused, setFocused] = useState(false);
  return (
    <TouchableOpacity
      onPress={() => onPress(picture)}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      activeOpacity={0.9}
      hasTVPreferredFocus={hasTVPreferredFocus}
      accessibilityRole="button"
      accessibilityLabel={picture.name}
      accessibilityState={{ busy: saving }}
      style={[styles.tile, { width, height, borderColor: focused ? accent : "transparent", opacity: saving ? SAVING_OPACITY : 1 }]}>
      <Image
        source={getItemImageUrl(picture.itemId, picture.type, picture.index, picture.tag, PixelRatio.getPixelSizeForLayoutSize(width))}
        style={styles.picture}
        contentFit="cover"
        transition={0}
        cachePolicy="memory-disk"
        recyclingKey={picture.tag}
      />
    </TouchableOpacity>
  );
}

export const BackgroundPictureTile = memo(BackgroundPictureTileComponent);

const styles = StyleSheet.create({
  tile: {
    borderWidth: CARD_FOCUS.BORDER_WIDTH_FOCUSED,
    borderRadius: DESIGN.BORDER_RADIUS_CARD,
    borderCurve: "continuous",
    overflow: "hidden",
  },
  picture: {
    flex: 1,
    borderRadius: DESIGN.BORDER_RADIUS_CARD - CARD_FOCUS.BORDER_WIDTH_FOCUSED,
    backgroundColor: COLORS.SURFACE_SUNKEN,
  },
});
