#!/usr/bin/env node
/**
 * Sets a build's TestFlight What to Test from the English What's New, then submits it for beta review and adds it to the
 * external TestFlight group, per platform, when its review slot is free. --no-submit sets What to Test only.
 *
 * Usage:
 *   node scripts/appstore-testflight.mjs <buildNumber> [--platform MAC_OS] [--no-submit]
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

import { readListing } from "./appstore/listing.mjs";
import { appRecord, selectedPlatforms } from "./appstore/platforms.mjs";
import { SUBMIT_REQUESTS, WHAT_TO_TEST_REQUESTS, setWhatToTest, submitForExternalTesting } from "./appstore/testflight.mjs";

import { ascEnv, client } from "./appstore/asc.mjs";
import { appVersion, failureText, commandOptions } from "./appstore/cli.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BUNDLE_ID = "dev.keiver.tomotv";
const EXTERNAL_GROUP = "Tomo Warrior Testers";

function fail(msg) {
  console.error(`\n✗ ${msg}`);
  process.exit(1);
}

async function main() {
  const usage = "Usage: node scripts/appstore-testflight.mjs <buildNumber> [--platform MAC_OS] [--no-submit]";
  const options = commandOptions({ flags: ["--no-submit"], values: ["--platform"], positionals: 1 }, fail, usage);
  const buildNumber = options.positionals[0];
  if (!/^\d+$/.test(buildNumber)) fail(usage);
  const platforms = selectedPlatforms(options.opt("--platform"));
  const version = appVersion(ROOT);
  const submit = !options.flag("--no-submit");
  const api = client(ascEnv(ROOT));
  process.on("exit", () => console.log(api.usage()));
  const app = await appRecord(api, BUNDLE_ID);
  let group = null;
  if (submit) {
    const groups = await api.list(`/v1/apps/${app.id}/betaGroups?limit=200`);
    group = groups.data.find((g) => g.attributes.name === EXTERNAL_GROUP && !g.attributes.isInternalGroup);
    if (!group) fail(`No external TestFlight group named ${EXTERNAL_GROUP}`);
  }
  const english = readListing(ROOT, version)["en-US"] ?? {};

  api.requireRequests(platforms.length * (WHAT_TO_TEST_REQUESTS + (submit ? SUBMIT_REQUESTS : 0)), submit ? "Setting What to Test and submitting for beta review" : "Setting What to Test");
  for (const platform of platforms) {
    console.log(`  ${(await setWhatToTest(api, app.id, platform, version, buildNumber, english[`whatsNew.${platform}`] ?? null)).reason}`);
    if (submit) console.log(`  ${(await submitForExternalTesting(api, app.id, platform, version, buildNumber, group.id)).reason}`);
  }
}

main().catch((e) => fail(failureText(e)));
