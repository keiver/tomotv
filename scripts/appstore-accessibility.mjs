#!/usr/bin/env node
/**
 * Accessibility Nutrition Labels from scripts/appstore/accessibility.json, which holds the
 * answers for each device. The store is made to match the file; a device whose platform has
 * no live version is skipped.
 *
 * Usage:
 *   npm run meta:a11y -- --check       check the file offline, then stop
 *   npm run meta:a11y -- --dry-run     print the plan, write nothing
 *   npm run meta:a11y                  create or update the drafts
 *   npm run meta:a11y -- --publish     also publish every draft the store does not show yet
 *
 * `npm run archive -- <build> --upload` runs --check before building and --publish after
 * the listing text.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ascEnv, client } from "./appstore/asc.mjs";
import { createBody, liveAnswers, liveVersion, planDeclarations, publishBody, readAccessibility, summary, updateBody } from "./appstore/accessibility.mjs";
import { failureText } from "./appstore/cli.mjs";
import { PLATFORMS, appRecord, platformVersions } from "./appstore/platforms.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FILE = path.join(ROOT, "scripts/appstore/accessibility.json");
const BUNDLE_ID = "dev.keiver.tomotv";

const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const DRY = flag("--dry-run");
const CHECK = flag("--check");
const PUBLISH = flag("--publish");

function fail(msg) {
  console.error(`\n✗ ${msg}`);
  process.exit(1);
}

const unknown = args.filter((arg) => !["--dry-run", "--check", "--publish"].includes(arg));
if (unknown.length) fail(`Unknown option ${unknown.join(", ")}. Use --check, --dry-run or --publish.`);

async function main() {
  let record;
  try {
    record = readAccessibility(FILE);
  } catch (error) {
    fail(error.message);
  }
  if (CHECK) {
    for (const [family, answers] of Object.entries(record)) console.log(`  ${family}: ${summary(answers)}`);
    return console.log("\n✓ accessibility.json is valid");
  }

  const api = client(ascEnv(ROOT));
  process.on("exit", () => console.log(api.usage()));
  const app = await appRecord(api, BUNDLE_ID);
  const live = {};
  for (const platform of PLATFORMS) live[platform] = liveVersion(await platformVersions(api, app.id, platform));
  const devices = liveAnswers(record, live);
  // REPLACED ones pile up with every release; only a draft or the published one can matter.
  const existing = (await api.list(`/v1/apps/${app.id}/accessibilityDeclarations?filter[state]=DRAFT,PUBLISHED&limit=200`)).data;
  const steps = planDeclarations(Object.fromEntries(devices.filter((device) => device.answers).map((device) => [device.family, device.answers])), existing);

  console.log(`\nApp Store Connect: ${BUNDLE_ID}${DRY ? " (dry run)" : ""}`);
  for (const device of devices) {
    if (!device.answers) {
      console.log(`  ${device.family}: no live version, skipped`);
      continue;
    }
    const step = steps.find((s) => s.family === device.family);
    const what = step.write === "create" ? "create a draft" : step.write === "update" ? `update the draft (${step.changed.join(", ")})` : "draft matches";
    const shown = step.publish ? (PUBLISH ? ", then publish" : ", not published yet") : ", already on the store";
    console.log(`  ${device.family}: ${summary(device.answers)}; ${what}${shown}`);
  }
  if (DRY) return console.log("\n--dry-run: nothing written");

  const writes = steps.filter((step) => step.write !== "none").length;
  const publishes = PUBLISH ? steps.filter((step) => step.publish).length : 0;
  api.requireRequests(writes + publishes, "The accessibility labels");
  for (const step of steps) {
    if (step.write === "create") step.id = (await api.create("/v1/accessibilityDeclarations", createBody(app.id, step.family, devices.find((d) => d.family === step.family).answers))).data.id;
    else if (step.write === "update") await api.patch(`/v1/accessibilityDeclarations/${step.id}`, updateBody(step.id, step.family, devices.find((d) => d.family === step.family).answers));
  }
  if (!PUBLISH) return console.log("\nDrafts saved. Publish with npm run meta:a11y -- --publish.");

  let refused = 0;
  for (const step of steps.filter((s) => s.publish)) {
    try {
      await api.patch(`/v1/accessibilityDeclarations/${step.id}`, publishBody(step.id));
      console.log(`  ${step.family}: published`);
    } catch (error) {
      refused++;
      console.error(`  ${step.family}: not published: ${error.message}`);
    }
  }
  if (refused) process.exit(1);
  console.log("\nThe store can take up to 24 hours to show published labels.");
}

main().catch((error) => fail(failureText(error)));
