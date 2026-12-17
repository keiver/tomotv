import React, { Children, useCallback, useRef, useState } from "react";
import { Platform, type StyleProp, type ViewStyle } from "react-native";
import Animated, { useAnimatedScrollHandler, useAnimatedStyle, useSharedValue, type SharedValue } from "react-native-reanimated";

const IS_TV = Platform.isTV;

/** The least a cell fades to: too faint to see, short of fully transparent. */
const FLOOR = 0.02;

/** How opaque a cell is, from how much of it sits inside the strip: 1 when all of it does, gone well before half. */
export function edgeFadeOpacity(left: number, cellWidth: number, stripWidth: number): number {
  "worklet";
  if (cellWidth <= 0 || stripWidth <= 0) return 1;
  const shown = Math.min(left + cellWidth, stripWidth) - Math.max(left, 0);
  const part = Math.min(Math.max(shown / cellWidth, 0), 1);
  return Math.max(FLOOR, Math.pow(part, 4));
}

interface EdgeFadeStripProps {
  children: React.ReactNode;
  style?: StyleProp<ViewStyle>;
  contentContainerStyle?: StyleProp<ViewStyle>;
}

/**
 * One horizontal scrolling row whose cells fade as they slide past either edge.
 * TV: the row moves a whole cell at a time, so it rests with no cell half in view.
 */
export function EdgeFadeStrip({ children, style, contentContainerStyle }: EdgeFadeStripProps) {
  const offset = useSharedValue(0);
  const stripWidth = useSharedValue(0);
  const onScroll = useAnimatedScrollHandler((event) => {
    offset.value = event.contentOffset.x;
  });
  // The distance from one cell's leading edge to the next, read off the first two.
  const starts = useRef<number[]>([]);
  const [step, setStep] = useState(0);
  const onCellStart = useCallback((index: number, x: number) => {
    starts.current[index] = x;
    const [first, second] = starts.current;
    if (first !== undefined && second !== undefined) setStep(second - first);
  }, []);
  return (
    <Animated.ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      scrollEventThrottle={16}
      onScroll={onScroll}
      onLayout={(event) => {
        stripWidth.set(event.nativeEvent.layout.width);
      }}
      snapToAlignment={IS_TV ? "item" : undefined}
      snapToInterval={IS_TV && step > 0 ? step : undefined}
      style={style}
      contentContainerStyle={contentContainerStyle}>
      {Children.toArray(children).map((child, index) => (
        <EdgeFadeCell key={index} index={index} offset={offset} stripWidth={stripWidth} onStart={onCellStart}>
          {child}
        </EdgeFadeCell>
      ))}
    </Animated.ScrollView>
  );
}

interface EdgeFadeCellProps {
  index: number;
  offset: SharedValue<number>;
  stripWidth: SharedValue<number>;
  onStart: (index: number, x: number) => void;
  children: React.ReactNode;
}

function EdgeFadeCell({ index, offset, stripWidth, onStart, children }: EdgeFadeCellProps) {
  const x = useSharedValue(0);
  const width = useSharedValue(0);
  const fade = useAnimatedStyle(() => ({ opacity: edgeFadeOpacity(x.value - offset.value, width.value, stripWidth.value) }));
  return (
    <Animated.View
      style={fade}
      scrollSnapAlign={IS_TV ? "center" : undefined}
      onLayout={(event) => {
        x.set(event.nativeEvent.layout.x);
        width.set(event.nativeEvent.layout.width);
        onStart(index, event.nativeEvent.layout.x);
      }}>
      {children}
    </Animated.View>
  );
}
