import { BUTTON_BORDER_WIDTH, FocusableButton } from "@/components/FocusableButton";
import { SfSymbolIcon } from "@/components/sf-symbol-icon";
import { COLORS } from "@/constants/colors";
import { useCardPalette } from "@/hooks/useCardPalette";
import { t } from "@/services/i18n";
import { withAlpha } from "@/utils/color";
import { Ionicons } from "@expo/vector-icons";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { AccessibilityInfo, Platform, StyleSheet, Text, View } from "react-native";

const IS_TV = Platform.isTV;
const CIRCLE = IS_TV ? 104 : 66;
const SLOT = CIRCLE + (IS_TV ? 24 : 10);
const ICON = IS_TV ? 46 : 28;
const LABEL = IS_TV ? 19 : 11;
/** The space left between one full-size slot's label and the next. */
const LABEL_GAP = 8;
/** The widest a slot grows when the row has room to spare; its label widens with it. */
const MAX_SLOT = IS_TV ? 140 : 84;
const REST_FILL = withAlpha(COLORS.TEXT_PRIMARY, 0.14);
/** Extra space between the toggles and the actions after them, when they share one line. */
const GROUP_GAP = IS_TV ? 40 : 14;
/** Vertical space between the toggles and the actions when touch wraps the actions to their own line. */
const ROW_GAP = 22;
/** The smallest circle the phone row narrows to; past it the row wraps. */
const MIN_CIRCLE = 56;
/** How long an action report holds the caption before focus takes it back. */
const MESSAGE_MS = 2200;

interface InfoActionRowProps {
  isFavorite?: boolean;
  isPlayed?: boolean;
  /** A book: the played toggle says read where it says watched. */
  read?: boolean;
  /** Progress was cleared while this panel has been open, so the snapshot is still restorable. */
  cleared?: boolean;
  /** Resolve false when the write did not land, so the caption reports what happened. Omit where no favorite is readable. */
  onToggleFavorite?: () => Promise<boolean>;
  /** Omit where an item has no watched state (live channels); the circle goes with it. */
  onToggleWatched?: () => Promise<boolean>;
  /** Omit when the item has nothing to clear, the third circle disappears with it. */
  onToggleProgress?: () => boolean;
  /** Omit where a download cannot exist (Apple TV, containers, photos); the circle goes with it. */
  downloadState?: DownloadCircleState;
  /** Queues the item if it is not held yet; a held item stays put and reports itself. */
  onToggleDownload?: () => Promise<boolean>;
  /** Omit unless an in-progress recording can be stopped; the write deletes its timer. */
  onStopRecording?: () => Promise<boolean>;
  /** Actions past the panel's two CTAs, after the toggles. Each confirms or navigates on its own. */
  extras?: InfoExtraAction[];
}

export type InfoExtraAction = {
  key: string;
  /** What the press does, shown under the circle. */
  label: string;
  destructive?: boolean;
  onPress: () => void;
} & ({ icon: keyof typeof Ionicons.glyphMap; symbol?: never } | { /** An SF Symbol name, drawn in place of an Ionicon. */ symbol: string; icon?: never });

/** Slot and circle sizes for one line of `width`: slots widen up to MAX_SLOT with room to spare, and on touch narrow down to MIN_CIRCLE before the row wraps at full size. */
export function fittedSlot(width: number, count: number): { slot: number; circle: number } {
  const share = count > 0 && width > 0 ? Math.floor(width / count) : SLOT;
  if (share >= SLOT) return { slot: Math.min(MAX_SLOT, share), circle: CIRCLE };
  if (IS_TV || share - 4 < MIN_CIRCLE) return { slot: SLOT, circle: CIRCLE };
  return { slot: share, circle: share - 4 };
}

/** Touch: whether `count` full-size slots and the gap between the toggles and the actions fit one line of `width`. */
export function sharesOneLine(width: number, count: number): boolean {
  return count * SLOT + GROUP_GAP <= width;
}

/** The label broken at the space nearest its middle; a label with no space comes back whole. */
export function twoLines(label: string): string {
  const middle = label.length / 2;
  let at = -1;
  for (let i = label.indexOf(" "); i !== -1; i = label.indexOf(" ", i + 1)) {
    if (at === -1 || Math.abs(i - middle) < Math.abs(at - middle)) at = i;
  }
  return at === -1 ? label : `${label.slice(0, at)}\n${label.slice(at + 1)}`;
}

export type DownloadCircleState = "none" | "queued" | "downloading" | "paused" | "ready" | "failed";

interface ToggleCircle {
  key: "favorite" | "watched" | "progress";
  /** SF Symbol names: Ionicons has no slashed bookmark, so both states of every toggle come from one family. */
  icon: string;
  offIcon: string;
  selected: boolean;
  label: string;
  /** The write the press makes; `done` is what the caption reports when it lands. */
  run: () => boolean | Promise<boolean>;
  done: string;
}

/**
 * Per state: the press it names and what the caption reports afterwards. An empty report is a
 * press that leaves for the Downloads tab; a held item goes nowhere and says so.
 *
 * One bare arrow throughout, always lit: the button is the circle, so a ringed glyph draws a
 * ring inside a ring, and a dim rest state would read as unavailable on an action that is not
 * a toggle. State lives in the label.
 */
const downloadCopy = (): Record<DownloadCircleState, { label: string; done: string }> => ({
  none: { label: t("info.download"), done: "" },
  queued: { label: t("info.showInDownloads"), done: "" },
  downloading: { label: t("info.showInDownloads"), done: "" },
  paused: { label: t("info.showInDownloads"), done: "" },
  ready: { label: t("info.downloaded"), done: t("info.savedOffline") },
  failed: { label: t("info.retryDownload"), done: "" },
});

/**
 * The panel's secondary controls: one circle per control, toggles first, each holding its
 * icon with what its next press does underneath. Only the focused circle is filled.
 *
 * The caption under the row is empty until a press, then reports what just happened.
 */
type ActionKey = "favorite" | "watched" | "progress" | "download" | "stop" | `extra:${string}`;

export function InfoActionRow({
  isFavorite = false,
  isPlayed = false,
  read = false,
  cleared = false,
  onToggleFavorite,
  onToggleWatched,
  onToggleProgress,
  downloadState,
  onToggleDownload,
  onStopRecording,
  extras = [],
}: InfoActionRowProps) {
  // Which circle holds focus, never the label itself: tvOS fires the outgoing blur AFTER the
  // incoming focus, so a shared string gets wiped by the button focus just left.
  const [focused, setFocused] = useState<ActionKey | null>(null);
  const { accent, onAccent } = useCardPalette();
  const [message, setMessage] = useState<{ text: string; failed: boolean } | null>(null);
  const [rowWidth, setRowWidth] = useState(0);
  const messageTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => (messageTimer.current ? clearTimeout(messageTimer.current) : undefined), []);

  const report = useCallback((text: string, failed = false) => {
    setMessage({ text, failed });
    // The caption is hidden from assistive tech, so the report has to be spoken: a screen
    // reader stays on the button it just pressed and would never reach the text.
    AccessibilityInfo.announceForAccessibility(text);
    if (messageTimer.current) clearTimeout(messageTimer.current);
    messageTimer.current = setTimeout(() => setMessage(null), MESSAGE_MS);
  }, []);

  const blur = useCallback((key: ActionKey) => setFocused((current) => (current === key ? null : current)), []);
  // A stopped recording's circle stays, spent, until focus leaves it: unmounting the focused view
  // would throw tvOS focus off the row.
  const stopSpent = !onStopRecording && focused === "stop";

  // Labels state the press, not the noun, so the caption reads the same way the row acts.
  const favoriteLabel = isFavorite ? t("info.removeFavorite") : t("info.addFavorite");
  const watchedLabel = read ? (isPlayed ? t("info.markUnread") : t("info.markRead")) : isPlayed ? t("info.markUnwatched") : t("info.markWatched");
  const watchedDone = read ? (isPlayed ? t("info.markedUnread") : t("info.markedRead")) : isPlayed ? t("info.markedUnwatched") : t("info.markedWatched");
  const progressLabel = cleared ? t("info.restoreProgress") : t("info.clearProgress");
  const download = downloadCopy()[downloadState ?? "none"];

  // Awaited: reporting before the write lands claims a success the server can still refuse,
  // and a glyph this small cannot contradict the caption afterwards.
  const press = (run: () => boolean | Promise<boolean>, done: string) => async () => {
    const ok = await run();
    // An empty `done` is an action that navigates: the caption would be reporting to a screen
    // that is already leaving.
    if (ok && !done) return;
    // One line for every write the server refused; the glyph has already rolled back.
    report(ok ? done : t("info.couldNotReachServer"), !ok);
  };

  const glyph = (key: ActionKey, name: keyof typeof Ionicons.glyphMap, ink: string, alarm = false) => (
    <Ionicons name={name} size={ICON} color={focused === key ? (alarm ? COLORS.TEXT_PRIMARY : onAccent) : ink} />
  );
  const symbol = (key: ActionKey, name: string) => <SfSymbolIcon name={name} size={ICON} color={focused === key ? onAccent : accent} />;
  const circleFor = (key: ActionKey, alarm = false) => ({ ...circleStyle, backgroundColor: focused === key ? (alarm ? COLORS.DESTRUCTIVE : accent) : REST_FILL });
  // Actions carry the pill CTA's border; toggles never do.
  const actionFor = (key: ActionKey, alarm = false) => ({ ...circleFor(key, alarm), borderWidth: BUTTON_BORDER_WIDTH, borderColor: alarm ? COLORS.DESTRUCTIVE : accent });
  const labelFor = (key: ActionKey, label: string) => (
    <Text style={[styles.label, { maxWidth: fitted.slot - (fitted.slot >= SLOT ? LABEL_GAP : 4) }, focused === key && styles.labelFocused]} numberOfLines={2}>
      {twoLines(label)}
    </Text>
  );

  const toggles: ToggleCircle[] = [
    ...(onToggleFavorite
      ? [
          {
            key: "favorite" as const,
            icon: "heart.fill",
            offIcon: "heart.slash",
            selected: isFavorite,
            label: favoriteLabel,
            run: onToggleFavorite,
            done: isFavorite ? t("info.removedFavorite") : t("info.addedFavorite"),
          },
        ]
      : []),
    ...(onToggleWatched
      ? [
          {
            key: "watched" as const,
            icon: "eye.fill",
            offIcon: "eye.slash",
            selected: isPlayed,
            label: watchedLabel,
            run: onToggleWatched,
            done: watchedDone,
          },
        ]
      : []),
    // On while the position stands; a cleared one is off until restored.
    ...(onToggleProgress
      ? [
          {
            key: "progress" as const,
            icon: "bookmark.fill",
            offIcon: "bookmark.slash",
            selected: !cleared,
            label: progressLabel,
            run: onToggleProgress,
            done: cleared ? t("info.progressRestored") : t("info.progressCleared"),
          },
        ]
      : []),
  ];

  const count = toggles.length + (onStopRecording || stopSpent ? 1 : 0) + (onToggleDownload && downloadState ? 1 : 0) + extras.length;
  const firstAction: ActionKey | undefined =
    toggles.length === 0 ? undefined : onStopRecording || stopSpent ? "stop" : onToggleDownload && downloadState ? "download" : extras[0] && `extra:${extras[0].key}`;
  const actionCount = count - toggles.length;
  // Touch lays the toggles and the actions out as two groups: side by side when one line holds both at full size, the actions wrapped below otherwise.
  const grouped = !IS_TV && toggles.length > 0 && actionCount > 0;
  const gap = IS_TV && firstAction ? GROUP_GAP : 0;
  const fitted = !grouped ? fittedSlot(rowWidth - gap, count) : sharesOneLine(rowWidth, count) ? fittedSlot(rowWidth - GROUP_GAP, count) : fittedSlot(rowWidth, Math.max(toggles.length, actionCount));
  const slotStyle = [styles.slot, { width: fitted.slot }];
  const actionSlot = (key: ActionKey) => (key === firstAction ? [...slotStyle, { marginLeft: gap }] : slotStyle);
  const circleStyle = { ...styles.circle, width: fitted.circle, height: fitted.circle, minHeight: fitted.circle };

  const toggleGroup = toggles.map((toggle) => (
    <View key={toggle.key} style={slotStyle}>
      <FocusableButton
        variant="secondary"
        style={circleFor(toggle.key)}
        icon={symbol(toggle.key, toggle.selected ? toggle.icon : toggle.offIcon)}
        accessibilityLabel={toggle.label}
        accessibilityState={{ selected: toggle.selected }}
        onFocus={() => setFocused(toggle.key)}
        onBlur={() => blur(toggle.key)}
        onPress={press(toggle.run, toggle.done)}
      />
      {labelFor(toggle.key, toggle.label)}
    </View>
  ));

  const actionGroup = (
    <>
      {(!!onStopRecording || stopSpent) && (
        // Always lit and red: one irreversible press, never a toggle. A bare glyph, since the
        // button is the circle (see the download arrow).
        <View style={actionSlot("stop")}>
          <FocusableButton
            variant="secondary"
            style={actionFor("stop", true)}
            icon={glyph("stop", "stop", COLORS.DESTRUCTIVE, true)}
            accessibilityLabel={t("liveTv.stopRecording")}
            accessibilityState={{ disabled: stopSpent }}
            onFocus={() => setFocused("stop")}
            onBlur={() => blur("stop")}
            onPress={onStopRecording ? press(onStopRecording, t("liveTv.recordingStopped")) : undefined}
          />
          {labelFor("stop", t("liveTv.stopRecording"))}
        </View>
      )}
      {!!onToggleDownload && !!downloadState && (
        // Always lit: this is an action, not a toggle. Every state it renders in is a press
        // worth making, "none" most of all. Failure takes the ink; the label carries state.
        <View style={actionSlot("download")}>
          <FocusableButton
            variant="secondary"
            style={actionFor("download", downloadState === "failed")}
            icon={glyph("download", "arrow-down", downloadState === "failed" ? COLORS.DESTRUCTIVE : accent, downloadState === "failed")}
            accessibilityLabel={download.label}
            accessibilityState={{ selected: downloadState === "ready" }}
            onFocus={() => setFocused("download")}
            onBlur={() => blur("download")}
            onPress={press(onToggleDownload, download.done)}
          />
          {labelFor("download", download.label)}
        </View>
      )}
      {extras.map((extra) => {
        const key = `extra:${extra.key}` as const;
        return (
          <View key={extra.key} style={actionSlot(key)}>
            <FocusableButton
              variant="secondary"
              style={actionFor(key, extra.destructive)}
              icon={extra.symbol !== undefined ? symbol(key, extra.symbol) : glyph(key, extra.icon, extra.destructive ? COLORS.DESTRUCTIVE : accent, extra.destructive)}
              accessibilityLabel={extra.label}
              onFocus={() => setFocused(key)}
              onBlur={() => blur(key)}
              onPress={extra.onPress}
            />
            {labelFor(key, extra.label)}
          </View>
        );
      })}
    </>
  );

  return (
    <View style={styles.wrap} onLayout={(event) => setRowWidth(event.nativeEvent.layout.width)}>
      {grouped ? (
        <View style={styles.groups}>
          <View style={styles.row}>{toggleGroup}</View>
          <View style={styles.row}>{actionGroup}</View>
        </View>
      ) : (
        <View style={styles.row}>
          {toggleGroup}
          {actionGroup}
        </View>
      )}
      {/* Height is reserved, so the panel never reflows when a report comes and goes. */}
      <Text
        style={[styles.caption, message && (message.failed ? styles.captionFailed : styles.captionStatus)]}
        numberOfLines={1}
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants">
        {message?.text}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  // Capped at the panel's width, so circles past it wrap to a centred second line instead of
  // hanging off both sides (iPhone Duo's closed screen, beside its side column). It spans
  // that width, which the slots are fitted to.
  wrap: {
    alignSelf: "stretch",
    alignItems: "center",
    maxWidth: "100%",
  },
  // Touch: five slots narrow to 63pt to share a 375pt iPhone's 319 of card.
  row: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "center",
  },
  groups: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "center",
    columnGap: GROUP_GAP,
    rowGap: ROW_GAP,
  },
  slot: {
    width: SLOT,
    alignItems: "center",
  },
  // Shape and no border; the fill is set per focus. minHeight has to be restated or styles.button's CONTROL_HEIGHT floor wins.
  circle: {
    width: CIRCLE,
    height: CIRCLE,
    minWidth: 0,
    minHeight: CIRCLE,
    paddingVertical: 0,
    paddingHorizontal: 0,
    borderWidth: 0,
  },
  label: {
    marginTop: IS_TV ? 10 : 4,
    fontSize: LABEL,
    fontWeight: "600",
    color: COLORS.TEXT_SECONDARY,
    textAlign: "center",
  },
  labelFocused: {
    color: COLORS.TEXT_PRIMARY,
  },
  caption: {
    height: IS_TV ? 30 : 20,
    lineHeight: IS_TV ? 30 : 20,
    marginTop: IS_TV ? 10 : 6,
    fontSize: IS_TV ? 20 : 13,
    color: COLORS.TEXT_SECONDARY,
    textAlign: "center",
  },
  captionStatus: {
    color: COLORS.SUCCESS,
  },
  captionFailed: {
    color: COLORS.DESTRUCTIVE_SOFT,
  },
});
