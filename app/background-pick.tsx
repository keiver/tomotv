import { AmbientBackground } from "@/components/ambient-background";
import { BackgroundPictureTile } from "@/components/background-picture-tile";
import { EmptyCard } from "@/components/empty-card";
import { LoadingRow } from "@/components/loading-row";
import { COLORS } from "@/constants/colors";
import { useCardPalette } from "@/hooks/useCardPalette";
import { useLibraryPictures } from "@/hooks/useLibraryPictures";
import { backgroundPixelSize, photosPickerAvailable, setBackgroundFromPhotos, setBackgroundFromUrl } from "@/services/customBackground";
import { t } from "@/services/i18n";
import { getItemImageUrl, type LibraryPicture } from "@/services/jellyfinApi";
import { logger } from "@/utils/logger";
import { useHeaderHeight } from "expo-router/react-navigation";
import { Stack, useRouter, type NativeStackNavigationOptions } from "expo-router";
import React, { useCallback, useMemo, useRef, useState } from "react";
import { Alert, FlatList, Platform, StyleSheet, Text, View, useWindowDimensions } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

const IS_TV = Platform.isTV;
const PAD = IS_TV ? 80 : 16;
const GUTTER = IS_TV ? 24 : 8;
const NARROW = 600;

/** As many tiles as fit `width` less `inset` at their smallest size, two at least, each shaped like the window. */
export function pickerLayout(width: number, height: number, inset: number): { columns: number; tileWidth: number; tileHeight: number } {
  const smallest = IS_TV ? 380 : width < NARROW ? 104 : 180;
  const room = Math.max(0, width - inset);
  const columns = Math.max(2, Math.floor((room + GUTTER) / (smallest + GUTTER)));
  const tileWidth = Math.floor((room - GUTTER * (columns - 1)) / columns);
  return { columns, tileWidth, tileHeight: width > 0 ? Math.round((tileWidth * height) / width) : tileWidth };
}

/** The library's pictures as a grid: the pressed one becomes the background, and the screen goes back. */
export default function BackgroundPickScreen() {
  const router = useRouter();
  const headerHeight = useHeaderHeight();
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  const { accent } = useCardPalette();
  const { pictures, isLoading, isLoadingMore, hasMore, error, loadMore, retry } = useLibraryPictures();
  const [saving, setSaving] = useState<string | null>(null);
  const busy = useRef(false);

  const left = IS_TV ? PAD : Math.max(PAD, insets.left);
  const right = IS_TV ? PAD : Math.max(PAD, insets.right);
  const { columns, tileWidth, tileHeight } = pickerLayout(width, height, left + right);
  const rowsOnScreen = Math.max(1, Math.ceil(height / (tileHeight + GUTTER)));

  const failed = useCallback((reason: unknown) => {
    logger.warn("Background picture was not set", reason, { service: "BackgroundPick" });
    Alert.alert(t("appearance.backgroundFailed"));
  }, []);

  const choose = useCallback(
    async (picture: LibraryPicture) => {
      if (busy.current) return;
      busy.current = true;
      setSaving(picture.tag);
      try {
        await setBackgroundFromUrl(getItemImageUrl(picture.itemId, picture.type, picture.index, picture.tag, backgroundPixelSize()));
        router.back();
      } catch (reason) {
        busy.current = false;
        setSaving(null);
        failed(reason);
      }
    },
    [router, failed],
  );

  const choosePhoto = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    try {
      if (await setBackgroundFromPhotos()) {
        router.back();
        return;
      }
    } catch (reason) {
      failed(reason);
    }
    busy.current = false;
  }, [router, failed]);

  const screenOptions = useMemo<NativeStackNavigationOptions>(
    () => (photosPickerAvailable() ? { unstable_headerRightItems: () => [{ type: "button", label: t("appearance.backgroundPhotos"), tintColor: accent, onPress: () => void choosePhoto() }] } : {}),
    [accent, choosePhoto],
  );

  const renderTile = useCallback(
    ({ item, index }: { item: LibraryPicture; index: number }) => (
      <BackgroundPictureTile picture={item} width={tileWidth} height={tileHeight} saving={saving === item.tag} hasTVPreferredFocus={index === 0} onPress={choose} />
    ),
    [tileWidth, tileHeight, saving, choose],
  );

  const empty = isLoading ? (
    <LoadingRow label={t("library.loadingMore")} hideLabel style={styles.wait} />
  ) : error ? (
    <EmptyCard icon="cloud-offline-outline" text={t("common.unableToLoad")} note={t("common.tryAgain")} onPress={retry} />
  ) : (
    <EmptyCard icon="image-outline" text={t("appearance.backgroundPickEmpty")} />
  );

  return (
    <View style={styles.container}>
      <Stack.Screen options={screenOptions} />
      <AmbientBackground />
      <FlatList
        key={columns}
        testID="background-pictures"
        data={pictures}
        numColumns={columns}
        keyExtractor={(picture) => picture.tag}
        renderItem={renderTile}
        columnWrapperStyle={styles.row}
        contentContainerStyle={[styles.grid, { paddingTop: IS_TV ? 60 : headerHeight + 16, paddingLeft: left, paddingRight: right, paddingBottom: (IS_TV ? 60 : 24) + insets.bottom }]}
        ListHeaderComponent={IS_TV ? <Text style={styles.title}>{t("appearance.backgroundPickTitle")}</Text> : null}
        ListEmptyComponent={empty}
        ListFooterComponent={isLoadingMore ? <LoadingRow label={t("library.loadingMore")} hideLabel style={styles.wait} /> : null}
        showsVerticalScrollIndicator={false}
        initialNumToRender={rowsOnScreen}
        maxToRenderPerBatch={rowsOnScreen}
        windowSize={5}
        removeClippedSubviews={!IS_TV}
        onEndReached={hasMore ? loadMore : undefined}
        onEndReachedThreshold={0.5}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  grid: {
    rowGap: GUTTER,
  },
  row: {
    gap: GUTTER,
  },
  title: {
    color: COLORS.TEXT_PRIMARY,
    fontSize: 48,
    fontWeight: "700",
    marginBottom: 24,
  },
  wait: {
    paddingVertical: IS_TV ? 60 : 32,
  },
});
