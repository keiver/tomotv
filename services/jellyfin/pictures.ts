/** The pictures the server holds for the library's own items, listed flat for the background picker. */
import type { JellyfinVideoItem, JellyfinVideosResponse } from "@/types/jellyfin";
import { logger } from "@/utils/logger";
import { retryWithBackoff } from "@/utils/retry";
import { fetchWithTimeout } from "./http";
import type { ItemImageType } from "./images";
import { getAuthHeader, getConfig, throwRequestError } from "./session";

const PICTURE_ITEM_TYPES = "Photo,PhotoAlbum,Movie,Series,BoxSet,MusicVideo,Video,MusicAlbum,Book,Folder,CollectionFolder,Season,Episode";
const PICTURE_IMAGE_TYPES = "Primary,Backdrop,Thumb";

export interface LibraryPicture {
  itemId: string;
  type: ItemImageType;
  index: number;
  tag: string;
  name: string;
}

type PictureItem = Pick<JellyfinVideoItem, "Id" | "Name" | "ImageTags" | "BackdropImageTags">;

/** Each item's poster, fanart and thumb in that order, less any whose tag `seen` holds; `seen` takes the tags listed. */
export function picturesOf(items: readonly PictureItem[], seen: Set<string>): LibraryPicture[] {
  const pictures: LibraryPicture[] = [];
  const add = (item: PictureItem, type: ItemImageType, index: number, tag: string | undefined) => {
    if (!tag || seen.has(tag)) return;
    seen.add(tag);
    pictures.push({ itemId: item.Id, type, index, tag, name: item.Name });
  };
  for (const item of items) {
    add(item, "Primary", 0, item.ImageTags?.Primary);
    (item.BackdropImageTags ?? []).forEach((tag, index) => add(item, "Backdrop", index, tag));
    add(item, "Thumb", 0, item.ImageTags?.Thumb);
  }
  return pictures;
}

/** One page of the library's items that carry a picture: titles first, then seasons and episodes by series. */
export async function fetchLibraryPictures({ startIndex = 0, limit = 200 }: { startIndex?: number; limit?: number } = {}): Promise<{ items: JellyfinVideoItem[]; total?: number }> {
  const config = await getConfig();
  if (!config.server || !config.apiKey || !config.userId) {
    throw new Error("Jellyfin server not configured. Please go to Settings and configure your server connection.");
  }

  const query = new URLSearchParams({
    Recursive: "true",
    IncludeItemTypes: PICTURE_ITEM_TYPES,
    ImageTypes: PICTURE_IMAGE_TYPES,
    EnableImageTypes: PICTURE_IMAGE_TYPES,
    EnableUserData: "false",
    SortBy: "SeriesSortName,SortName",
    SortOrder: "Ascending",
    StartIndex: String(startIndex),
    Limit: String(limit),
  });
  const url = `${config.server}/Items?userId=${config.userId}&${query.toString()}`;

  return retryWithBackoff(
    async () => {
      try {
        const response = await fetchWithTimeout(
          url,
          {
            method: "GET",
            headers: {
              Accept: "application/json",
              Authorization: getAuthHeader(config.deviceId, config.apiKey),
            },
          },
          30000,
        );
        if (!response.ok) {
          logger.error("Failed to fetch library pictures", { service: "JellyfinAPI", status: response.status, statusText: response.statusText });
          throwRequestError(response, `Failed to fetch pictures: ${response.status} ${response.statusText}`);
        }
        const data: JellyfinVideosResponse = await response.json();
        return { items: data.Items || [], total: data.TotalRecordCount };
      } catch (error) {
        if (error instanceof Error && error.name === "AbortError") {
          throw new Error("Request timed out. Please check your network connection and Jellyfin server.");
        }
        throw error;
      }
    },
    { maxAttempts: 3 },
  );
}
