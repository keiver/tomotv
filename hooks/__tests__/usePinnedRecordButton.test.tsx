import { usePinnedRecordButton } from "@/hooks/usePinnedRecordButton";
import React from "react";
import TestRenderer, { act } from "react-test-renderer";

jest.mock("@/hooks/useLiveTvManagement", () => ({ useLiveTvManagement: () => true }));
jest.mock("@/hooks/useRecordActions", () => ({ useRecordActions: () => ({ timer: { Id: "1", Status: "InProgress" }, busy: null }) }));
jest.mock("@/services/i18n", () => ({ t: (key: string) => key }));

it("keeps the pinned stop button icon-only with an accessible name even on wider screens", () => {
  let result!: ReturnType<typeof usePinnedRecordButton>;
  function Harness() {
    result = usePinnedRecordButton({ channel: { Id: "1", Name: "News", Type: "TvChannel", Path: "" }, nowMs: 0, playsRecording: false, onRecordStart: jest.fn(), onRecordSettled: jest.fn() });
    return null;
  }
  let tree!: TestRenderer.ReactTestRenderer;
  act(() => {
    tree = TestRenderer.create(<Harness />);
  });
  expect(result.recordButton).toMatchObject({ icon: "stop", label: "liveTv.stopRecording", recording: true });
  expect(result.recordButton?.text).toBeUndefined();
  expect(result.mark).toBe("liveTv.recordingNow");
  act(() => tree.unmount());
});
