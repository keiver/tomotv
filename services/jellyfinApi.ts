/**
 * The Jellyfin API surface.
 *
 * This file is a barrel: the implementation lives in the domain modules under
 * ./jellyfin/, and everything they expose publicly is re-exported here. Import from
 * "@/services/jellyfinApi" and nothing else: the submodule paths are internal.
 *
 * That rule is load-bearing, not stylistic. A dozen test files mock this module by
 * specifier (`jest.mock("@/services/jellyfinApi")`). A consumer that imported
 * "./jellyfin/search" directly would slip past its own test's mock and hit the network
 * while still reporting green.
 *
 * Re-exports are listed explicitly rather than `export *` so the public API is greppable
 * in one place and the compiler catches a symbol dropped during a move.
 *
 * session is first on purpose: it owns the credential cache and kicks off the
 * module-load config warm-up, so its evaluation should not depend on import ordering
 * elsewhere in this list.
 */
export {
  didConfigReadFail,
  generateDeviceId,
  generatePlaySessionId,
  getAuthHeader,
  getConfig,
  isAuthenticated,
  isConfigReady,
  refreshConfig,
  setSavedConnectionStatus,
  signOut,
  validateAccessToken,
  waitForConfig,
} from "./jellyfin/session";

export { activateAccount, getAccountsForServer, getSavedServersWithAccounts, removeSavedServerAndAccounts } from "./jellyfin/accounts";
export { getSavedAccounts, relocateAccounts, removeAccount, upsertAccount } from "./jellyfin/accountIndex";
export type { ActivateAccountResult } from "./jellyfin/accounts";

export { DEMO_ADDRESS, DEMO_SERVER_URL, DEMO_USERNAME, JELLYFIN_TIME } from "./jellyfin/constants";
export {
  notifyResumeChange,
  notifyServerRecovered,
  notifySubtitlesChanged,
  subscribeAuthChange,
  subscribeFavoriteChange,
  subscribeItemRemoved,
  subscribeItemRemoving,
  subscribePlayedChange,
  subscribeRecordingsChange,
  subscribeResumeChange,
  subscribeSubtitlesChanged,
} from "./jellyfin/events";
export { audioNeedsRewrap, isAudioItem, isAudioOnly, isCodecSupported, isLiveChannel, isLiveSource, needsTranscoding } from "./jellyfin/media";
export {
  cancelSeriesTimer,
  cancelTimer,
  closeLeftoverOpens,
  closeLiveStream,
  createSeriesTimer,
  createTimer,
  deleteRecording,
  fetchCategoryChannelIds,
  fetchChannelOrder,
  fetchChannelsByIds,
  fetchChannelWindow,
  fetchListedChannels,
  fetchActiveRecordings,
  fetchChannels,
  fetchGuideHorizon,
  fetchGuidePrograms,
  fetchInProgressRecording,
  fetchLiveTvManagement,
  fetchProgram,
  fetchRecordings,
  fetchRecordingFolderIds,
  fetchSeriesTimers,
  fetchTimerDefaults,
  fetchTimers,
  fillAiringFromGuides,
  isHardwareTunerSource,
  noteOpenFailed,
  openChannel,
  openRecentlyFailed,
  readRecordingStart,
  resolveChannel,
  resolveChannelAccess,
  resolveChannelOrigin,
  resolveChannelWithoutOpen,
} from "./jellyfin/liveTv";
export { editDisplayPreferences, getDisplayPreferences, removeDisplayPreference, updateDisplayPreferences } from "./jellyfin/displayPreferences";
export { fetchHomeSetup, fetchNextUpItems } from "./jellyfin/homeSections";
export type { HomeSetup } from "./jellyfin/homeSections";
export type { ChannelOrigin } from "./jellyfin/liveTv";
export { fetchTunerGroups, lastKnownTunerData } from "./jellyfin/tunerGroups";
export { fetchChannelRing } from "./jellyfin/channelRing";
export type { TunerGroup } from "./jellyfin/tunerGroups";
export { getCachedConfig } from "./jellyfin/session";
export { fetchMediaSegments } from "./jellyfin/mediaSegments";
export type { ItemMediaSegments, MediaSegmentWindow } from "./jellyfin/mediaSegments";
export { fetchLyrics, parseLyrics } from "./jellyfin/lyrics";
export type { ItemLyrics, LyricCue, LyricLine } from "./jellyfin/lyrics";
export {
  canManageSubtitles,
  downloadRemoteSubtitle,
  externalTextStreams,
  fetchRemoteSubtitleFile,
  resetSubtitlePermission,
  searchRemoteSubtitles,
  uploadSubtitle,
  waitForSubtitleStream,
} from "./jellyfin/subtitleSearch";
export type { RemoteSubtitleInfo, SubtitleUpload } from "./jellyfin/subtitleSearch";
export { fetchNextEpisodeAutoPlay } from "./jellyfin/nextEpisodeAutoPlay";
export {
  createSyncPlayGroup,
  fetchSyncPlayAccess,
  joinSyncPlayGroup,
  leaveSyncPlayGroup,
  listSyncPlayGroups,
  measureServerClock,
  resetSyncPlayAccessCache,
  syncPlayBuffering,
  syncPlayNextItem,
  syncPlayPause,
  syncPlayPing,
  syncPlayReady,
  syncPlaySeek,
  syncPlaySetIgnoreWait,
  syncPlaySetNewQueue,
  syncPlayStop,
  syncPlayUnpause,
} from "./jellyfin/syncPlay";
export type { SyncPlayAccess, SyncPlayCommand, SyncPlayGroupInfo, SyncPlayGroupState, SyncPlayGroupUpdate, SyncPlayPlayQueue, SyncPlayQueueItem, SyncPlayReadyBody } from "./jellyfin/syncPlay";

export {
  adoptRecoveredServerUrl,
  buildServerUrlCandidates,
  checkServerInfo,
  evaluateSavedConnection,
  getSavedConnectionInfo,
  getSavedServers,
  getStoredServerId,
  isAddressTitle,
  ProbeError,
  ProbeFailureReason,
  removeSavedServer,
  renameSavedServer,
  resolveServerConnection,
  restoreLastConnection,
  upsertSavedServer,
} from "./jellyfin/connection";
export {
  authenticateByName,
  authenticateWithQuickConnect,
  checkQuickConnectEnabled,
  getStoredAuthMethod,
  getStoredServerName,
  getStoredUserId,
  getStoredUserName,
  initiateQuickConnect,
  pollQuickConnect,
  saveAuthResult,
} from "./jellyfin/auth";
export { connectToDemoServer, disconnectFromDemo, isDemoAddress, isDemoMode } from "./jellyfin/demo";

export {
  fetchFavoriteIds,
  fetchFavoriteItems,
  fetchFilteredVideos,
  fetchFolderContents,
  fetchFolderMediaKinds,
  fetchFolderPhotos,
  fetchFolderPreviewItems,
  fetchLibraryRootCount,
  FOLDER_PREVIEW_COUNT,
  FolderMediaKinds,
  fetchShuffledPage,
  fetchUserViews,
  fetchViewItemCount,
  invalidateFolderReads,
  isBook,
  isFolder,
  isPhoto,
  SHUFFLE_PAGE_SIZE,
} from "./jellyfin/library";
export {
  deleteItem,
  fetchAllPlaylistItems,
  fetchIsAdministrator,
  fetchItemDetails,
  fetchItemFolderPath,
  fetchItemsByIds,
  fetchLatestItems,
  fetchLibraryName,
  fetchLibraryVideos,
  fetchPlaylistContents,
  fetchPlaylistDownloadables,
  fetchRecursiveDownloadables,
  fetchRecursivePhotos,
  fetchRecursiveVideos,
  fetchVideoDetails,
} from "./jellyfin/items";
export { fetchLibraryArtists, fetchLibraryGenres, fetchLibraryYears } from "./jellyfin/facets";
export { guideChannelCandidates, searchLiveTv, searchVideos, warmLiveTvSearch } from "./jellyfin/search";
export { invalidateLiveTvSearchIndex, liveTvSearchIndexVersion, subscribeLiveTvSearchIndex } from "./jellyfin/liveTvSearchIndex";

export { markItemPlayed, setVideoFavorite, setVideoPlayed } from "./jellyfin/userData";
export {
  clearResumePosition,
  fetchPlayedThreshold,
  fetchRecentlyPlayed,
  fetchResumeItems,
  PlaybackReportBody,
  reportPlaybackProgress,
  reportPlaybackStart,
  reportPlaybackStopped,
  updateUserItemData,
} from "./jellyfin/playback";

export { getTranscodingStreamUrl, getVideoStreamUrl, serverVideoCodecs, sourceIsHdr } from "./jellyfin/streamUrls";
export {
  getBackdropBlurUrl,
  getBackdropUrl,
  getChapterImageUrl,
  getFolderThumbnailUrl,
  getItemImageUrl,
  getLogoUrl,
  getPersonImageUrl,
  getBookFileUrl,
  getPhotoFileUrl,
  getPhotoUrl,
  getPhotoPreviewUrl,
  getPosterUrl,
  getTintUrl,
  getUserImageUrl,
  hasPoster,
  type ItemImageType,
  WEBP_ACCEPT,
} from "./jellyfin/images";
export { fetchLibraryPictures, picturesOf, type LibraryPicture } from "./jellyfin/pictures";
export { getBurnInSubtitleStream, getSubtitleUrl, getTextSubtitleStreams, isImageBasedSubtitleCodec } from "./jellyfin/subtitles";
