import { GlassSurface } from "@/components/glass-surface";
import { COLORS } from "@/constants/colors";
import { Ionicons } from "@expo/vector-icons";
import { GlassContainer } from "expo-glass-effect";
import React, { useEffect } from "react";
import { Pressable, StyleSheet, Text, View, type StyleProp, type ViewStyle } from "react-native";
import Animated, { useAnimatedStyle, useSharedValue, withSpring } from "react-native-reanimated";

const SIZE = 44;
const GAP = 10;
const LABELED_WIDTH = 220;
/**
 * UIGlassContainerEffect.spacing: how close two glass elements have to be before they start
 * blending. Wider than the gap on purpose, so the actions read as liquid leaving the trigger
 * rather than as separate buttons appearing beside it.
 */
const MERGE_SPACING = 26;
const SPRING = { damping: 17, stiffness: 220, mass: 0.7 };

export interface GlassAction {
  key: string;
  icon: React.ComponentProps<typeof Ionicons>["name"];
  label: string;
  onPress: () => void;
  /** Leave the cluster open after the press, for an action that is pressed repeatedly. */
  keepOpen?: boolean;
}

interface GlassActionClusterProps {
  /** Collapsed, this is all there is. Pressing it toggles the rest. */
  triggerIcon: React.ComponentProps<typeof Ionicons>["name"];
  triggerLabel: string;
  actions: GlassAction[];
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
  /** Labeled pills open downward so the words fit on narrow screens. */
  showLabels?: boolean;
  /** Placement only. The cluster owns its own size. */
  style?: StyleProp<ViewStyle>;
}

/**
 * One glass control that opens into several, the iOS 26 pattern: glass elements nested in a
 * UIGlassContainerEffect merge while they are within its spacing, so actions travelling out of
 * the trigger read as one body of liquid separating rather than buttons fading in.
 *
 * Below iOS 26 GlassSurface renders the dark blur and the container has no effect to apply, so
 * the same actions simply slide out as blurred circles.
 */
export function GlassActionCluster({ triggerIcon, triggerLabel, actions, expanded, onExpandedChange, showLabels = false, style }: GlassActionClusterProps) {
  const progress = useSharedValue(expanded ? 1 : 0);

  useEffect(() => {
    progress.set(withSpring(expanded ? 1 : 0, SPRING));
  }, [expanded, progress]);

  const width = SIZE + actions.length * (SIZE + GAP);

  return (
    <View style={[style, { width: showLabels ? LABELED_WIDTH : width, height: showLabels ? width : SIZE }]} pointerEvents="box-none">
      <GlassContainer spacing={MERGE_SPACING} style={StyleSheet.absoluteFill} pointerEvents="box-none">
        {actions.map((action, index) => (
          <ClusterAction key={action.key} action={action} index={index} progress={progress} expanded={expanded} onExpandedChange={onExpandedChange} showLabel={showLabels} />
        ))}
        <Pressable style={styles.slot} onPress={() => onExpandedChange(!expanded)} accessibilityRole="button" accessibilityLabel={triggerLabel} accessibilityState={{ expanded }} hitSlop={10}>
          <GlassSurface style={styles.circle} radius={SIZE / 2} tintColor={CONTROL_TINT} interactive>
            <Ionicons name={triggerIcon} size={22} color={COLORS.TEXT_PRIMARY} />
          </GlassSurface>
        </Pressable>
      </GlassContainer>
    </View>
  );
}

/**
 * Parked under the trigger while collapsed and pulled out to its slot as the spring runs, which
 * is what the container has to see to blend them. Rendered even when collapsed: a mounted glass
 * element is what morphs, where one that mounts on expansion can only appear.
 */
function ClusterAction({
  action,
  index,
  progress,
  expanded,
  onExpandedChange,
  showLabel,
}: {
  action: GlassAction;
  index: number;
  progress: { value: number };
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
  showLabel: boolean;
}) {
  const offset = (index + 1) * (SIZE + GAP);
  // Animate geometry only. Apple: alpha below 1 on a UIVisualEffectView or ANY superview composites it
  // offscreen and the effect renders wrong or not at all, and a spring settles asymptotically,
  // so a wrapper faded to "1" can rest at 0.9998 and leave the glass broken for good. Alpha
  // inside the contentView is the supported place, so the icon fades and the material does not.
  const animated = useAnimatedStyle(() => ({
    transform: showLabel ? [{ translateY: -offset * (1 - progress.value) }] : [{ translateX: -offset * (1 - progress.value) }],
  }));
  const pillWidth = useAnimatedStyle(() => ({ width: SIZE + (LABELED_WIDTH - SIZE) * Math.min(1, Math.max(0, progress.value)) }));
  const iconFade = useAnimatedStyle(() => ({ opacity: progress.value }));

  return (
    // pointerEvents only stops touches: VoiceOver still walks a collapsed slot and announces it.
    <Animated.View
      style={[styles.slot, showLabel ? { top: offset, width: LABELED_WIDTH } : { left: offset }, animated]}
      pointerEvents={expanded ? "auto" : "none"}
      accessibilityElementsHidden={!expanded}
      importantForAccessibility={expanded ? "auto" : "no-hide-descendants"}>
      <Pressable
        onPress={() => {
          if (!action.keepOpen) onExpandedChange(false);
          action.onPress();
        }}
        accessibilityRole="button"
        accessibilityLabel={action.label}
        hitSlop={10}>
        <Animated.View style={showLabel ? pillWidth : undefined}>
          <GlassSurface style={showLabel ? styles.pill : styles.circle} radius={SIZE / 2} tintColor={CONTROL_TINT} interactive>
            <Animated.View style={[showLabel && styles.labeledContent, iconFade]}>
              <Ionicons name={action.icon} size={22} color={COLORS.TEXT_PRIMARY} />
              {showLabel && <Text style={styles.label}>{action.label}</Text>}
            </Animated.View>
          </GlassSurface>
        </Animated.View>
      </Pressable>
    </Animated.View>
  );
}

/** Matches GlassIconButton: light enough that the media still reads through the material. */
const CONTROL_TINT = "rgba(18, 18, 20, 0.30)";

const styles = StyleSheet.create({
  slot: {
    position: "absolute",
    top: 0,
    left: 0,
    width: SIZE,
    height: SIZE,
  },
  // No borderRadius or overflow here: both would mask the material. GlassSurface shapes it
  // through the native corner configuration instead.
  circle: {
    width: SIZE,
    height: SIZE,
    justifyContent: "center",
    alignItems: "center",
  },
  pill: {
    height: SIZE,
    justifyContent: "center",
    paddingHorizontal: 11,
  },
  labeledContent: {
    // Keep words laid out at their final width while the material expands from a circle.
    width: LABELED_WIDTH - 22,
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
  },
  label: {
    flexShrink: 1,
    fontSize: 15,
    fontWeight: "600",
    color: COLORS.TEXT_PRIMARY,
  },
});
