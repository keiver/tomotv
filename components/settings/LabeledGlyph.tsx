import { GLYPH_INK, glyphSize } from "@/components/settings/LeadingTile";
import { Ionicons } from "@expo/vector-icons";
import { StyleSheet, Text, View } from "react-native";

// Each glyph's blank face: how far its centre sits below the glyph's, and the label size it takes, as shares of the ink.
const FACES = {
  "folder-outline": { drop: 0.075, size: 0.44 },
  "tv-outline": { drop: -0.06, size: 0.38 },
} as const;

interface LabeledGlyphProps {
  name: keyof typeof FACES;
  label: string;
  color: string;
}

/** A row's leading glyph with a short label on its face, both in the row's ink. */
export function LabeledGlyph({ name, label, color }: LabeledGlyphProps) {
  const { drop, size } = FACES[name];
  return (
    <View accessibilityElementsHidden>
      <Ionicons name={name} size={glyphSize(name)} color={color} />
      <View style={[styles.face, { transform: [{ translateY: GLYPH_INK * drop }] }]}>
        <Text style={[styles.label, { fontSize: GLYPH_INK * size, color }]} allowFontScaling={false} numberOfLines={1}>
          {label}
        </Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  face: {
    ...StyleSheet.absoluteFill,
    alignItems: "center",
    justifyContent: "center",
  },
  label: {
    fontWeight: "800",
  },
});
