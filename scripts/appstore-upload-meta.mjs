#!/usr/bin/env node
/**
 * Sends the store listing's text to App Store Connect, one localization per
 * language, so a new language is not left with screenshots and four empty
 * fields under them.
 *
 * Usage:
 *   npm run meta:upload                     every locale, every platform not held by a review
 *   npm run meta:upload -- --dry-run        print the plan, write nothing
 *   npm run meta:upload -- --locale de-DE,fr-FR   one language or a few
 *   npm run meta:upload -- --platform IOS   one platform
 *   npm run meta:upload -- --check          check the document offline, then stop
 *   npm run meta:upload -- --check-online   also check editable versions and first-release rules
 *   npm run meta:upload -- --create-version open the draft version first, if there is none
 *
 * The copy comes from applestore/listing.json and applestore/whats-new/<version>.json.
 * What's New is taken for the version in app.json and a missing one stops the run,
 * so a release never ships the previous release's notes.
 *
 * Name and subtitle live on the app info, description, keywords, promotional
 * text and What's New on the version. Only a version in PREPARE_FOR_SUBMISSION
 * is touched.
 *
 * The App Review notes come from reviewNotes in applestore/listing.json, one text for
 * every platform. Its {demoAccountName} and {demoAccountPassword} are filled from the
 * version's own review detail on App Store Connect, and only the notes field is sent.
 *
 * Apple opens every version with the promotional text empty. It is hand-written
 * and carries across releases unchanged, so it is re-sent from the document each
 * run rather than retyped into the new draft.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

import { ascEnv, client } from "./appstore/asc.mjs";
import { appVersion, failureText, commandOptions } from "./appstore/cli.mjs";
import { INFO_FIELDS, LISTING, PLATFORM_LABELS, VERSION_FIELDS, measure, overLimit, readListing, readReviewNotes, whatsNewPath, whatsNewVersions } from "./appstore/listing.mjs";
import { appRecord, createDraftVersion, editableAppInfo, isFirstVersion, listingPlatforms, platformVersions, selectedPlatforms } from "./appstore/platforms.mjs";
import { REVIEW_NOTES_REQUESTS, syncReviewNotes } from "./appstore/review.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BUNDLE_ID = "dev.keiver.tomotv";

function fail(msg) {
  console.error(`\n✗ ${msg}`);
  process.exit(1);
}

const { flag, opt } = commandOptions({ flags: ["--dry-run", "--check", "--check-online", "--create-version"], values: ["--locale", "--platform"] }, fail);
const DRY = flag("--dry-run");
const CHECK = flag("--check");
const CHECK_ONLINE = flag("--check-online");
const CREATE_VERSION = flag("--create-version");

/** Under --dry-run, print the full text of each field passed, indented under its name, changed or not. */
function showFull(fields) {
  if (!DRY) return;
  for (const [field, value] of Object.entries(fields)) {
    if (typeof value !== "string") continue;
    const body = value
      .split("\n")
      .map((line) => `        ${line}`)
      .join("\n");
    console.log(`      ${field}:\n${body}`);
  }
}

/** The value the field should end up with, or null when there is nothing to say. */
function wanted(copy, field, platform) {
  return field === "whatsNew" ? (copy[`whatsNew.${platform}`] ?? null) : (copy[field] ?? null);
}

async function main() {
  const version = appVersion(ROOT);
  const meta = readListing(ROOT, version);
  const reviewNotes = readReviewNotes(ROOT);
  const locales = opt("--locale") ? opt("--locale").split(",") : Object.keys(meta);
  const platforms = selectedPlatforms(opt("--platform"));
  const versions = {};
  const histories = {};
  const drafts = [];
  const firstVersions = new Set();
  let api, app;
  if (!CHECK || CHECK_ONLINE) {
    api = client(ascEnv(ROOT));
    process.on("exit", () => console.log(api.usage()));
    app = await appRecord(api, BUNDLE_ID);
    for (const platform of platforms) {
      histories[platform] = await platformVersions(api, app.id, platform);
      if (isFirstVersion(histories[platform], version)) firstVersions.add(platform);
    }
    for (const { platform, slot, version: found } of await listingPlatforms(api, app.id, version, opt("--platform"), histories)) {
      if (slot === "free" && !CHECK_ONLINE) {
        if (DRY) {
          console.log(`  ${platform}: no draft for ${version} yet, nothing to plan`);
          continue;
        }
        if (!CREATE_VERSION) fail(`No ${platform} draft for ${version}. Re-run with --create-version to open it, or run npm run shots:upload -- --platform ${platform} --create-version.`);
        drafts.push(platform);
        continue;
      }
      versions[platform] = found;
    }
  }

  // Everything is measured before anything is written: a listing half over the
  // limit is worse than one that never started.
  const problems = [];
  if (!reviewNotes) problems.push("no reviewNotes (the App Review notes)");
  const missingNotes = [];
  for (const locale of locales) {
    const copy = meta[locale];
    if (!copy) fail(`No "${locale}" in ${LISTING}. Have: ${Object.keys(meta).join(", ")}`);
    for (const field of [...INFO_FIELDS, ...VERSION_FIELDS]) {
      for (const platform of field === "whatsNew" ? platforms : [null]) {
        if (field === "whatsNew" && firstVersions.has(platform)) continue;
        const text = wanted(copy, field, platform);
        if (!text) {
          if (field === "whatsNew") missingNotes.push({ locale, platform });
          else problems.push(`${locale}: no ${field} (version ${version})`);
          continue;
        }
        const over = overLimit(field, text);
        if (over) problems.push(`${locale} ${field}: ${over}`);
      }
    }
  }
  // The version bumped and its release notes were never written: say so in words
  // and print the exact headings to add, rather than one cryptic line per slot.
  if (missingNotes.length) {
    const have = whatsNewVersions(ROOT);
    const rows = missingNotes.map(({ locale, platform }) => `    ${locale.padEnd(6)} ${PLATFORM_LABELS[platform]}`);
    fail(
      [
        CHECK ? `RELEASE NOTES MISSING for ${version}. Nothing was built or uploaded.` : `RELEASE NOTES MISSING for ${version}. Nothing was uploaded.`,
        ``,
        `  app.json is on ${version}, but ${whatsNewPath(version)}`,
        `  has no What's New for it. Notes exist for: ${have.join(", ") || "no versions"}.`,
        ``,
        `  Add the English notes (a line array per platform) to that file, then`,
        CHECK ? `  npm run notes -- --write to translate the rest, and re-run npm run archive.` : `  npm run notes -- --write to translate the rest, and re-run npm run meta:upload.`,
        ``,
        ...rows,
      ].join("\n"),
    );
  }
  if (problems.length) fail(`${LISTING}\n  ${problems.join("\n  ")}`);
  if (CHECK || CHECK_ONLINE) {
    console.log(`Listing text for ${version} is complete: ${locales.join(", ")}`);
    return;
  }

  console.log(`App Store Connect: ${BUNDLE_ID}, version ${version}${DRY ? " (dry run)" : ""}`);

  // A new Mac platform has no previous English URLs to inherit. Reuse the
  // existing iOS listing on this same app record, never an invented address.
  const iosHistory = histories.IOS ?? (await platformVersions(api, app.id, "IOS"));
  let sharedUrls = {};
  for (const iosVersion of iosHistory) {
    const localizations = await api.list(`/v1/appStoreVersions/${iosVersion.id}/appStoreVersionLocalizations`);
    const english = localizations.data.find((l) => l.attributes.locale === "en-US")?.attributes;
    if (english?.supportUrl) {
      sharedUrls = english;
      break;
    }
  }

  // Read app info after draft creation, since a new draft can make it editable.
  const perPlatform = 1 + 2 * locales.length + REVIEW_NOTES_REQUESTS;
  const appInfo = 2 + 2 * locales.length;
  const needed = drafts.length + (Object.keys(versions).length + drafts.length) * perPlatform + appInfo;
  if (!DRY) api.requireRequests(needed, "The listing text upload");
  for (const platform of drafts) {
    versions[platform] = await createDraftVersion(api, app.id, platform, version);
    console.log(`  ${platform}: created draft ${version}`);
  }

  // The app info is shared by all platforms: while any platform's submission holds it, the
  // name and subtitle wait for that review to finish.
  const infos = await api.list(`/v1/apps/${app.id}/appInfos`);
  const info = editableAppInfo(infos.data);

  for (const platform of Object.keys(versions)) {
    const versionId = versions[platform].id;
    const existing = await api.list(`/v1/appStoreVersions/${versionId}/appStoreVersionLocalizations`);
    // A new language inherits the URLs the English listing already carries,
    // rather than a value from a document that can disagree with the listing.
    const currentEnglish = existing.data.find((l) => l.attributes.locale === "en-US")?.attributes ?? {};
    const english = { supportUrl: currentEnglish.supportUrl || sharedUrls.supportUrl, marketingUrl: currentEnglish.marketingUrl || sharedUrls.marketingUrl };
    if (!english.supportUrl) fail(`${platform}: set the English support URL in App Store Connect before uploading metadata.`);

    for (const locale of locales) {
      const copy = meta[locale];
      let current = existing.data.find((l) => l.attributes.locale === locale);
      if (!current) {
        if (DRY) {
          console.log(`  ${platform} ${locale}: would create the localization`);
        } else {
          const created = await api.create("/v1/appStoreVersionLocalizations", {
            data: {
              type: "appStoreVersionLocalizations",
              attributes: { locale, marketingUrl: english.marketingUrl, supportUrl: english.supportUrl },
              relationships: { appStoreVersion: { data: { type: "appStoreVersions", id: versionId } } },
            },
          });
          current = created.data;
        }
      }

      const attributes = {};
      for (const field of VERSION_FIELDS) {
        if (field === "whatsNew" && firstVersions.has(platform)) continue;
        const text = wanted(copy, field, platform);
        if (text !== (current?.attributes?.[field] ?? null)) attributes[field] = text;
      }
      if (!current?.attributes?.supportUrl && english.supportUrl) attributes.supportUrl = english.supportUrl;
      if (!current?.attributes?.marketingUrl && english.marketingUrl) attributes.marketingUrl = english.marketingUrl;

      const summary = Object.keys(attributes).length
        ? Object.entries(attributes)
            .map(([f, t]) => `${f} ${typeof t === "string" ? measure(f, t) : t}`)
            .join(", ")
        : "unchanged";
      console.log(`  ${platform} ${locale.padEnd(6)} ${summary}`);
      showFull({ keywords: copy.keywords, whatsNew: firstVersions.has(platform) ? null : wanted(copy, "whatsNew", platform) });
      if (DRY || !Object.keys(attributes).length || !current) continue;
      await api.patch(`/v1/appStoreVersionLocalizations/${current.id}`, {
        data: { type: "appStoreVersionLocalizations", id: current.id, attributes },
      });
    }
  }

  const sendReviewNotes = async () => {
    for (const platform of Object.keys(versions)) {
      console.log(`  ${(await syncReviewNotes(api, platform, versions[platform].id, reviewNotes, { dry: DRY })).reason}`);
    }
    showFull({ reviewNotes });
  };

  const done = DRY ? "\n--dry-run: nothing written" : "\nListing text uploaded. Read it in App Store Connect before submitting.";
  if (!info) {
    const held = infos.data.find((i) => i.attributes.state !== "READY_FOR_DISTRIBUTION")?.attributes.state ?? "live with no draft";
    console.log(`  info: name and subtitle skipped, the app info is ${held}`);
    await sendReviewNotes();
    console.log(done);
    return;
  }
  const infoLocalizations = await api.list(`/v1/appInfos/${info.id}/appInfoLocalizations`);
  const englishInfo = infoLocalizations.data.find((l) => l.attributes.locale === "en-US")?.attributes ?? {};
  for (const locale of locales) {
    const copy = meta[locale];
    let current = infoLocalizations.data.find((l) => l.attributes.locale === locale);
    if (!current) {
      if (DRY) {
        console.log(`  info ${locale}: would create the localization`);
      } else {
        const created = await api.create("/v1/appInfoLocalizations", {
          data: {
            type: "appInfoLocalizations",
            attributes: { locale, privacyPolicyUrl: englishInfo.privacyPolicyUrl },
            relationships: { appInfo: { data: { type: "appInfos", id: info.id } } },
          },
        });
        current = created.data;
      }
    }
    const attributes = {};
    for (const field of INFO_FIELDS) {
      if (copy[field] !== (current?.attributes?.[field] ?? null)) attributes[field] = copy[field];
    }
    if (!current?.attributes?.privacyPolicyUrl && englishInfo.privacyPolicyUrl) {
      attributes.privacyPolicyUrl = englishInfo.privacyPolicyUrl;
    }
    const summary = Object.keys(attributes).length ? Object.keys(attributes).join(", ") : "unchanged";
    console.log(`  info ${locale.padEnd(6)} ${summary}`);
    showFull({ name: copy.name, subtitle: copy.subtitle });
    if (DRY || !Object.keys(attributes).length || !current) continue;
    await api.patch(`/v1/appInfoLocalizations/${current.id}`, {
      data: { type: "appInfoLocalizations", id: current.id, attributes },
    });
  }

  await sendReviewNotes();
  console.log(done);
}

main().catch((e) => fail(failureText(e)));
