import { HomeShelves } from "@/components/home-shelves";
import { WhoIsWatchingScreen } from "@/components/settings/WhoIsWatchingScreen";
import { useAuth } from "@/contexts/AuthContext";
import { useFolderContents } from "@/hooks/useFolderContents";
import { isFolder } from "@/services/jellyfinApi";
import { startUserDataSync } from "@/services/jellyfin/userDataSync";
import { FolderStackEntry, JellyfinItem } from "@/types/jellyfin";
import { useRouter } from "expo-router";
import React, { useCallback, useEffect } from "react";
import { Platform } from "react-native";
import { t } from "@/services/i18n";

/**
 * Home root: the default screen of the Home tab's nested Stack. Tapping a library pushes a
 * real `[folderId]` route. This root screen itself has no menu handling (Menu goes to the tab bar);
 * pushed folder screens don't either: the Menu button pops the nested Stack natively.
 */
function LibrariesRootScreen() {
  const router = useRouter();
  const { items, isLoading, error, refresh } = useFolderContents(null);
  // Progress made on another device reaches the Continue Watching row while Home stays open.
  useEffect(() => startUserDataSync(), []);

  const handleItemPress = useCallback(
    (item: JellyfinItem) => {
      if (item.CollectionType === "livetv") {
        // TV: the guide lives at its own tab root, so Menu reaches the tab bar instead of popping.
        if (Platform.isTV) router.navigate({ pathname: "/livetv", params: { opened: String(Date.now()) } });
        else router.push({ pathname: "/live-tv", params: { viewId: item.Id, name: item.Name } });
      } else if (isFolder(item)) {
        const type = item.Type === "Playlist" ? "playlist" : "folder";
        const crumb: FolderStackEntry = { id: item.Id, name: item.Name, type, parentId: item.ParentId };
        router.push({
          pathname: "/[folderId]",
          params: { folderId: item.Id, name: item.Name, type, crumbs: JSON.stringify([crumb]) },
        });
      } else {
        // At the libraries root: play standalone (no queue).
        router.push({ pathname: "/player", params: { videoId: item.Id, videoName: item.Name } });
      }
    },
    [router],
  );

  return <HomeShelves libraries={items} isLoading={isLoading} error={error} onRetry={refresh} onLibraryPress={handleItemPress} />;
}

/**
 * Auth gate, mirroring the Search tab's: while no server is connected the grid never mounts (so
 * no fetch fires with an empty server URL) and the connect widget renders in its place. Login and
 * logout flip `isConnected`, which mounts/unmounts the grid with fresh state; the grid's own
 * error CTA now only appears for genuine errors while connected.
 */
export default function LibraryIndexScreen() {
  const { isConnected, isReady } = useAuth();

  if (!isReady) return null;
  if (!isConnected) {
    return <WhoIsWatchingScreen title={t("tab.home")} />;
  }
  return <LibrariesRootScreen />;
}
