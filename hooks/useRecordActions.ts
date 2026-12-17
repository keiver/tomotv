import { t } from "@/services/i18n";
import { cancelSeriesTimer, cancelTimer, createSeriesTimer, createTimer, fetchSeriesTimers, fetchTimerDefaults, fetchTimers } from "@/services/jellyfinApi";
import { getLiveTvPreferences } from "@/services/liveTvPreferences";
import {
  AnotherRecordingError,
  cancelRecording,
  checkNewRecording,
  recordingToReplace,
  recordsOnOneConnection,
  reserveForRecording,
  stopRecording,
  stopRecordingCheck,
} from "@/services/recordingHold";
import { reportRecordingTimers } from "@/services/recordingStatus";
import { showToast } from "@/services/toast";
import type { JellyfinProgram, JellyfinSeriesTimer, JellyfinTimer } from "@/types/jellyfin";
import { cleanLabel } from "@/utils/cleanLabel";
import { activeRecordTimer, durationLabel, isActiveTimer, isAiring, programTimes } from "@/utils/guide";
import { logger } from "@/utils/logger";
import { useCallback, useEffect, useRef, useState } from "react";
import { Alert } from "react-native";

/** Asks to stop the recording using the provider's only connection. Null when none is, else whether it was stopped. */
async function confirmReplace(channelId: string, onStopping?: () => void): Promise<boolean | null> {
  const current = await recordingToReplace(channelId);
  if (!current) return null;
  const confirmed = await new Promise<boolean>((resolve) => {
    Alert.alert(
      t("liveTv.anotherRecording"),
      t("liveTv.recordReplaces").replace("{name}", () => cleanLabel(current.Name)),
      [
        { text: t("common.cancel"), style: "cancel", onPress: () => resolve(false) },
        { text: t("liveTv.stopAndRecord"), style: "destructive", onPress: () => resolve(true) },
      ],
      { cancelable: true, onDismiss: () => resolve(false) },
    );
  });
  if (!confirmed) return false;
  onStopping?.();
  try {
    await stopRecording(current, channelId);
    return true;
  } catch (err) {
    logger.error("Recording stop failed", err, { hook: "useRecordActions" });
    showToast(t("liveTv.recordingFailed"), "error");
    return false;
  }
}

/**
 * The confirmation before a recording is made: it names what records, and a recording that starts now on a
 * one-connection provider says it takes that connection, or which recording it stops. Resolves whether to record.
 */
export async function confirmRecord(name: string, startsNowOn: string | null, onStopping?: () => void): Promise<boolean> {
  const takesOnlySlot = startsNowOn ? await recordsOnOneConnection(startsNowOn).catch(() => false) : false;
  const replaced = startsNowOn && takesOnlySlot ? await confirmReplace(startsNowOn, onStopping) : null;
  if (replaced !== null) return replaced;
  return new Promise((resolve) => {
    Alert.alert(
      t("liveTv.recordConfirm").replace("{name}", name),
      takesOnlySlot ? t("liveTv.recordTakesOnlySlot") : undefined,
      [
        { text: t("common.cancel"), style: "cancel", onPress: () => resolve(false) },
        { text: t("liveTv.record"), onPress: () => resolve(true) },
      ],
      { cancelable: true, onDismiss: () => resolve(false) },
    );
  });
}

/** "waiting": a recording that starts now waits for its provider's only connection to be free. */
export type RecordBusy = "waiting" | "record" | "series" | "cancel" | "cancelSeries" | null;

/** The series rule a stand-in timer names: set, but with no id the server knows. */
const STAND_IN_SERIES_ID = "stand-in";

/** A server programme, an external programme recorded by time, or a channel recorded for the settings length. */
export interface RecordTarget {
  programId?: string;
  channelId: string;
  channelName: string;
  program?: (Pick<JellyfinProgram, "StartDate" | "EndDate"> & Partial<Pick<JellyfinProgram, "Name" | "Overview">>) | null;
  /** A known timer (a Schedule row): read by id while it is live, so a future manual timer is found. */
  timerId?: string;
}

/** The timer covering the target (undefined until read) and the writes that start or end it. */
export function useRecordActions(target: RecordTarget | null) {
  const programId = target?.programId;
  const channelId = target?.channelId ?? "";
  const channelName = target?.channelName ?? "";
  const program = target?.program ?? null;
  const timerId = target?.timerId;
  const [timer, setTimer] = useState<JellyfinTimer | null | undefined>(undefined);
  const [seriesTimerId, setSeriesTimerId] = useState<string | null | undefined>(undefined);
  const [busy, setBusy] = useState<RecordBusy>(null);
  // The first read has answered, a failure included, so a caller can wait on it.
  const [settled, setSettled] = useState(false);
  const enabled = !!target;

  const programStart = program?.StartDate;
  const programEnd = program?.EndDate;
  const readState = useCallback(async () => {
    const [timers, rules] = await Promise.all([fetchTimers(), fetchSeriesTimers()]);
    reportRecordingTimers(timers);
    const pinned = timerId ? timers.find((candidate) => candidate.Id === timerId && isActiveTimer(candidate)) : undefined;
    return {
      timer: pinned ?? activeRecordTimer(timers, { programId, channelId, program: { StartDate: programStart, EndDate: programEnd } }, Date.now()),
      seriesTimerId: programSeriesTimerId(timers, rules, programId),
    };
  }, [timerId, programId, channelId, programStart, programEnd]);
  const loadTimer = useCallback(async () => {
    const state = await readState();
    setTimer(state.timer);
    setSeriesTimerId(state.seriesTimerId);
  }, [readState]);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    readState()
      .then((state) => {
        if (cancelled) return;
        setTimer(state.timer);
        setSeriesTimerId(state.seriesTimerId);
        setSettled(true);
      })
      .catch((err) => {
        logger.warn("Timer state read failed", err, { hook: "useRecordActions" });
        if (!cancelled) setSettled(true);
      });
    return () => {
      cancelled = true;
    };
  }, [enabled, readState]);

  const waitingRef = useRef<AbortController | null>(null);

  /** A write, then a re-read; a write that landed stands even when the re-read fails, as `landed` (and `landedSeries` when given). Resolves whether the write landed. */
  const run = useCallback(
    async (kind: Exclude<RecordBusy, null>, action: () => Promise<boolean | void>, doneToast: string, landed: JellyfinTimer | null, landedSeries?: string | null): Promise<boolean> => {
      setBusy(kind);
      try {
        if ((await action()) === false) {
          setBusy(null);
          return false;
        }
      } catch (err) {
        logger.error("Recording action failed", err, { hook: "useRecordActions", kind });
        showToast(t(err instanceof AnotherRecordingError ? "liveTv.anotherRecording" : "liveTv.recordingFailed"), "error");
        setBusy(null);
        return false;
      }
      showToast(doneToast, "success");
      try {
        await loadTimer();
      } catch (err) {
        logger.warn("Timer state read failed", err, { hook: "useRecordActions" });
        setTimer(landed);
        if (landedSeries !== undefined) setSeriesTimerId(landedSeries);
      } finally {
        setBusy(null);
      }
      return true;
    },
    [loadTimer],
  );

  /** A stand-in left by a failed re-read has no ids to cancel: read the real timer instead. */
  const rereadStandIn = useCallback(async () => {
    setBusy("cancel");
    try {
      await loadTimer();
    } catch (err) {
      logger.warn("Timer state read failed", err, { hook: "useRecordActions" });
      showToast(t("liveTv.recordingFailed"), "error");
    } finally {
      setBusy(null);
    }
  }, [loadTimer]);

  const standIn = useCallback(
    (endMs: number, airing: boolean, seriesTimerId?: string): JellyfinTimer => ({
      Id: "",
      Name: channelName,
      ChannelId: channelId,
      ProgramId: programId,
      StartDate: new Date(Date.now()).toISOString(),
      EndDate: new Date(endMs).toISOString(),
      Status: airing ? "InProgress" : "New",
      SeriesTimerId: seriesTimerId,
    }),
    [channelName, channelId, programId],
  );

  /** The wait a recording that starts now does for its provider's connection: cancellable, ended by the span's end. */
  const reserveOptions = useCallback((endMs: number): ReserveOptions => {
    waitingRef.current?.abort();
    const controller = new AbortController();
    waitingRef.current = controller;
    return { signal: controller.signal, endMs, onReserved: () => setBusy("record") };
  }, []);
  const cancelWaiting = useCallback(() => waitingRef.current?.abort(), []);

  const writeRecord = useCallback(() => {
    // A program records to its end; the toast names the running length, a future program is scheduled.
    if (programId) {
      const airing = !!program && isAiring(program, Date.now());
      const remainingMs = airing && program ? programTimes(program).endMs - Date.now() : 0;
      const doneToast = remainingMs > 0 ? t("liveTv.recordingStartedFor").replace("{duration}", durationLabel(remainingMs)) : t("liveTv.recordingScheduled");
      const endMs = program ? programTimes(program).endMs : Date.now();
      return run(
        airing ? "waiting" : "record",
        () => writeAfterReserve(airing ? channelId : null, async () => createTimer(await fetchTimerDefaults(programId)), programId, reserveOptions(endMs)),
        doneToast,
        standIn(endMs, airing),
      );
    }
    if (!channelId) return;
    const nowMs = Date.now();
    const span = program ? programTimes(program) : null;
    const scheduled = !!span && Number.isFinite(span.startMs) && Number.isFinite(span.endMs) && span.endMs > span.startMs;
    if (scheduled && span.endMs <= nowMs) return;
    const startMs = scheduled ? Math.max(nowMs, span.startMs) : nowMs;
    const endMs = scheduled ? span.endMs : nowMs + getLiveTvPreferences().recordingMinutes * 60_000;
    const airing = startMs <= nowMs;
    // The timer's name becomes the recording folder; Jellyfin's scanner ignores "**/.*".
    const timerName = (program?.Name || channelName).replace(/^[.\s]+/, "") || channelId;
    return run(
      airing ? "waiting" : "record",
      () =>
        writeAfterReserve(
          airing ? channelId : null,
          async () => {
            const defaults = await fetchTimerDefaults();
            await createTimer({
              ...defaults,
              ChannelId: channelId,
              Name: timerName,
              ...(program?.Overview ? { Overview: program.Overview } : {}),
              // Written once the connection is free, so a recording that starts now starts at the write.
              StartDate: new Date(Math.max(Date.now(), startMs)).toISOString(),
              EndDate: new Date(endMs).toISOString(),
            });
          },
          undefined,
          reserveOptions(endMs),
        ),
      airing ? t("liveTv.recordingStartedFor").replace("{duration}", durationLabel(endMs - startMs)) : t("liveTv.recordingScheduled"),
      { ...standIn(endMs, airing), Name: timerName, StartDate: new Date(startMs).toISOString() },
    );
  }, [run, standIn, reserveOptions, programId, program, channelId, channelName]);
  /** Record, once the viewer confirms it. */
  const record = useCallback(async () => {
    const startMs = Date.parse(program?.StartDate ?? "");
    const startsNow = !Number.isFinite(startMs) || startMs <= Date.now();
    if (!(await confirmRecord(cleanLabel(program?.Name || channelName), startsNow && channelId ? channelId : null, () => setBusy("record")))) {
      setBusy(null);
      return false;
    }
    return writeRecord();
  }, [program, channelName, channelId, writeRecord]);
  const recordSeries = useCallback(async () => {
    const airing = !!program && isAiring(program, Date.now());
    // This program's own timer already records it, and reads New until the server has the stream.
    const startsOn = airing && timer?.ProgramId !== programId ? channelId : null;
    if (startsOn && (await recordsOnOneConnection(startsOn).catch(() => false)) && (await confirmReplace(startsOn, () => setBusy("series"))) === false) {
      setBusy(null);
      return false;
    }
    const endMs = program ? programTimes(program).endMs : Date.now();
    return run(
      startsOn ? "waiting" : "series",
      () => writeAfterReserve(startsOn, async () => createSeriesTimer(await fetchTimerDefaults(programId)), programId, { ...reserveOptions(endMs), onReserved: () => setBusy("series") }),
      t("liveTv.recordingScheduled"),
      standIn(endMs, airing, STAND_IN_SERIES_ID),
      STAND_IN_SERIES_ID,
    );
  }, [run, standIn, reserveOptions, programId, program, channelId, timer]);
  const cancel = useCallback(() => {
    if (timer && !timer.Id) return rereadStandIn();
    if (timer?.Status === "InProgress" && timer.ChannelId) stopRecordingCheck(timer.ChannelId);
    return run(
      "cancel",
      async () => (timer ? (timer.Status === "InProgress" ? cancelRecording(timer.Id) : cancelTimer(timer.Id)) : undefined),
      t(timer?.Status === "InProgress" ? "liveTv.recordingStopped" : "liveTv.recordingCanceled"),
      null,
    );
  }, [run, rereadStandIn, timer]);
  const cancelSeries = useCallback(() => {
    if (seriesTimerId === STAND_IN_SERIES_ID || (timer && !timer.Id)) return rereadStandIn();
    // The rule goes; this airing's own timer stays until the re-read says otherwise.
    const landed = timer ? { ...timer, SeriesTimerId: undefined } : null;
    return run("cancelSeries", async () => (seriesTimerId ? cancelSeriesTimer(seriesTimerId) : undefined), t("liveTv.recordingCanceled"), landed, null);
  }, [run, rereadStandIn, timer, seriesTimerId]);

  return { timer, seriesTimerId, busy, settled, record, recordSeries, cancel, cancelSeries, cancelWaiting };
}

export interface ReserveOptions {
  signal?: AbortSignal;
  /** The span's end: the wait for the connection gives up there. */
  endMs?: number;
  /** The connection is free (or the provider is not at one connection): the write is next. */
  onReserved?: () => void;
}

/**
 * A timer write that starts a recording now on `channelId`: on a one-connection provider it waits, with no deadline,
 * until this device has let go and the provider counts the connection free; a failed write lets it back. The new
 * recording is then checked for the stream. Resolves whether the timer was written.
 */
export async function writeAfterReserve(channelId: string | null, write: () => Promise<void>, programId?: string, options: ReserveOptions = {}): Promise<boolean> {
  const reservation = channelId ? await reserveForRecording(channelId, options) : null;
  if (reservation && !reservation.free) return false;
  options.onReserved?.();
  try {
    await write();
  } catch (error) {
    reservation?.release();
    throw error;
  }
  if (channelId) void checkNewRecording(channelId, programId);
  return true;
}

/** The live rule covering a program: linked from its timer in any status (a cancelled airing keeps the link), else the rule's own program. */
export function programSeriesTimerId(timers: JellyfinTimer[], rules: JellyfinSeriesTimer[], programId?: string): string | null {
  if (!programId) return null;
  const linked = timers.find((candidate) => candidate.ProgramId === programId && candidate.SeriesTimerId)?.SeriesTimerId;
  const rule = rules.find((candidate) => (linked ? candidate.Id === linked : candidate.ProgramId === programId));
  return rule?.Id ?? null;
}
