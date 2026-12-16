# tvOS, iOS & Mac App Icons, Top Shelf, Splash Assets

## Quick Reference

**Category:** Deployment
**Keywords:** tvOS, iOS, Mac Catalyst, icons, top shelf, Apple TV, brand assets, imagestack, appiconset, tvos-assets, validation

iOS/tvOS app icons, Top Shelf images, and splash assets are generated **at prebuild time** by `tvos-assets/plugin`. The Mac Catalyst plugin derives the Mac icons from the generated iOS icon. The asset catalogs in `ios/`, `macos/` and `tvos/` are generated outputs.

## Related Documentation

- [`CLAUDE-apple-store-metadata.md`](./CLAUDE-apple-store-metadata.md) - Submission metadata and review notes
- `~/@keiver/tvos-assets` - the generator lib (CLI + programmatic API + Expo plugin)

---

## Pipeline

Source artwork lives in `assets/brand/`:

| File                         | Spec                                          | Role                  |
| ---------------------------- | --------------------------------------------- | --------------------- |
| `icon.png` (or `.svg`)       | Square, transparent bg, min 1024x1024 for PNG | The mark              |
| `background.png` (or `.svg`) | Min 2320x720, recommended 4640x1440+          | Field behind the mark |

Plugin config in `app.json` (listed after `expo-splash-screen` and `@react-native-tvos/config-tv`, in the slot the old `./plugins/withTVImageAssets` occupied):

```json
[
  "tvos-assets/plugin",
  {
    "icon": "./assets/brand/icon.png",
    "background": "./assets/brand/background.png",
    "color": "#F39C12",
    "darkColor": "#1C1C1E"
  }
]
```

Optional props: `iconDark`, `iconTinted` (iOS 18 appearance overrides; auto-derived otherwise), `layers.front/middle/back` (true parallax per-layer art), `iconBorderRadius`, `config` (full JSON config path).

At `npm run prebuild:tv` (`EXPO_TV=1`) the plugin generates into `ios/TomoTV/Images.xcassets/`:

- `AppIcon.brandassets/` — parallax imagestacks (App Icon 400x240 @1x/@2x, App Icon - App Store 1280x768) + Top Shelf imagesets (1920x720, 2320x720 wide, both @1x/@2x)
- `SplashScreenLogo.imageset/` + `SplashScreenBackground.colorset/`, from the `splash` prop, written in a finalized mod so they replace expo-splash-screen's output (its `imageWidth` does not size the logo)
- Sets tvOS `Info.plist` keys: `CFBundleIcons.CFBundlePrimaryIcon`, `TVTopShelfImage.TVTopShelfPrimaryImage(-Wide)`

At `npm run prebuild:ios` (no `EXPO_TV`) it generates:

- `AppIcon.appiconset/` — 1024x1024 light (opaque, icon on background), dark (transparent, Apple adds the gradient), tinted (grayscale) — replacing Expo's single-size icon
- Same splash logo/colorset

At `npm run prebuild:mac`, `plugins/withMacCatalyst.js` adds Mac icons to the
iOS app icon set: 16, 32, 128, 256 and 512 points at 1x and 2x, ten PNGs in all.
The finished catalog lives in `macos/TomoTV/Images.xcassets/`. `prebuild:all`
keeps each platform's catalog in its own generated directory.

To change the icon: replace files in `assets/brand/`, run prebuild. No manual asset editing.

## App Store artwork and videos

`applestore/listing/artwork.svg` is the one source for the store header, search results and universal stills and for the header and search results videos. The `appStore` block of `tvos-assets/plugin` in `app.json` holds the settings. Prebuild writes the results to `applestore/generated/listing/` (gitignored).

How the file is built:

- Each card is the icon with two words under it. Every word is one outlined path, `label-<word>`, placed on the cards by `<use>` in the `label-tile` pattern.
- First words fill with `url(#ink-name)`, second words with `url(#ink-client)`. Those gradients and the `ink` filter make a word fade as its card sinks, so keep the fill when you swap a word.
- The words are `applestore/fonts/ScienceGothic-CndBlk.ttf` at size 64 with 0.05 em tracking, font kerning on, centered on x = 0.
- The videos use `"rise": 20, "hold": 2`: a 20 s loop, with each card held fully up for 2 s.

### Change a caption word

Never draw a word by hand or assemble it from other words' letters: generate it from the font. Run this from the repo root with a scratch folder for `OUT` and `PNG`. It first redraws every word already in the file and stops unless all of them match exactly, so a wrong font or setting cannot get through.

```bash
SRC=applestore/listing/artwork.svg OUT=<scratch>/artwork.svg PNG=<scratch>/card.png OLD=SING NEW=SONG node --input-type=module <<'EOF'
import fs from "node:fs";
import sharp from "sharp";
import { loadFont } from "./scripts/appstore/typeset.mjs";

const { SRC, OUT, PNG, OLD, NEW } = process.env;
const font = loadFont("applestore/fonts/ScienceGothic-CndBlk.ttf");
const SIZE = 64;
const TRACKING = 0.05;

const pair = (...values) =>
  values
    .map((v, i) => {
      const text = String(Math.round(v * 10) / 10);
      return i > 0 && !text.startsWith("-") ? ` ${text}` : text;
    })
    .join("");

function pathData({ commands }) {
  let d = "";
  let at = "";
  let start = "";
  commands.forEach((c, i) => {
    if (c.type === "Z") return;
    const end = pair(c.x, c.y);
    const next = commands[i + 1]?.type;
    const closes = end === start && (next === undefined || next === "Z" || next === "M");
    if (c.type === "M") {
      d += `M${end}`;
      start = end;
    } else if (c.type === "L" && end !== at && !closes) d += `L${end}`;
    else if (c.type === "Q") d += `Q${pair(c.x1, c.y1, c.x, c.y)}`;
    else if (c.type === "C") d += `C${pair(c.x1, c.y1, c.x2, c.y2, c.x, c.y)}`;
    at = end;
  });
  return d;
}

function word(text) {
  const scale = SIZE / font.unitsPerEm;
  const glyphs = font.stringToGlyphs(text);
  const starts = [];
  let x = 0;
  glyphs.forEach((glyph, i) => {
    starts.push(x);
    x += glyph.advanceWidth * scale;
    if (i < glyphs.length - 1) x += font.getKerningValue(glyph, glyphs[i + 1]) * scale + TRACKING * SIZE;
  });
  return glyphs.map((glyph, i) => pathData(glyph.getPath(starts[i] - x / 2, 0, SIZE))).join("");
}

const idOf = (text) => `label-${text.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
let svg = fs.readFileSync(SRC, "utf8");
const labels = [...svg.matchAll(/<path id="label-([a-z0-9-]+)" d="([^"]+)"/g)];
const wrong = labels.filter(([, id, d]) => word(id.replaceAll("-", " ").toUpperCase()) !== d).map(([, id]) => id);
if (!labels.length || wrong.length) throw new Error(`words that do not match the font: ${wrong}`);
const old = labels.find(([, id]) => `label-${id}` === idOf(OLD));
if (!old || svg.includes(`id="${idOf(NEW)}"`)) throw new Error(`${OLD} is missing or ${NEW} is already in the file`);
svg = svg
  .replace(old[0], () => `<path id="${idOf(NEW)}" d="${word(NEW)}"`)
  .replaceAll(`href="#${idOf(OLD)}"`, `href="#${idOf(NEW)}"`);
fs.writeFileSync(OUT, svg);
await sharp(Buffer.from(svg)).png().toFile(PNG);
console.log(`${labels.length} words match the font; wrote ${OUT} and ${PNG}`);
EOF
```

Then, in this order:

1. `diff` the new file against the source: only the word's path and the `label-tile` line may change.
2. Look at the PNG and show it to Keiver.
3. After a go, copy the file over `applestore/listing/artwork.svg`.

An id holds a word's letters with spaces and punctuation turned into dashes (`label-live-tv`), so the check can only redraw words made of letters, digits and spaces.

### Render the stills and videos

Render into a scratch folder first. Without the two `animate` pairs it writes only the stills; with them, the whole run takes about 6 minutes and prints nothing until it ends.

```bash
A="$PWD/applestore/listing/artwork.svg"
node node_modules/tvos-assets/dist/index.js --layer-front assets/brand/layer-front.svg --layer-middle assets/brand/layer-middle.svg --background assets/brand/background.png --color "#F39C12" --app-store --set appStore.header.source="$A" --set appStore.searchResults.source="$A" --set appStore.universal.source="$A" --set appStore.header.animate.rise=20 --set appStore.header.animate.hold=2 --set appStore.searchResults.animate.rise=20 --set appStore.searchResults.animate.hold=2 --set appStore.video.audio="$PWD/applestore/listing/holiznacc0-families.mp3" --out-dir <scratch>/out --no-preview
```

Everything lands in `<scratch>/out/AppStore/`.

### Captions

- No third-party brand words on the cards (Jellyfin, Plex, Dolby, IPTV).
- A caption names something the app does: SONG LYRICS, not SING LYRICS, because there is no karaoke feature.
- No caption repeats inside the header.

## Retired (moved to ~/backup/tomotv-assets-20260804*/)

- `plugins/withTVImageAssets.js` — old copy-committed-assets plugin
- Root `Images.xcassets/` — old hand-generated committed catalog
- `assets/images/tvos-flattened/` — unused flattened composites
- Root `icon.png` — stale copy
- `assets/images/icon.png` and `assets/images/input-icon.png` (moved to
  ~/backup/tomotv-stale-icons-20260805*/) — pre-rebrand jellyfish art from
  February. The generator only writes `assets/brand/`, so these never picked up
  the August rebrand and the Help screen kept rendering the old icon on device.
  `input-icon.png` was referenced nowhere.

`assets/brand/tomo-tv.png` is the single source for both the app.json `icon`
field (which feeds non-iOS platforms) and the Help screen hero. Nothing outside
`assets/brand/` should hold app artwork: a second copy silently goes stale on
the next rebrand.

## Critical Naming Requirements

Asset names in `Contents.json` must match exactly (the lib's defaults produce these):

- `"App Icon"` (with space)
- `"App Icon - App Store"` (with spaces and hyphen)
- `"Top Shelf Image"` (with spaces)
- `"Top Shelf Image Wide"` (with spaces)

`ASSETCATALOG_COMPILER_APPICON_NAME = AppIcon` resolves to `AppIcon.brandassets` on tvOS and `AppIcon.appiconset` on iOS — both live in the same catalog.

## Common Validation Errors

| Error                                                        | Solution                                                                  |
| ------------------------------------------------------------ | ------------------------------------------------------------------------- |
| `Missing Info.plist Key 'CFBundleIcons.CFBundlePrimaryIcon'` | Plugin sets it on TV builds; verify prebuild ran with EXPO_TV=1           |
| `Missing 'TVTopShelfImage.TVTopShelfPrimaryImageWide'`       | Same as above                                                             |
| App icon not showing                                         | Check `ASSETCATALOG_COMPILER_APPICON_NAME` is `AppIcon`                   |
| iOS icon has alpha channel                                   | Light variant is generated opaque; only dark/tinted carry alpha (allowed) |

## Image Dimensions (generated)

| Asset                | Size                            | Scale                       |
| -------------------- | ------------------------------- | --------------------------- |
| App Icon (Home)      | 400x240                         | @1x, @2x                    |
| App Icon (App Store) | 1280x768                        | @1x                         |
| Top Shelf            | 1920x720                        | @1x, @2x                    |
| Top Shelf Wide       | 2320x720                        | @1x, @2x                    |
| iOS App Icon         | 1024x1024                       | light/dark/tinted           |
| Splash logo          | 140pt iPhone/iPad/Mac, 200pt TV | universal @1x-3x, tv @1x-2x |
