import { Button, Host, Image } from "@expo/ui/swift-ui";
import { accessibilityHint as hintModifier, accessibilityLabel as labelModifier, buttonBorderShape, buttonStyle, controlSize, foregroundStyle, frame, labelStyle } from "@expo/ui/swift-ui/modifiers";
import React from "react";
import { View, type StyleProp, type ViewStyle } from "react-native";

export type SystemSymbol = NonNullable<React.ComponentProps<typeof Button>["systemImage"]>;

/** The system button's padding on each side of its label at the regular control size. */
const SYSTEM_PADDING = 7;

interface SystemGlassButtonProps {
  symbol: SystemSymbol;
  onPress: () => void;
  accessibilityLabel: string;
  accessibilityHint?: string;
  /** Placement only (position/top/left/right). */
  style?: StyleProp<ViewStyle>;
  /** The circle's diameter. */
  size: number;
  /** The glyph's color. */
  color: string;
  /** Words beside the glyph: the circle becomes a capsule. */
  label?: string;
}

/** The system's glass button on iOS 26: a circle around an SF Symbol, or a capsule when it has words. */
export function SystemGlassButton({ symbol, onPress, accessibilityLabel, accessibilityHint, style, size, color, label }: SystemGlassButtonProps) {
  // A square label: a glyph wider than tall makes the button's box wider than its circle.
  const box = size - SYSTEM_PADDING * 2;
  const glyph = Math.round(size * 0.5);
  const shared = [buttonStyle("glass"), controlSize("regular"), foregroundStyle(color), labelModifier(accessibilityLabel), ...(accessibilityHint ? [hintModifier(accessibilityHint)] : [])];
  return (
    <View style={style}>
      <Host matchContents colorScheme="dark">
        {label ? (
          <Button label={label} systemImage={symbol} onPress={onPress} modifiers={[...shared, buttonBorderShape("capsule"), labelStyle("titleAndIcon")]} />
        ) : (
          <Button onPress={onPress} modifiers={[...shared, buttonBorderShape("circle")]}>
            <Image systemName={symbol} size={glyph} color={color} modifiers={[frame({ width: box, height: box })]} />
          </Button>
        )}
      </Host>
    </View>
  );
}
