import { COLORS } from "@/constants/colors";
import { BACKDROP_HEADING_TEXT } from "@/constants/textStyles";
import { themedStyles } from "@/hooks/useCardPalette";
import { withAlpha } from "@/utils/color";
import { Platform, StyleSheet } from "react-native";

import { CONTENT_EDGE_PHONE, CONTROL_HEIGHT, RECESS_EDGE } from "@/constants/app";

export const IS_PAD = !Platform.isTV && Platform.OS === "ios" && Platform.isPad;
const pick = (tv: number, pad: number, phone: number) => (Platform.isTV ? tv : IS_PAD ? pad : phone);

export function sideInsets(insets: { left: number; right: number }, base = 0) {
  return Platform.isTV ? null : { paddingLeft: base + insets.left, paddingRight: base + insets.right };
}

// Row heights are summed from these, never measured, so a row's text needs a fixed lineHeight.
export const ROW_PADDING_V = Platform.isTV ? 28 : 12;
export const ROW_CONTENT_MIN_HEIGHT = Platform.isTV ? 44 : 28;

export const LIST_ROW_HEIGHT = ROW_PADDING_V * 2 + ROW_CONTENT_MIN_HEIGHT;

export const TITLE_LINE_HEIGHT = pick(36, 26, 24);

export const DETAIL_LINE_HEIGHT = pick(26, 18, 16);
const TITLE_GAP = 2;

export const MARK_WIDTH = Platform.isTV ? 40 : 28;
export const MARK_HEIGHT = Platform.isTV ? 22 : 16;

export const DETAIL_ROW_HEIGHT = ROW_PADDING_V * 2 + TITLE_LINE_HEIGHT + TITLE_GAP + DETAIL_LINE_HEIGHT;

export const SUBTITLE_LINE_HEIGHT = pick(26, 17, 16);
export const SUBTITLE_GAP = Platform.isTV ? 4 : 1;

export const SERVER_ROW_HEIGHT = ROW_PADDING_V * 2 + TITLE_LINE_HEIGHT + TITLE_GAP + SUBTITLE_GAP + SUBTITLE_LINE_HEIGHT;

const VISIBLE_SERVER_ROWS = Platform.isTV ? 2 : 4;

export const AVATAR_SIZE = Platform.isTV ? 96 : 56;
export const AVATAR_CELL_WIDTH = Platform.isTV ? 140 : 76;
export const AVATAR_CAPTION_LINE = pick(24, 17, 16);
export const AVATAR_SUBCAPTION_LINE = pick(20, 15, 14);
export const STRIP_INSET = Platform.isTV ? 25 : 13;
export const PEOPLE_PANEL_WIDTH = AVATAR_CELL_WIDTH + STRIP_INSET * 2;

const VISIBLE_CREDIT_ROWS = Platform.isTV ? 5 : 8;

export const POSTER_MARK_SIDE = pick(64, 46, 42);

export function scaledPosterRowHeight(fontScale: number): number {
  const text = TITLE_LINE_HEIGHT * fontScale + TITLE_GAP + DETAIL_LINE_HEIGHT * fontScale;
  return ROW_PADDING_V * 2 + Math.max(POSTER_MARK_SIDE, text);
}

const VISIBLE_DEMO_CREDIT_ROWS = Platform.isTV ? 6 : 8;
export const POSTER_ROW_HEIGHT = ROW_PADDING_V * 2 + POSTER_MARK_SIDE;

const { LIP_TOP, LIP_BOTTOM, RIM, RIM_LEFT, RIM_RIGHT } = RECESS_EDGE;
const RIM_SIDES = `${RIM_LEFT}, ${RIM_RIGHT}`;

const goldRowShadows = StyleSheet.create(
  Object.fromEntries(
    [false, true].flatMap((first) =>
      [false, true].flatMap((last) =>
        [false, true].map((flushRight) => [`${first}-${last}-${flushRight}`, { boxShadow: [first && LIP_TOP, last && LIP_BOTTOM, RIM_LEFT, !flushRight && RIM_RIGHT].filter(Boolean).join(", ") }]),
      ),
    ),
  ),
);

export function goldRowShadow(first: boolean, last: boolean, flushRight: boolean) {
  return goldRowShadows[`${first}-${last}-${flushRight}`];
}

export const useSettingsAccentStyles = themedStyles((palette) => ({
  listItemFocused: {
    backgroundColor: palette.accent,
  },
  listItemTitleFocused: {
    color: palette.ink,
  },
  listItemSubtitleFocused: {
    color: withAlpha(palette.ink, 0.75),
  },
  listItemFocusedSelected: {
    backgroundColor: palette.accentFocused,
  },
  listItemPressed: {
    backgroundColor: palette.accentDeep,
  },
}));

export const ADD_ROW_PADDING_V = Platform.isTV ? 20 : 8;
export const ADD_SERVER_ROW_HEIGHT = ADD_ROW_PADDING_V * 2 + CONTROL_HEIGHT;

/** Scroll padding included. */
export const TV_PUSHED_HEADER_TOP = 117;

export const settingsStyles = StyleSheet.create({
  screenContainer: {
    flex: 1,
  },
  scrollView: {
    flex: 1,
  },
  scrollContent: {
    paddingTop: pick(4, 20, 8),
    paddingBottom: Platform.isTV ? 60 : 40,
    alignItems: "center",
  },
  connectCentered: {
    flexGrow: 1,
    justifyContent: "center",
    paddingTop: 0,
  },
  contentContainer: {
    width: "100%",
    maxWidth: Platform.isTV ? 1000 : 600,
    paddingHorizontal: Platform.isTV ? 60 : CONTENT_EDGE_PHONE,
  },
  sectionHeader: {
    paddingHorizontal: Platform.isTV ? 16 : 16,
    paddingTop: Platform.isTV ? 16 : 10,
    paddingBottom: Platform.isTV ? 12 : 8,
  },
  screenTitle: {
    fontSize: 28,
    fontWeight: "700",
    ...BACKDROP_HEADING_TEXT,
    marginBottom: 18,
  },
  sectionHeaderFirst: {
    paddingTop: 8,
  },
  connectHeaderSpacing: {
    marginTop: Platform.isTV ? 32 : 12,
  },
  connectPushedHeaderSpacing: {
    marginTop: TV_PUSHED_HEADER_TOP - 20,
  },
  connectNarrow: {
    maxWidth: 760,
  },
  sectionHeaderText: {
    fontSize: Platform.isTV ? 28 : 16,
    fontWeight: "600",
    ...BACKDROP_HEADING_TEXT,
    letterSpacing: -0.08,
  },
  // The inset shadow stays on the container: on tvOS nothing may be drawn above a focusable.
  section: {
    backgroundColor: COLORS.SURFACE,
    borderRadius: Platform.isTV ? 32 : 32,
    overflow: "hidden",
    marginBottom: Platform.isTV ? 32 : 12,
    boxShadow: `${LIP_TOP}, ${LIP_BOTTOM}, ${RIM}`,
  },
  sectionCapped: {
    borderTopLeftRadius: 0,
    borderTopRightRadius: 0,
    boxShadow: `${LIP_BOTTOM}, ${RIM_SIDES}`,
  },
  serverListScrollable: {
    maxHeight: SERVER_ROW_HEIGHT * VISIBLE_SERVER_ROWS,
  },
  creditsScrollable: {
    maxHeight: Math.round(DETAIL_ROW_HEIGHT * VISIBLE_CREDIT_ROWS),
  },
  demoCreditsScrollable: {
    maxHeight: Math.round(POSTER_ROW_HEIGHT * VISIBLE_DEMO_CREDIT_ROWS),
  },
  // Phone only: drawn above the rows.
  sectionInnerShadow: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    borderRadius: 32,
    pointerEvents: "none",
    boxShadow: `${Platform.isTV ? "inset 0 10px 10px rgba(0,0,0,0.55)" : "inset 0 6px 6px rgba(0,0,0,0.55)"}, ${LIP_BOTTOM}, ${RIM}`,
  },
  // Phone only: drawn above the rows. The section under it already has the bottom lip and the rim.
  sectionTopShadow: {
    position: "absolute",
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    borderRadius: 32,
    pointerEvents: "none",
    boxShadow: "inset 0 4px 5px rgba(0,0,0,0.35)",
  },
  // An opaque row hides the section's shadow, so it draws the parts it covers.
  rowShadowTop: {
    boxShadow: `${LIP_TOP}, ${RIM_SIDES}`,
  },
  rowShadowBottom: {
    boxShadow: `${LIP_BOTTOM}, ${RIM_SIDES}`,
  },
  rowShadowTopBottom: {
    boxShadow: `${LIP_TOP}, ${LIP_BOTTOM}, ${RIM_SIDES}`,
  },
  rowShadowSides: {
    boxShadow: RIM_SIDES,
  },
  sectionNote: {
    backgroundColor: COLORS.SURFACE_SUNKEN,
    paddingHorizontal: Platform.isTV ? 32 : 20,
    paddingVertical: Platform.isTV ? 26 : 16,
    fontSize: Platform.isTV ? 18 : 12,
    lineHeight: Platform.isTV ? 26 : 17,
    color: COLORS.TEXT_TERTIARY,
  },
  noteShadow: {
    boxShadow: `${Platform.isTV ? "inset 0 9px 12px -2px rgba(0,0,0,0.6)" : "inset 0 6px 8px -1px rgba(0,0,0,0.6)"}, ${LIP_BOTTOM}, ${RIM_SIDES}`,
  },
  noteShadowTop: {
    boxShadow: `${Platform.isTV ? "inset 0 9px 12px -2px rgba(0,0,0,0.6)" : "inset 0 6px 8px -1px rgba(0,0,0,0.6)"}, ${RIM_SIDES}`,
  },
  sectionMain: {
    marginRight: PEOPLE_PANEL_WIDTH,
  },
  listDivider: {
    height: StyleSheet.hairlineWidth,
    backgroundColor: COLORS.SURFACE_MUTED,
    marginHorizontal: Platform.isTV ? 32 : 20,
    marginVertical: Platform.isTV ? 12 : 8,
  },
  listItem: {
    backgroundColor: "transparent",
    paddingHorizontal: Platform.isTV ? 32 : 20,
    paddingVertical: ROW_PADDING_V,
    marginHorizontal: Platform.isTV ? 0 : 0,
  },
  listItemFirst: {
    borderTopLeftRadius: 32,
    borderTopRightRadius: 32,
    paddingTop: Platform.isTV ? ROW_PADDING_V : ROW_PADDING_V + 4,
  },
  formCard: {
    paddingVertical: Platform.isTV ? 18 : 12,
  },
  formRow: {
    paddingHorizontal: Platform.isTV ? 32 : 22,
    paddingVertical: Platform.isTV ? 24 : 18,
  },
  listItemLast: {
    borderBottomWidth: 0,
    borderBottomLeftRadius: 32,
    borderBottomRightRadius: 32,
    paddingBottom: Platform.isTV ? ROW_PADDING_V : ROW_PADDING_V + 4,
  },
  listItemContent: {
    flexDirection: "row",
    alignItems: "flex-start",
    justifyContent: "space-between",
    minHeight: ROW_CONTENT_MIN_HEIGHT,
    gap: Platform.isTV ? 16 : 12,
  },
  listItemLeft: {
    flex: 1,
  },
  listItemTitle: {
    fontSize: pick(30, 19, 17),
    lineHeight: TITLE_LINE_HEIGHT,
    fontWeight: "400",
    color: COLORS.TEXT_PRIMARY,
  },
  listItemTitleStacked: {
    marginBottom: TITLE_GAP,
  },
  listItemSubtitle: {
    color: COLORS.TEXT_SECONDARY,
    fontSize: Platform.isTV ? 28 : 18,
  },
  inputContainer: {
    gap: Platform.isTV ? 12 : 8,
  },
  inputLabel: {
    fontSize: Platform.isTV ? 26 : 15,
    fontWeight: "500",
    color: COLORS.TEXT_SECONDARY,
    paddingLeft: 10,
  },
  inputHint: {
    fontSize: Platform.isTV ? 26 : 15,
    color: COLORS.ACCENT,
    marginTop: 6,
  },
  textInput: {
    width: "100%",
    flex: 1,
    backgroundColor: "transparent",
    paddingHorizontal: Platform.isTV ? 28 : 20,
    fontSize: Platform.isTV ? 28 : 20,
    color: COLORS.TEXT_PRIMARY,
  },
  buttonGroup: {
    gap: Platform.isTV ? 16 : 12,
    marginTop: Platform.isTV ? 24 : 16,
    marginBottom: Platform.isTV ? 8 : 0,
  },
  secondaryActions: {
    flexDirection: "row",
    justifyContent: "center",
    alignItems: "center",
    flexWrap: "wrap",
    gap: Platform.isTV ? 40 : 16,
    marginTop: Platform.isTV ? 20 : 12,
  },
  fullWidthButton: {
    width: "100%",
    maxWidth: Platform.isTV ? 360 : 340,
    marginHorizontal: "auto" as unknown as number,
  },
});
