/**
 * Accessibility Nutrition Labels: accessibility.json holds the answers for each device Tomo
 * ships, and the store is made to match it. Pure: nothing here touches the network.
 */
import fs from "node:fs";

export const FEATURES = [
  "supportsVoiceover",
  "supportsVoiceControl",
  "supportsLargerText",
  "supportsDarkInterface",
  "supportsDifferentiateWithoutColorAlone",
  "supportsSufficientContrast",
  "supportsReducedMotion",
  "supportsCaptions",
  "supportsAudioDescriptions",
];

/** The features Apple does not offer on a device (App Store Connect API, "Configuring accessibility declarations"). */
export const NOT_OFFERED = {
  APPLE_TV: ["supportsVoiceControl"],
  MAC: ["supportsLargerText"],
};

/** The devices Tomo ships, and the store platform each one is sold on. */
export const PLATFORM_OF = { IPHONE: "IOS", IPAD: "IOS", MAC: "MAC_OS", APPLE_TV: "TV_OS" };

export const offeredFeatures = (family) => FEATURES.filter((feature) => !(NOT_OFFERED[family] ?? []).includes(feature));

const isObject = (value) => !!value && typeof value === "object" && !Array.isArray(value);

/** Every problem in the file, so one run lists them all. */
export function problems(record) {
  if (!isObject(record)) return ["the file must be an object keyed by device family"];
  const found = [];
  for (const family of Object.keys(record)) {
    if (!(family in PLATFORM_OF)) {
      found.push(`${family}: not a device family Tomo ships (${Object.keys(PLATFORM_OF).join(", ")})`);
      continue;
    }
    const answers = record[family];
    if (!isObject(answers)) {
      found.push(`${family}: must be an object of feature answers`);
      continue;
    }
    const offered = offeredFeatures(family);
    for (const key of Object.keys(answers)) {
      if (!FEATURES.includes(key)) found.push(`${family}.${key}: not an Apple accessibility feature`);
      else if (!offered.includes(key)) found.push(`${family}.${key}: Apple does not offer this feature on ${family}`);
      else if (typeof answers[key] !== "boolean") found.push(`${family}.${key}: must be true or false`);
    }
    for (const feature of offered) if (!(feature in answers)) found.push(`${family}.${feature}: missing`);
  }
  for (const family of Object.keys(PLATFORM_OF)) if (!(family in record)) found.push(`${family}: missing`);
  return found;
}

export function readAccessibility(file) {
  const record = JSON.parse(fs.readFileSync(file, "utf8"));
  const found = problems(record);
  if (found.length) throw new Error(`${file}:\n  ${found.join("\n  ")}`);
  return record;
}

/** The version a platform's customers get today, from its App Store versions. */
export function liveVersion(versions) {
  return versions.find((version) => version.attributes?.appVersionState === "READY_FOR_DISTRIBUTION")?.attributes.versionString ?? null;
}

/** Per device Tomo ships: its answers, null while its platform has no live version. */
export function liveAnswers(record, liveByPlatform) {
  return Object.keys(PLATFORM_OF).map((family) => {
    const version = liveByPlatform[PLATFORM_OF[family]] ?? null;
    return { family, version, answers: version ? record[family] : null };
  });
}

const matches = (attributes, answers, family) => offeredFeatures(family).every((feature) => (attributes?.[feature] ?? false) === answers[feature]);

/**
 * One step per device: create a draft, update the draft, or nothing, then whether that draft
 * still differs from what the store shows and so wants publishing. Only drafts can be edited.
 */
export function planDeclarations(answersByFamily, existing) {
  return Object.entries(answersByFamily).map(([family, answers]) => {
    const own = existing.filter((declaration) => declaration.attributes?.deviceFamily === family);
    const draft = own.find((declaration) => declaration.attributes?.state === "DRAFT");
    const published = own.find((declaration) => declaration.attributes?.state === "PUBLISHED");
    const live = published ? matches(published.attributes, answers, family) : false;
    if (draft) {
      const changed = offeredFeatures(family).filter((feature) => (draft.attributes?.[feature] ?? false) !== answers[feature]);
      return { family, write: changed.length ? "update" : "none", id: draft.id, changed, publish: !live };
    }
    if (live) return { family, write: "none", id: published.id, changed: [], publish: false };
    return { family, write: "create", id: null, changed: offeredFeatures(family), publish: true };
  });
}

export function createBody(appId, family, answers) {
  return {
    data: {
      type: "accessibilityDeclarations",
      attributes: { deviceFamily: family, ...Object.fromEntries(offeredFeatures(family).map((feature) => [feature, answers[feature]])) },
      relationships: { app: { data: { type: "apps", id: appId } } },
    },
  };
}

export function updateBody(id, family, answers) {
  return {
    data: { type: "accessibilityDeclarations", id, attributes: Object.fromEntries(offeredFeatures(family).map((feature) => [feature, answers[feature]])) },
  };
}

export const publishBody = (id) => ({ data: { type: "accessibilityDeclarations", id, attributes: { publish: true } } });

export const summary = (answers) =>
  Object.keys(answers)
    .filter((feature) => answers[feature])
    .map((feature) => feature.replace(/^supports/, ""))
    .join(", ") || "none";
