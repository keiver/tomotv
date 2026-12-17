/**
 * Store screenshots through the App Asset Library: each file becomes one library image,
 * placed in its device's placement group on a version localization, then ordered.
 */
import fs from "node:fs";
import path from "node:path";

/** Reserve, upload every part Apple asks for, then commit. */
export async function uploadImage(api, libraryId, file) {
  const bytes = fs.readFileSync(file);
  const reservation = await api.create("/v1/appAssetLibraryImages", {
    data: {
      type: "appAssetLibraryImages",
      attributes: { category: "APP_SCREENSHOTS_AND_PREVIEWS", fileName: path.basename(file), fileSize: bytes.length },
      relationships: { assetLibrary: { data: { type: "appAssetLibraries", id: libraryId } } },
    },
  });
  const id = reservation.data.id;
  const operations = reservation.data.attributes.uploadOperations;
  const name = path.basename(file);
  if (!Array.isArray(operations) || operations.length === 0) throw new Error(`${name}: App Store Connect reserved the image without any upload operation`);
  let covered = 0;
  for (const operation of operations) {
    if (!Number.isInteger(operation?.offset) || !Number.isInteger(operation.length) || operation.length <= 0 || operation.offset !== covered) {
      throw new Error(`${name}: App Store Connect's upload operations do not cover the file in order`);
    }
    covered += operation.length;
  }
  if (covered !== bytes.length) throw new Error(`${name}: App Store Connect's upload operations cover ${covered} of ${bytes.length} bytes`);
  for (const operation of operations) {
    await api.put(operation, bytes.subarray(operation.offset, operation.offset + operation.length));
  }
  try {
    await api.patch(`/v1/appAssetLibraryImages/${id}`, { data: { type: "appAssetLibraryImages", id, attributes: { uploaded: true } } });
  } catch (e) {
    // A 5xx on commit can still commit, so the retry 409s; the asset state is the truth.
    const state = (await api.record(`/v1/appAssetLibraryImages/${id}`)).data.attributes.state;
    if (state !== "UPLOAD_COMPLETE" && state !== "PREPARE_FOR_SUBMISSION") {
      throw new Error(`${name}: upload commit unconfirmed (state: ${state ?? "missing"}). ${e.message}`, { cause: e });
    }
  }
  return id;
}

/** The group's screenshot placements on one localization, in display order. */
async function placed(api, localizationId, group) {
  const res = await api.list(
    `/v1/appStoreVersionLocalizations/${localizationId}/placements?filter[placementType]=APP_SCREENSHOT&filter[placementGroup]=${group}&sort=placementGroupPosition&include=image&limit=50`,
  );
  return res.data;
}

/** Each new image can need a commit verification read as well as reserve, commit and placement. */
export function requestsNeeded({ maxCount, files }) {
  return 3 * maxCount + 4 * files + 3;
}

/**
 * Replaces the group's screenshots on one localization with `files`, in that order. The old
 * placements go first since the group has a cap, then each image no other placement uses.
 */
export async function replaceScreenshots(api, { libraryId, localizationId, group, files }) {
  for (const placement of await placed(api, localizationId, group)) {
    await api.delete(`/v1/appAssetLibraryPlacements/${placement.id}`);
    const image = placement.relationships?.image?.data?.id;
    if (image && (await api.list(`/v1/appAssetLibraryImages/${image}/placements?limit=1`)).data.length === 0) {
      // An image from a version already submitted for review returns 409 on delete; the placement
      // is gone, so leave the orphan in the library and carry on.
      try {
        await api.delete(`/v1/appAssetLibraryImages/${image}`);
      } catch (e) {
        if (!e.message.includes("HTTP 409")) throw e;
        console.log(`  · kept orphan image ${image}: locked by a submitted version, cannot delete`);
      }
    }
  }

  const ids = [];
  for (const file of files) {
    const image = await uploadImage(api, libraryId, file);
    const placement = await api.create("/v1/appAssetLibraryPlacements", {
      data: {
        type: "appAssetLibraryPlacements",
        attributes: { placementType: "APP_SCREENSHOT", placementGroup: group },
        relationships: {
          image: { data: { type: "appAssetLibraryImages", id: image } },
          appStoreVersionLocalization: { data: { type: "appStoreVersionLocalizations", id: localizationId } },
        },
      },
    });
    ids.push(placement.data.id);
  }

  await api.post("/v1/appAssetLibraryPlacementOrderingRequests", {
    data: {
      type: "appAssetLibraryPlacementOrderingRequests",
      attributes: { placementGroup: group },
      relationships: {
        orderedPlacements: { data: ids.map((id) => ({ type: "appAssetLibraryPlacements", id })) },
        appStoreVersionLocalization: { data: { type: "appStoreVersionLocalizations", id: localizationId } },
      },
    },
  });
  const shown = (await placed(api, localizationId, group)).map((p) => p.id);
  if (shown.join() !== ids.join()) throw new Error(`${group}: App Store Connect shows ${shown.length} screenshots, not the ${ids.length} uploaded, in order`);
}
