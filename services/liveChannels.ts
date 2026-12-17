/** Tomo's channels as @keiver/tomo-live reads them: Jellyfin resolution and opens, and the engine session mapping. */
import { closeLiveStream, guideChannelCandidates, openChannel, resolveChannel, resolveChannelAccess, resolveChannelOrigin, resolveChannelWithoutOpen } from "@/services/jellyfinApi";
import { providerOrigin } from "@/services/jellyfin/providerOrigins";
import { watchConnectionLimits } from "@/services/liveConnectionLimits";
import { getLiveTvPreferences, subscribeLiveTvPreferences } from "@/services/liveTvPreferences";
import { canRemuxLocally, startLocalRemux } from "@/services/localRemux";
import type { JellyfinVideoItem } from "@/types/jellyfin";
import { configureLive, originKeyOf } from "@keiver/tomo-live";

configureLive<JellyfinVideoItem>({
  channels: {
    resolve: (channelId, options) => resolveChannel(channelId, undefined, options),
    resolveWithoutOpen: (channelId) => resolveChannelWithoutOpen(channelId),
    resolveAccess: resolveChannelAccess,
    resolveOrigin: (channelId) => resolveChannelOrigin(channelId),
    open: (channelId, options) => openChannel(channelId, undefined, options),
    close: (item) => closeLiveStream(item.LiveStreamId),
    sessionOnly: (item) => item.liveSessionOnly === true,
    holdsOpen: (item) => !!item.LiveStreamId,
    streamUrl: (item) => item.liveStreamUrl,
    name: (item) => item.Name,
    canPlayOnDevice: (item) => canRemuxLocally(item, { record: false }),
    originKey: (item) => item.liveOriginKey ?? (item.liveStreamUrl && !item.LiveStreamId ? originKeyOf(item.liveStreamUrl) : undefined),
    providerOrigin,
    startSession: (item, options) => startLocalRemux(item, undefined, undefined, options),
    // Only a filter change replaces the rows; favorites and guide edits write the same store.
    subscribeListChange: (listener) => {
      let filter = getLiveTvPreferences().filter;
      return subscribeLiveTvPreferences(() => {
        const next = getLiveTvPreferences().filter;
        if (next === filter) return;
        filter = next;
        listener();
      });
    },
  },
  // A guide keeps programmes only for the channels the server and the tuner playlists carry.
  guideChannels: () => guideChannelCandidates(),
});

watchConnectionLimits();
