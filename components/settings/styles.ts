import { COLORS } from "@/constants/colors";
import { BACKDROP_HEADING_TEXT } from "@/constants/textStyles";
import { themedStyles } from "@/hooks/useCardPalette";
import { withAlpha } from "@/utils/color";
import { Platform, StyleSheet } from "react-native";

import { CONTENT_EDGE_PHONE, CONTROL_HEIGHT, RECESS_EDGE } from "@/constants/app";

/** iPad draws the phone layout at a tablet's viewing distance, so its rows take a step up in type. */
export const IS_PAD = !Platform.isTV && Platform.OS === "ios" && Platform.isPad;
const pick = (tv: number, pad: number, phone: number) => (Platform.isTV ? tv : IS_PAD ? pad : phone);

/**
 * Phone: each side's own safe-area inset, uneven where iPhone Duo puts its bars in a side column.
 * `base` is horizontal padding the style already carries, kept on top of the inset.
 */
export function sideInsets(insets: { left: number; right: number }, base = 0) {
  return Platform.isTV ? null : { paddingLeft: base + insets.left, paddingRight: base + insets.right };
}

// Row metrics live outside the sheet so a row's height can be computed rather
// than measured. StyleSheet.create returns opaque ids, and anything that needs
// to animate a row into view can't wait on an onLayout from a subtree that is
// hidden until the animation starts.
export const ROW_PADDING_V = Platform.isTV ? 28 : 12;
export const ROW_CONTENT_MIN_HEIGHT = Platform.isTV ? 44 : 28;

/** Height of a plain single-line list row (no subtitle): padding plus the pinned content line. */
export const LIST_ROW_HEIGHT = ROW_PADDING_V * 2 + ROW_CONTENT_MIN_HEIGHT;

/** A row's title line, pinned so a two-line text column measures the same on every row. */
export const TITLE_LINE_HEIGHT = pick(36, 26, 24);

// --- Video Quality rows ---
// A quality row stacks a label over a description, so its content column (both lines plus
// the label's 2pt gap) is taller than ROW_CONTENT_MIN_HEIGHT and that floor never binds:
// LIST_ROW_HEIGHT does not describe these rows. Their line heights are pinned rather than
// left to the font's own metrics, which is what makes QUALITY_ROW_HEIGHT arithmetic instead
// of an estimate, and the credits list's height cap is derived from it. Both land within a
// point of what SF renders at these sizes, so pinning them moves nothing on screen. Applied in
// StreamingQuality and app/licenses.tsx; the shared listItemSubtitle stays unpinned because
// ServerRow resizes the subtitle and would inherit the wrong leading.
export const QUALITY_TITLE_LINE_HEIGHT = TITLE_LINE_HEIGHT;
// The description runs at the shared subtitle size (qualityDescription in
// quality.tsx), pinned so the row-height arithmetic holds.
export const QUALITY_SUBTITLE_LINE_HEIGHT = pick(26, 18, 16);
const TITLE_GAP = 2; // listItemTitle's marginBottom

// The quality list's leading mark box. Wider than the shared 32/22 glyph column
// the other sections use: five meter bars have to stay legible inside it.
export const MARK_WIDTH = Platform.isTV ? 40 : 28;
export const MARK_HEIGHT = Platform.isTV ? 22 : 16;

/** Exact height of one Video Quality row: 120 on TV, 70 on iPad, 66 on phone. */
export const QUALITY_ROW_HEIGHT = ROW_PADDING_V * 2 + QUALITY_TITLE_LINE_HEIGHT + TITLE_GAP + QUALITY_SUBTITLE_LINE_HEIGHT;

/** A row's subtitle line (ListRow), pinned so a title-over-subtitle row's height is arithmetic. */
export const SUBTITLE_LINE_HEIGHT = pick(26, 17, 16);
/** ListRow's subtitle marginTop. */
export const SUBTITLE_GAP = Platform.isTV ? 4 : 1;

/** Exact height of a server row (name over url): 124 on TV, 68 on iPad, 67 on phone. */
export const SERVER_ROW_HEIGHT = ROW_PADDING_V * 2 + TITLE_LINE_HEIGHT + TITLE_GAP + SUBTITLE_GAP + SUBTITLE_LINE_HEIGHT;

// TV shows two whole server rows so the people strip under the list stays on screen.
const VISIBLE_SERVER_ROWS = Platform.isTV ? 2 : 4;

// --- People strip ---
/** The round avatar of a saved sign-in in the strip over the server list, and its two captions. */
export const AVATAR_SIZE = Platform.isTV ? 96 : 56;
export const AVATAR_CELL_WIDTH = Platform.isTV ? 140 : 76;
export const AVATAR_CAPTION_LINE = pick(24, 17, 16);
export const AVATAR_SUBCAPTION_LINE = pick(20, 15, 14);
/** Air between the strip's edge and its first cell. */
export const STRIP_INSET = Platform.isTV ? 25 : 13;
/** TV: the people column on the card's right side, one cell wide plus its insets. */
export const PEOPLE_PANEL_WIDTH = AVATAR_CELL_WIDTH + STRIP_INSET * 2;

// Open Source caps its package list at whole rows so the source notice stays on screen.
// Each row uses the quality list's pinned leading and QUALITY_ROW_HEIGHT.
const VISIBLE_CREDIT_ROWS = Platform.isTV ? 5 : 8;

// --- Downloads rows ---
// The list holds whatever is on the device and an expanded folder adds its members inline, so it
// caps and scrolls like the two above. Whole rows on both platforms, no part-row peek.
const VISIBLE_DOWNLOAD_ROWS = Platform.isTV ? 4 : 8;

// A downloads row stacks a name over its size or progress. Its two line heights are pinned in
// app/(tabs)/downloads.tsx so DOWNLOAD_ROW_HEIGHT is arithmetic rather than an estimate.
export const DOWNLOAD_TITLE_LINE_HEIGHT = TITLE_LINE_HEIGHT;
export const DOWNLOAD_SUBTITLE_LINE_HEIGHT = pick(26, 18, 16);

/** The artwork a downloads row leads with. Square, and the row's height floor. */
export const POSTER_MARK_SIDE = pick(64, 46, 42);

/**
 * Exact height of one Downloads row at a given text scale: 120 on TV, 70 on iPad, 66 on phone at rest.
 * Padding and the gap are layout, so only the two line heights take the scale, and below 1
 * the artwork is the taller of the two columns.
 */
export function downloadRowHeight(fontScale: number): number {
  const text = DOWNLOAD_TITLE_LINE_HEIGHT * fontScale + TITLE_GAP + DOWNLOAD_SUBTITLE_LINE_HEIGHT * fontScale;
  return ROW_PADDING_V * 2 + Math.max(POSTER_MARK_SIDE, text);
}

export const DOWNLOAD_ROW_HEIGHT = downloadRowHeight(1);

/** The capped list's own height, which is what a row has to be centred against. */
export function downloadsListHeight(fontScale: number): number {
  return Math.round(downloadRowHeight(fontScale) * VISIBLE_DOWNLOAD_ROWS);
}

export const DOWNLOADS_LIST_HEIGHT = downloadsListHeight(1);

// Demo credits rows are poster-led like downloads rows and pin the same lines, so the
// artwork is the content height. The screen fits whole rows to the measured height; this
// count only sizes the first frame, before the screen has measured itself.
const VISIBLE_DEMO_CREDIT_ROWS = Platform.isTV ? 6 : 8;
export const POSTER_ROW_HEIGHT = ROW_PADDING_V * 2 + POSTER_MARK_SIDE;

// Parts of the section card's inset shadow (see `section`), split out so an
// opaquely-filled row can re-paint exactly the parts it covers. The side
// shading uses x-offsets with a negative spread so it stays off the row's
// top/bottom edges, and runs wider and darker than the card's hairline rim:
// over a saturated gold fill a faint 1–2px fade does not read at all.
const { LIP_TOP, LIP_BOTTOM, RIM, RIM_LEFT, RIM_RIGHT } = RECESS_EDGE;
const RIM_SIDES = `${RIM_LEFT}, ${RIM_RIGHT}`;

// What a gold row re-paints of the card's inset shadow: the lip at whichever card edge it sits
// on and the side rims. A row that meets the people panel instead of the card wall skips the
// right rim, so the row runs into the panel with no seam.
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

/**
 * The rows' accent states, in the theme's colour. Background lives on the Pressable itself, never on
 * an overlay: anything above a focusable on tvOS occludes it and the focus engine refuses to enter.
 */
export const useSettingsAccentStyles = themedStyles((palette) => ({
  // A row that goes somewhere, focused (and the quality list's selected row): the accent fill, ink to
  // match the focused card's title bar.
  listItemFocused: {
    backgroundColor: palette.accent,
  },
  listItemTitleFocused: {
    color: palette.ink,
  },
  // Same ink held back, so the subtitle stays secondary on the fill instead of matching the title.
  listItemSubtitleFocused: {
    color: withAlpha(palette.ink, 0.75),
  },
  // Focus resting on the quality list's already-selected row: a step lighter, so focus stays visible
  // on the row that wears the accent anyway.
  listItemFocusedSelected: {
    backgroundColor: palette.accentFocused,
  },
  // Press feedback: the same accent a step deeper.
  listItemPressed: {
    backgroundColor: palette.accentDeep,
  },
}));

// The Add Server slot holds a real field, not a label line, so it is taller than
// a plain row, the same way a field row is taller than a label row in a system
// grouped list. Both the CTA and the field are laid out at this one height, which
// is what keeps the swap between them from moving the rows underneath.
export const ADD_ROW_PADDING_V = Platform.isTV ? 20 : 8;
/** The field is a SunkenTextInput, so it stands a full control tall. */
export const ADD_SERVER_ROW_HEIGHT = ADD_ROW_PADDING_V * 2 + CONTROL_HEIGHT;

/** TV: a pushed screen's header top, scroll padding included, level with the Settings tab's under its bar. */
export const TV_PUSHED_HEADER_TOP = 117;

export const settingsStyles = StyleSheet.create({
  // Screen layout, shared by the Settings tab and the connect screens.
  screenContainer: {
    flex: 1,
  },
  scrollView: {
    flex: 1,
  },
  scrollContent: {
    // Matches the Search/Library title offset (the ScrollView's automatic inset adjustment
    // supplies the safe-area part); iPad adds room for the floating top tab bar.
    paddingTop: pick(4, 20, 8),
    paddingBottom: Platform.isTV ? 60 : 40,
    alignItems: "center",
  },
  // TV only, on the pushed login steps (quick connect, password): the form floats mid-screen.
  // flexGrow, not flex, so the content still scrolls once it outgrows the viewport.
  connectCentered: {
    flexGrow: 1,
    justifyContent: "center",
    paddingTop: 0,
  },
  // Phone padding is CONTENT_EDGE_PHONE, so a card's edge lands on the same line as a grid's
  // artwork rather than 6pt outside it.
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
  // Phone tab title (28pt, matching the Search tab); TV has no screen titles. Flush with the
  // container, which is the shared content line.
  screenTitle: {
    fontSize: 28,
    fontWeight: "700",
    color: COLORS.TEXT_PRIMARY,
    marginBottom: 18,
  },
  // The first section header sits tighter than a mid-list one: the title's own 18pt margin
  // above it already carries most of the gap.
  sectionHeaderFirst: {
    paddingTop: 8,
  },
  // Extra air above JELLYFIN SERVER on the logged-out surfaces: the Settings tab with no
  // server, and the full-screen stand-in the Home and Search tabs render in place of their
  // content. One section gap's worth (the same 32 / 12 that separates two cards), so the
  // first header sits as far off the top of the page as the sections sit off each other,
  // on TV especially, where there is no screen title between it and the tab bar.
  // Not on a step that centres its content (the pushed login steps on TV): a top margin there
  // would only shift the floating block up by half of itself.
  connectHeaderSpacing: {
    marginTop: Platform.isTV ? 32 : 12,
  },
  // TV, on a pushed route that covers the tab bar: the header lands where the Settings tab
  // puts it under the bar (measured 65pt lower than connectHeaderSpacing alone).
  connectPushedHeaderSpacing: {
    marginTop: TV_PUSHED_HEADER_TOP - 20,
  },
  // TV form steps (sign in): a field no wider than a name needs, the header on the card's edge.
  connectNarrow: {
    maxWidth: 760,
  },
  sectionHeaderText: {
    fontSize: Platform.isTV ? 28 : 16,
    fontWeight: "600",
    ...BACKDROP_HEADING_TEXT,
    letterSpacing: -0.08,
  },
  // Section (Grouped List)
  // The sunken look lives on the section itself: an inset boxShadow paints above
  // the background but below children, and the rows are transparent (see
  // listItem) so it shows through. No overlay view: anything rendered above a
  // focusable occludes it on tvOS and the focus engine refuses to enter.
  // The tight rim keeps the edge defined instead of reading as a faded vignette.
  section: {
    backgroundColor: COLORS.SURFACE,
    borderRadius: Platform.isTV ? 32 : 32,
    overflow: "hidden",
    // Phone: 12 + the next header's 10 top padding = 22 between sections.
    marginBottom: Platform.isTV ? 32 : 12,
    boxShadow: `${LIP_TOP}, ${LIP_BOTTOM}, ${RIM}`,
  },
  // The focused heading supplies the top corners and lip; the card continues below it.
  sectionCapped: {
    borderTopLeftRadius: 0,
    borderTopRightRadius: 0,
    boxShadow: `${LIP_BOTTOM}, ${RIM_SIDES}`,
  },
  // The destinations half of the JELLYFIN SERVER card, capped so the rows past
  // VISIBLE_SERVER_ROWS scroll instead of pushing the people strip off screen.
  serverListScrollable: {
    maxHeight: SERVER_ROW_HEIGHT * VISIBLE_SERVER_ROWS,
  },
  // The credits list, capped on the same rule: see VISIBLE_CREDIT_ROWS.
  creditsScrollable: {
    maxHeight: Math.round(QUALITY_ROW_HEIGHT * VISIBLE_CREDIT_ROWS),
  },
  // The Downloads list, capped on the same rule: see VISIBLE_DOWNLOAD_ROWS.
  downloadsScrollable: {
    maxHeight: DOWNLOADS_LIST_HEIGHT,
  },
  // The Demo credits list, capped on the same rule: see VISIBLE_DEMO_CREDIT_ROWS.
  demoCreditsScrollable: {
    maxHeight: Math.round(POSTER_ROW_HEIGHT * VISIBLE_DEMO_CREDIT_ROWS),
  },
  // Overlay variant of the section's inset shadow, for cards whose content
  // paints an opaque background above the container (the sunken text input's
  // field). Phone-only surfaces ONLY: on tvOS an overlay above a focusable
  // occludes it and kills focus, so the section cards carry the shadow on the
  // container itself instead (see section above).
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
  // Top lip only, for phone cards whose first child paints an opaque surface over
  // the container's own inset shadow (ConnectedSection's sunken tile bleeds past
  // the card's top edge). `section` still supplies the bottom lip and rim beneath
  // the transparent rows, so this deliberately repeats neither: stacking both
  // would darken the bottom edge. Phone-only, same tvOS rule as
  // sectionInnerShadow: never render it above a focusable.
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
  // Re-paints the card's inset shadow on an opaquely-filled row (gold ListRow
  // rows, video-info's artwork header): the section's own shadow paints below
  // children, so an opaque fill hides it. Every variant carries the side rim;
  // edge rows add the lip they cover. Carried by the row itself, never an
  // overlay, the tvOS occlusion rule above.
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
  // The band a card runs out into, a shade under the rows so it reads as a note and not as one
  // more row: the quality list's footer, the diagnostics log's header.
  sectionNote: {
    backgroundColor: COLORS.SURFACE_SUNKEN,
    // Text edge and air to match a row's: the note reads as the card running on, not as a
    // caption pasted under it.
    paddingHorizontal: Platform.isTV ? 32 : 20,
    paddingVertical: Platform.isTV ? 26 : 16,
    fontSize: Platform.isTV ? 18 : 12,
    lineHeight: Platform.isTV ? 26 : 17,
    color: COLORS.TEXT_TERTIARY,
  },
  // The step down into a sunken note (SectionFooter): a deep cast shadow across the top, then the
  // card's own bottom catch-light and side rims re-painted over the opaque band.
  noteShadow: {
    boxShadow: `${Platform.isTV ? "inset 0 9px 12px -2px rgba(0,0,0,0.6)" : "inset 0 6px 8px -1px rgba(0,0,0,0.6)"}, ${LIP_BOTTOM}, ${RIM_SIDES}`,
  },
  // A note heading its card: the same deep cast, thrown by the card's top edge, and the side rims.
  noteShadowTop: {
    boxShadow: `${Platform.isTV ? "inset 0 9px 12px -2px rgba(0,0,0,0.6)" : "inset 0 6px 8px -1px rgba(0,0,0,0.6)"}, ${RIM_SIDES}`,
  },
  // Separates the action rows (Scan Network, Add Server) from the server rows
  // below them in the connect list. Inset to the rows' text edge, like a grouped
  // list separator, so it reads as structure rather than as a broken row border.
  // TV: the rows keep clear of the people panel on the card's right side.
  sectionMain: {
    marginRight: PEOPLE_PANEL_WIDTH,
  },
  listDivider: {
    height: StyleSheet.hairlineWidth,
    backgroundColor: COLORS.SURFACE_MUTED,
    marginHorizontal: Platform.isTV ? 32 : 20,
    marginVertical: Platform.isTV ? 12 : 8,
  },
  // List Items
  // Transparent rows: the section card paints the surface, so the inset-shadow
  // overlay can render UNDER the rows and still show through. It must never sit
  // above them: on tvOS any view covering a focusable occludes it and the
  // focus engine refuses to enter (react-native-tvos reports
  // isUserInteractionEnabled YES for every plain view; pointerEvents can't opt out).
  listItem: {
    backgroundColor: "transparent",
    paddingHorizontal: Platform.isTV ? 32 : 20,
    // Phone rows were 29 top and bottom, which put ~82pt of height behind one
    // line of text and 58pt of dead air between neighbours. 12 lands a plain row
    // on the 52pt of a system grouped list; TV keeps the larger target.
    paddingVertical: ROW_PADDING_V,
    marginHorizontal: Platform.isTV ? 0 : 0,
  },
  listItemFirst: {
    borderTopLeftRadius: 32,
    borderTopRightRadius: 32,
  },
  // Form cards (login, add server) hold labelled fields, not tap targets, so they
  // don't want listItem's row height. The card supplies a thin lip and the rows
  // below supply their own padding, instead of stacking both.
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
  },
  // The floor pins a row's height to the label line rather than to whatever the
  // row happens to contain, so AddServerRow can swap its label for a text input
  // without the row (and everything under it) shifting by a point.
  // Top-aligned, not centred: the leading tile is sized to the text column and the
  // trailing mark centres itself on the row (ListRow).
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
  /** The 2pt between a title and the subtitle under it. */
  listItemTitleStacked: {
    marginBottom: 2,
  },
  listItemSubtitle: {
    color: COLORS.TEXT_SECONDARY,
    fontSize: Platform.isTV ? 28 : 18,
  },
  // Input Fields
  inputContainer: {
    gap: Platform.isTV ? 12 : 8,
  },
  // Sized a step under the field's own text (28 TV / 20 phone) so it reads as a
  // label rather than a heading. The container's gap owns the space beneath it,
  // a marginBottom here would stack on top of that and double the split.
  // Indented off the row's edge so it doesn't start flush against the card wall.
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
  // The field inside a SunkenTextInput. No background and no radius of its own:
  // the wrapper owns the shape, the height and the inset shadow, and an opaque
  // field would cover that shadow. Shared by every settings input so they can't
  // drift apart.
  textInput: {
    width: "100%",
    flex: 1,
    backgroundColor: "transparent",
    paddingHorizontal: Platform.isTV ? 28 : 20,
    fontSize: Platform.isTV ? 28 : 20,
    color: COLORS.TEXT_PRIMARY,
  },
  // Buttons
  buttonGroup: {
    gap: Platform.isTV ? 16 : 12,
    marginTop: Platform.isTV ? 24 : 16,
    marginBottom: Platform.isTV ? 8 : 0,
  },
  // The alternates under a primary CTA. They sit on one row as link-variant text
  // so the screen keeps a single pill: three same-width pills stacked read as
  // three equal choices, which is the opposite of the hierarchy here.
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
    // TV: Sign In alone (its alternates are glass pills); "Iniciar sesión" measures ~165pt at
    // 28pt semibold plus 104 of padding and border. Phone: one width for the connect flow's CTAs.
    maxWidth: Platform.isTV ? 360 : 340,
    marginHorizontal: "auto" as unknown as number,
  },
});
