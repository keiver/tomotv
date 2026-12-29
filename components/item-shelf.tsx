import { channelFavoriteIcon } from "@/components/card-badge";
import { FolderGridItem } from "@/components/folder-grid-item";
import { MediaShelf } from "@/components/media-shelf";
import { VideoGridItem } from "@/components/video-grid-item";
import { ArtworkSlotShape, itemSlotShape } from "@/constants/app";
import { useItemLongPress } from "@/hooks/useItemLongPress";
import { useLiveTvPreferences } from "@/hooks/useLiveTvPreferences";
import { useOpenShelfItem } from "@/hooks/useOpenShelfItem";
import { useUserDataUpdates } from "@/hooks/useUserDataUpdates";
import { isFolder, subscribeFavoriteChange } from "@/services/jellyfinApi";
import { isFavoriteChannel } from "@/services/liveTvPreferences";
import { JellyfinItem } from "@/types/jellyfin";
import type { NearRow } from "@/utils/nearRows";
import { cardResumeProgress } from "@/utils/resumeProgress";
import { useFocusEffect } from "expo-router";
import React, { startTransition, useCallback, useRef, useState } from "react";

interface ItemShelfProps {
  title: string;
  /** Item source; null signals a transient failure and keeps the previous items on screen. */
  fetch: (limit?: number) => Promise<JellyfinItem[] | null>;
  /** Refetch when a heart is toggled anywhere in the app (the Favorites shelf). */
  refreshOnFavoriteChange?: boolean;
  /** Focus handler from the host screen: drives the poster backdrop. */
  onItemFocus?: (item: JellyfinItem, index: number) => void;
  /** The loaded cards stay undrawn. */
  hidden?: boolean;
  /** The first card takes focus as it mounts. */
  claimsFocus?: boolean;
  /** Each load's answer: whether the shelf holds cards. */
  onSettled?: (hasCards: boolean) => void;
  /** A channel card names the programme on now. */
  showAiring?: boolean;
  /** Cards to paint at mount, ahead of the first load. */
  initialItems?: JellyfinItem[];
  /** Each load the source answered, with its items. */
  onLoaded?: (items: JellyfinItem[]) => void;
  /** A reload due while the shelf is far from the screen waits until it comes near; its first load never waits. */
  nearRow?: NearRow;
}

/**
 * Self-loading home shelf: fetches on screen focus and renders nothing when
 * empty. Mixed-shape cards on one row height: each card snaps to its artwork's shape
 * (poster / square / wide) so nothing letterboxes. Container cards (Series, MusicAlbum...)
 * navigate into their browse screen, playable leaves play (the library grid's dispatch).
 */
export function ItemShelf({
  title,
  fetch,
  refreshOnFavoriteChange = false,
  onItemFocus,
  hidden = false,
  claimsFocus = false,
  onSettled,
  showAiring = false,
  initialItems,
  onLoaded,
  nearRow,
}: ItemShelfProps) {
  const openItem = useOpenShelfItem();
  const onItemLongPress = useItemLongPress();
  const preferences = useLiveTvPreferences();
  const [items, setItems] = useState<JellyfinItem[]>(() => initialItems ?? []);
  useUserDataUpdates(setItems);
  const shownCount = useRef(initialItems?.length ?? 0);
  const answered = useRef(false);

  // Every screen focus makes a reload due, like the Continue shelf. Only the newest load may write,
  // so a slow earlier response can't land its stale list on top of a fresh one.
  useFocusEffect(
    useCallback(() => {
      let cancelled = false;
      let latestLoad = 0;
      let due = false;
      if (shownCount.current > 0) onSettled?.(true);

      const load = async () => {
        const loadId = ++latestLoad;
        const result = await fetch();
        if (cancelled || loadId !== latestLoad) return;
        answered.current = true;
        if (result !== null) {
          shownCount.current = result.length;
          onLoaded?.(result);
        }
        onSettled?.(shownCount.current > 0);
        // null = transient failure, which must not collapse a shelf that was showing items.
        if (result === null) return;
        // A transition: the Continue row's own update commits first, and this shelf's cards
        // render at lower priority instead of sharing one blocking commit with it.
        startTransition(() => setItems(result));
      };

      const reload = () => {
        due = answered.current && nearRow?.isNear() === false;
        if (!due) load();
      };
      const stopWatching = nearRow?.onNear(() => {
        if (due) reload();
      });

      // Focus regain happens mid pop-transition; defer a tick to keep setState out of that commit.
      const interaction = setImmediate(() => {
        if (!cancelled) reload();
      });
      const unsubscribe = refreshOnFavoriteChange ? subscribeFavoriteChange(reload) : undefined;

      return () => {
        cancelled = true;
        clearImmediate(interaction);
        unsubscribe?.();
        stopWatching?.();
      };
    }, [fetch, refreshOnFavoriteChange, onSettled, onLoaded, nearRow]),
  );

  const renderItem = useCallback(
    // Every card carries the long-press menu, container cards (Series, MusicAlbum) included.
    (item: JellyfinItem, index: number, cardHeight: number) =>
      isFolder(item) ? (
        <FolderGridItem
          folder={item}
          onPress={openItem}
          onLongPress={onItemLongPress}
          index={index}
          onItemFocus={onItemFocus}
          hasTVPreferredFocus={claimsFocus && index === 0}
          cardHeight={cardHeight}
          fitArtwork
          slotOrientation="landscape"
        />
      ) : (
        <VideoGridItem
          video={item}
          onPress={openItem}
          onLongPress={onItemLongPress}
          index={index}
          onItemFocus={onItemFocus}
          hasTVPreferredFocus={claimsFocus && index === 0}
          cardHeight={cardHeight}
          fitArtwork
          slotOrientation="landscape"
          progressPercent={cardResumeProgress(item)}
          hideAiring={!showAiring}
          titleIcon={channelFavoriteIcon(item, isFavoriteChannel(preferences, item))}
        />
      ),
    [openItem, onItemLongPress, onItemFocus, preferences, claimsFocus, showAiring],
  );

  const keyExtractor = useCallback((item: JellyfinItem) => item.Id, []);

  // Same mapping the cards render with (square no-art fallback), see itemSlotShape.
  const slotShapeFor = useCallback((item: JellyfinItem): ArtworkSlotShape => itemSlotShape(item.PrimaryImageAspectRatio), []);

  if (hidden) return null;

  return <MediaShelf title={title} data={items} slotShapeFor={slotShapeFor} renderItem={renderItem} keyExtractor={keyExtractor} />;
}
