import { clearHdrFlatten, HDR_FLATTEN_KEY, HDR_FLATTEN_TTL_MS, hdrFlattenRemembered, rememberHdrFlatten } from "../hdrFlatten";
import { Settings } from "react-native";

describe("hdrFlatten", () => {
  beforeEach(() => Settings.set({ [HDR_FLATTEN_KEY]: undefined }));

  it("remembers nothing until an HDR copy is refused", () => {
    expect(hdrFlattenRemembered()).toBe(false);
  });

  it("remembers a refusal, and forgets it when cleared", () => {
    rememberHdrFlatten(1_000);
    expect(hdrFlattenRemembered(2_000)).toBe(true);
    clearHdrFlatten();
    expect(hdrFlattenRemembered(2_000)).toBe(false);
  });

  it("lets the answer expire so a new television gets the copy tried again", () => {
    rememberHdrFlatten(1_000);
    expect(hdrFlattenRemembered(1_000 + HDR_FLATTEN_TTL_MS - 1)).toBe(true);
    expect(hdrFlattenRemembered(1_000 + HDR_FLATTEN_TTL_MS)).toBe(false);
  });
});
