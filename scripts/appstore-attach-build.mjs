#!/usr/bin/env node
/**
 * Selects a build for the editable App Store version of app.json's version, every platform not held by a review.
 *
 * Usage:
 *   node scripts/appstore-attach-build.mjs <buildNumber> [--platform MAC_OS]
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ATTACH_BUILD_REQUESTS, appRecord, attachBuild, listingPlatforms, selectedPlatforms } from "./appstore/platforms.mjs";

import { ascEnv, client } from "./appstore/asc.mjs";
import { appVersion, failureText, commandOptions } from "./appstore/cli.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BUNDLE_ID = "dev.keiver.tomotv";

function fail(msg) {
  console.error(`\n✗ ${msg}`);
  process.exit(1);
}

async function main() {
  const usage = "Usage: node scripts/appstore-attach-build.mjs <buildNumber> [--platform MAC_OS]";
  const options = commandOptions({ values: ["--platform"], positionals: 1 }, fail, usage);
  const buildNumber = options.positionals[0];
  if (!/^\d+$/.test(buildNumber)) fail(usage);
  const requested = options.opt("--platform");
  selectedPlatforms(requested);
  const version = appVersion(ROOT);
  const api = client(ascEnv(ROOT));
  process.on("exit", () => console.log(api.usage()));
  const app = await appRecord(api, BUNDLE_ID);

  const targets = await listingPlatforms(api, app.id, version, requested);
  api.requireRequests(targets.length * ATTACH_BUILD_REQUESTS, "Selecting the build");
  for (const { platform, version: draft } of targets) {
    await attachBuild(api, app.id, platform, version, buildNumber, draft);
    console.log(`  ${platform} ${version}: build ${buildNumber} selected`);
  }
}

main().catch((e) => fail(failureText(e)));
