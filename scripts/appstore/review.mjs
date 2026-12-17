/** App Review notes: one text for every platform, its sign-in placeholders filled from the version's own review detail. */
const PLACEHOLDER = /\{(demoAccountName|demoAccountPassword)\}/g;

/** The notes with each placeholder replaced by the review detail's value; an empty value throws. */
export function fillReviewNotes(template, attributes) {
  return template.replace(PLACEHOLDER, (_, field) => {
    if (!attributes?.[field]) throw new Error(`the App Review sign-in field ${field} is empty on App Store Connect`);
    return attributes[field];
  });
}

async function reviewDetail(api, versionId) {
  try {
    return await api.recordOrNone(`/v1/appStoreVersions/${versionId}/appStoreReviewDetail`);
  } catch (e) {
    if (e.message.includes("HTTP 404")) return null;
    throw e;
  }
}

export const REVIEW_NOTES_REQUESTS = 2;

/** Makes one version's review notes match the template. Only `notes` is ever sent; `dry` sends nothing. */
export async function syncReviewNotes(api, platform, versionId, template, { dry = false } = {}) {
  const detail = await reviewDetail(api, versionId);
  if (!detail) throw new Error(`${platform}: this version has no App Review details. Fill in App Review Information in App Store Connect, then run again.`);
  let notes;
  try {
    notes = fillReviewNotes(template, detail.attributes);
  } catch (e) {
    throw new Error(`${platform}: ${e.message}`);
  }
  if (notes === (detail.attributes?.notes ?? null)) return { changed: false, reason: `${platform} review notes unchanged` };
  if (!dry) await api.patch(`/v1/appStoreReviewDetails/${detail.id}`, { data: { type: "appStoreReviewDetails", id: detail.id, attributes: { notes } } });
  return { changed: true, reason: `${platform} review notes ${[...notes].length}` };
}
