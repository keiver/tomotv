import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadFace, measureLine } from "../appstore/typeset.mjs";

const FONT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "applestore", "fonts", "SpaceGrotesk-SemiBold.ttf");

/** Runs the rest of the test with PATH holding only `script` as hb-shape, or nothing. */
function onlyOnPath(t, script) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tomotv-typeset-test-"));
  if (script) fs.writeFileSync(path.join(dir, "hb-shape"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  const before = process.env.PATH;
  process.env.PATH = dir;
  t.after(() => {
    process.env.PATH = before;
    fs.rmSync(dir, { recursive: true, force: true });
  });
}

test("a machine without hb-shape is told how to install it", (t) => {
  onlyOnPath(t, null);
  assert.throws(() => measureLine(loadFace(FONT), "no shaper", 10), { message: "hb-shape is not installed, and the screenshot type is set with it. Install it with: brew install harfbuzz" });
});

test("an hb-shape that fails is reported with the text, the font and its own error", (t) => {
  onlyOnPath(t, "echo 'bad font' >&2; exit 1");
  assert.throws(() => measureLine(loadFace(FONT), "it fails", 10), { message: 'hb-shape could not shape "it fails" in SpaceGrotesk-SemiBold.ttf: bad font' });
});

test("an hb-shape answer that is not a glyph list is refused", (t) => {
  onlyOnPath(t, "echo '{}'");
  assert.throws(() => measureLine(loadFace(FONT), "no list", 10), { message: 'hb-shape gave no glyph list for "no list" in SpaceGrotesk-SemiBold.ttf' });
});
