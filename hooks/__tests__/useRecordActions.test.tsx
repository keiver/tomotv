/** Record writes: a write that landed stands even when the re-read fails, and a cancel on that stand-in reads first. */
import { useRecordActions, type RecordTarget } from "@/hooks/useRecordActions";
import { cancelSeriesTimer, cancelTimer, createSeriesTimer, createTimer, fetchSeriesTimers, fetchTimerDefaults, fetchTimers } from "@/services/jellyfinApi";
import { AnotherRecordingError, cancelRecording, checkNewRecording, recordingToReplace, recordsOnOneConnection, reserveForRecording, stopRecording } from "@/services/recordingHold";
import { showToast } from "@/services/toast";
import React, { forwardRef, useImperativeHandle } from "react";
import { Alert } from "react-native";
import TestRenderer, { act } from "react-test-renderer";

jest.mock("@/services/jellyfinApi", () => ({
  cancelSeriesTimer: jest.fn(async () => {}),
  cancelTimer: jest.fn(async () => {}),
  createSeriesTimer: jest.fn(async () => {}),
  createTimer: jest.fn(async () => {}),
  fetchTimerDefaults: jest.fn(async () => ({})),
  fetchTimers: jest.fn(async () => []),
  fetchSeriesTimers: jest.fn(async () => []),
}));
jest.mock("@/services/toast", () => ({ showToast: jest.fn() }));
jest.mock("@/services/i18n", () => ({ t: (key: string) => key }));
jest.mock("@/services/liveTvPreferences", () => ({ getLiveTvPreferences: () => ({ recordingMinutes: 60 }) }));
jest.mock("@/utils/logger", () => ({ logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() } }));
const mockRelease = jest.fn();
jest.mock("@/services/recordingHold", () => ({
  AnotherRecordingError: class extends Error {},
  reserveForRecording: jest.fn(async () => ({ free: true, release: mockRelease })),
  checkNewRecording: jest.fn(async () => undefined),
  cancelRecording: jest.fn(async () => undefined),
  recordsOnOneConnection: jest.fn(async () => false),
  recordingToReplace: jest.fn(async () => null),
  stopRecording: jest.fn(async () => undefined),
  stopRecordingCheck: jest.fn(),
}));
// The confirmation answers with the button named here; Record unless a test says otherwise.
let mockConfirmAnswer = "liveTv.record";
const alertSpy = jest.spyOn(Alert, "alert").mockImplementation((_title, _message, buttons) => {
  buttons?.find((button) => button.text === mockConfirmAnswer)?.onPress?.();
});

type Actions = ReturnType<typeof useRecordActions>;
const Harness = forwardRef<{ get: () => Actions }, { target: RecordTarget }>(({ target }, ref) => {
  const actions = useRecordActions(target);
  useImperativeHandle(ref, () => ({ get: () => actions }), [actions]);
  return null;
});
Harness.displayName = "Harness";

const now = Date.now();
const program = { StartDate: new Date(now - 60_000).toISOString(), EndDate: new Date(now + 3_600_000).toISOString() };
const target: RecordTarget = { programId: "p1", channelId: "ch1", channelName: "News", program };
const serverTimer = { Id: "t1", Name: "News", ChannelId: "ch1", ProgramId: "p1", Status: "InProgress", StartDate: program.StartDate, EndDate: program.EndDate };

async function mount() {
  const ref = React.createRef<{ get: () => Actions }>();
  await act(async () => {
    TestRenderer.create(<Harness ref={ref} target={target} />);
  });
  return ref;
}

describe("useRecordActions", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(fetchTimers).mockResolvedValue([]);
    jest.mocked(fetchSeriesTimers).mockResolvedValue([]);
    mockConfirmAnswer = "liveTv.record";
  });

  it("asks before recording and says a recording that starts now takes a one-connection provider's only stream", async () => {
    jest.mocked(recordsOnOneConnection).mockResolvedValueOnce(true);
    const ref = await mount();
    await act(async () => {
      await ref.current!.get().record();
    });
    expect(recordsOnOneConnection).toHaveBeenCalledWith("ch1");
    expect(alertSpy).toHaveBeenCalledWith("liveTv.recordConfirm", "liveTv.recordTakesOnlySlot", expect.any(Array), expect.any(Object));
    expect(createTimer).toHaveBeenCalledTimes(1);
  });

  it("writes nothing when the viewer cancels the confirmation, and says nothing of the provider for a later program", async () => {
    mockConfirmAnswer = "common.cancel";
    const ref = await mount();
    let landed: boolean | undefined;
    await act(async () => {
      landed = await ref.current!.get().record();
    });
    expect(landed).toBe(false);
    expect(createTimer).not.toHaveBeenCalled();
    expect(reserveForRecording).not.toHaveBeenCalled();
    mockConfirmAnswer = "liveTv.record";
    const later = { StartDate: new Date(now + 3_600_000).toISOString(), EndDate: new Date(now + 7_200_000).toISOString() };
    const laterRef = React.createRef<{ get: () => Actions }>();
    await act(async () => {
      TestRenderer.create(<Harness ref={laterRef} target={{ programId: "p2", channelId: "ch1", channelName: "News", program: later }} />);
    });
    jest.mocked(recordsOnOneConnection).mockClear();
    await act(async () => {
      await laterRef.current!.get().record();
    });
    expect(recordsOnOneConnection).not.toHaveBeenCalled();
    expect(alertSpy).toHaveBeenLastCalledWith("liveTv.recordConfirm", undefined, expect.any(Array), expect.any(Object));
  });

  describe("another recording on a one-connection provider", () => {
    const other = { ...serverTimer, Id: "t2", Name: "Match", ChannelId: "ch2", ProgramId: "p2" };
    beforeEach(() => {
      jest.mocked(recordsOnOneConnection).mockResolvedValue(true);
      jest.mocked(recordingToReplace).mockResolvedValue(other as never);
    });
    afterEach(() => {
      jest.mocked(recordsOnOneConnection).mockResolvedValue(false);
      jest.mocked(recordingToReplace).mockResolvedValue(null);
      jest.mocked(stopRecording).mockReset().mockResolvedValue(undefined);
    });

    it.each(["record", "recordSeries"] as const)("%s asks once, stops it and then writes", async (action) => {
      mockConfirmAnswer = "liveTv.stopAndRecord";
      const ref = await mount();
      await act(async () => void (await ref.current!.get()[action]()));
      expect(alertSpy.mock.calls.map(([title]) => title)).toEqual(["liveTv.anotherRecording"]);
      expect(stopRecording).toHaveBeenCalledWith(other, "ch1");
      const write = jest.mocked(action === "record" ? createTimer : createSeriesTimer);
      expect(write).toHaveBeenCalledTimes(1);
      expect(jest.mocked(stopRecording).mock.invocationCallOrder[0]).toBeLessThan(write.mock.invocationCallOrder[0]);
      expect(ref.current!.get().busy).toBeNull();
    });

    it.each(["cancelled", "failed"])("writes nothing when the stop is %s", async (outcome) => {
      mockConfirmAnswer = outcome === "cancelled" ? "common.cancel" : "liveTv.stopAndRecord";
      if (outcome === "failed") jest.mocked(stopRecording).mockRejectedValue(new Error("offline"));
      const ref = await mount();
      for (const action of ["record", "recordSeries"] as const) await act(async () => void (await ref.current!.get()[action]()));
      expect(stopRecording).toHaveBeenCalledTimes(outcome === "cancelled" ? 0 : 2);
      expect(createTimer).not.toHaveBeenCalled();
      expect(createSeriesTimer).not.toHaveBeenCalled();
      expect(ref.current!.get().busy).toBeNull();
    });

    it("names the reason when a recording took the connection after the confirmation", async () => {
      jest.mocked(recordingToReplace).mockResolvedValue(null);
      jest.mocked(reserveForRecording).mockRejectedValueOnce(new AnotherRecordingError());
      const ref = await mount();
      await act(async () => void (await ref.current!.get().record()));
      expect(showToast).toHaveBeenCalledWith("liveTv.anotherRecording", "error");
      expect(createTimer).not.toHaveBeenCalled();
    });

    it.each(["InProgress", "New"])("saves the series of the program already recording (%s) with no alert, stop or wait", async (Status) => {
      jest.mocked(fetchTimers).mockResolvedValue([{ ...serverTimer, Status }] as never);
      const ref = await mount();
      await act(async () => void (await ref.current!.get().recordSeries()));
      expect(createSeriesTimer).toHaveBeenCalledTimes(1);
      expect(alertSpy).not.toHaveBeenCalled();
      expect(stopRecording).not.toHaveBeenCalled();
      expect(reserveForRecording).not.toHaveBeenCalled();
    });
  });

  it("a later program on a channel recording another offers Record, never the other's Stop", async () => {
    const later = { StartDate: new Date(now + 3_600_000).toISOString(), EndDate: new Date(now + 7_200_000).toISOString() };
    jest.mocked(fetchTimers).mockResolvedValue([serverTimer] as never);
    const ref = React.createRef<{ get: () => Actions }>();
    await act(async () => {
      TestRenderer.create(<Harness ref={ref} target={{ programId: "p2", channelId: "ch1", channelName: "News", program: later }} />);
    });
    expect(ref.current!.get().timer).toBeNull();
    await act(async () => {
      await ref.current!.get().cancel();
    });
    expect(cancelTimer).not.toHaveBeenCalled();
  });

  it("a timer id pins the read to that timer while it is live, then falls back once it is cancelled", async () => {
    const future = { Id: "t9", Name: "News", ChannelId: "ch1", Status: "New", StartDate: new Date(now + 3_600_000).toISOString(), EndDate: new Date(now + 7_200_000).toISOString() };
    jest.mocked(fetchTimers).mockResolvedValue([future] as never);
    const ref = React.createRef<{ get: () => Actions }>();
    await act(async () => {
      TestRenderer.create(<Harness ref={ref} target={{ channelId: "ch1", channelName: "News", timerId: "t9" }} />);
    });
    expect(ref.current!.get().timer).toMatchObject({ Id: "t9" });
    jest.mocked(fetchTimers).mockResolvedValue([{ ...future, Status: "Cancelled" }] as never);
    await act(async () => {
      await ref.current!.get().cancel();
    });
    expect(cancelTimer).toHaveBeenCalledWith("t9");
    expect(ref.current!.get().timer).toBeNull();
  });

  it("settles after the first read, a failed one included", async () => {
    expect((await mount()).current!.get().settled).toBe(true);
    jest.mocked(fetchTimers).mockRejectedValueOnce(new Error("offline"));
    const failed = await mount();
    expect(failed.current!.get().settled).toBe(true);
    expect(failed.current!.get().timer).toBeUndefined();
  });

  it("keeps a created timer as recording when the re-read fails, without a failure toast", async () => {
    const ref = await mount();
    expect(ref.current!.get().timer).toBeNull();
    jest.mocked(fetchTimers).mockRejectedValueOnce(new Error("offline"));
    let landed: boolean | undefined;
    await act(async () => {
      landed = await ref.current!.get().record();
    });
    expect(landed).toBe(true);
    expect(createTimer).toHaveBeenCalledTimes(1);
    expect(ref.current!.get().timer).toMatchObject({ Id: "", Status: "InProgress" });
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith(expect.stringContaining("liveTv.recordingStartedFor"), "success");
  });

  it("reads the real timer before cancelling a stand-in, then cancels it by id", async () => {
    const ref = await mount();
    jest.mocked(fetchTimers).mockRejectedValueOnce(new Error("offline"));
    await act(async () => {
      await ref.current!.get().record();
    });
    jest.mocked(fetchTimers).mockResolvedValue([serverTimer] as never);
    await act(async () => {
      await ref.current!.get().cancel();
    });
    expect(cancelRecording).not.toHaveBeenCalled();
    expect(ref.current!.get().timer).toMatchObject({ Id: "t1" });
    await act(async () => {
      await ref.current!.get().cancel();
    });
    expect(cancelRecording).toHaveBeenCalledWith("t1");
  });

  it("marks a series stand-in as set, so the rule is not written twice, and never cancels it by a made-up id", async () => {
    const ref = await mount();
    jest.mocked(fetchTimers).mockRejectedValueOnce(new Error("offline"));
    await act(async () => {
      await ref.current!.get().recordSeries();
    });
    expect(createSeriesTimer).toHaveBeenCalledTimes(1);
    expect(ref.current!.get().seriesTimerId).toBeTruthy();
    await act(async () => {
      await ref.current!.get().cancelSeries();
    });
    expect(cancelSeriesTimer).not.toHaveBeenCalled();
  });

  it("an airing cancelled out of a series still shows the rule set and cancels the rule by its id", async () => {
    jest.mocked(fetchTimers).mockResolvedValue([{ ...serverTimer, Status: "Cancelled", SeriesTimerId: "s1" }] as never);
    jest.mocked(fetchSeriesTimers).mockResolvedValue([{ Id: "s1", Name: "News", ProgramId: "p0" }] as never);
    const ref = await mount();
    expect(ref.current!.get().timer).toBeNull();
    expect(ref.current!.get().seriesTimerId).toBe("s1");
    jest.mocked(fetchSeriesTimers).mockResolvedValue([]);
    await act(async () => {
      await ref.current!.get().cancelSeries();
    });
    expect(cancelSeriesTimer).toHaveBeenCalledWith("s1");
    expect(ref.current!.get().seriesTimerId).toBeNull();
  });

  it("a timer linked to a deleted rule reads as no series", async () => {
    jest.mocked(fetchTimers).mockResolvedValue([{ ...serverTimer, Status: "Cancelled", SeriesTimerId: "gone" }] as never);
    const ref = await mount();
    expect(ref.current!.get().seriesTimerId).toBeNull();
  });

  it("clears the timer when a stop landed but the re-read failed", async () => {
    jest.mocked(fetchTimers).mockResolvedValue([serverTimer] as never);
    const ref = await mount();
    jest.mocked(fetchTimers).mockRejectedValueOnce(new Error("offline"));
    await act(async () => {
      await ref.current!.get().cancel();
    });
    expect(cancelRecording).toHaveBeenCalledWith("t1");
    expect(cancelTimer).not.toHaveBeenCalled();
    expect(ref.current!.get().timer).toBeNull();
  });

  it("reports a failed write and keeps the timer as read", async () => {
    const ref = await mount();
    jest.mocked(createTimer).mockRejectedValueOnce(new Error("500"));
    jest.mocked(fetchTimerDefaults).mockResolvedValueOnce({} as never);
    let landed: boolean | undefined;
    await act(async () => {
      landed = await ref.current!.get().record();
    });
    expect(landed).toBe(false);
    expect(showToast).toHaveBeenCalledWith("liveTv.recordingFailed", "error");
    expect(ref.current!.get().timer).toBeNull();
    expect(mockRelease).toHaveBeenCalled();
  });

  it("an airing program's timer is written only after this device let its provider go", async () => {
    const ref = await mount();
    await act(async () => {
      await ref.current!.get().record();
    });
    expect(reserveForRecording).toHaveBeenCalledWith("ch1", expect.objectContaining({ endMs: Date.parse(program.EndDate) }));
    expect(jest.mocked(reserveForRecording).mock.invocationCallOrder[0]).toBeLessThan(jest.mocked(createTimer).mock.invocationCallOrder[0]);
    expect(mockRelease).not.toHaveBeenCalled();
  });

  it("waits for the connection as its own busy state, and a cancel writes no timer", async () => {
    let finish: (value: { free: boolean; release: () => void }) => void = () => {};
    jest.mocked(reserveForRecording).mockImplementationOnce(
      (_channelId, options) =>
        new Promise((resolve) => {
          finish = resolve;
          options?.signal?.addEventListener("abort", () => resolve({ free: false, release: mockRelease }));
        }),
    );
    const ref = await mount();
    let landed: Promise<boolean | undefined> | undefined;
    await act(async () => {
      landed = ref.current!.get().record();
    });
    expect(ref.current!.get().busy).toBe("waiting");
    await act(async () => {
      ref.current!.get().cancelWaiting();
      await landed;
    });
    expect(await landed).toBe(false);
    expect(createTimer).not.toHaveBeenCalled();
    expect(showToast).not.toHaveBeenCalled();
    expect(ref.current!.get().busy).toBeNull();
    finish({ free: true, release: mockRelease });
  });

  it("checks the new recording without passing a second write", async () => {
    const ref = await mount();
    await act(async () => {
      await ref.current!.get().record();
    });
    expect(checkNewRecording).toHaveBeenCalledWith("ch1", "p1");
    expect(fetchTimerDefaults).toHaveBeenLastCalledWith("p1");
    expect(createTimer).toHaveBeenCalledTimes(1);
  });

  it("a series recorded while airing only writes the rule", async () => {
    const ref = await mount();
    await act(async () => {
      await ref.current!.get().recordSeries();
    });
    expect(createSeriesTimer).toHaveBeenCalledTimes(1);
    expect(checkNewRecording).toHaveBeenCalledWith("ch1", "p1");
    expect(createTimer).not.toHaveBeenCalled();
  });

  it("a later program's timer is written without letting anything go", async () => {
    const later = { StartDate: new Date(now + 3_600_000).toISOString(), EndDate: new Date(now + 7_200_000).toISOString() };
    const ref = React.createRef<{ get: () => Actions }>();
    await act(async () => {
      TestRenderer.create(<Harness ref={ref} target={{ programId: "p2", channelId: "ch1", channelName: "News", program: later }} />);
    });
    await act(async () => {
      await ref.current!.get().record();
    });
    expect(createTimer).toHaveBeenCalled();
    expect(reserveForRecording).not.toHaveBeenCalled();
    expect(checkNewRecording).not.toHaveBeenCalled();
  });
});
