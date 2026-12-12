import { pinnedButtonSize } from "@/components/live-tv/pinned-corner-buttons";

jest.mock("@expo/vector-icons", () => ({ Ionicons: () => null }));

describe("pinnedButtonSize", () => {
  it("is 44 on Mac and iPad at any window width", () => {
    expect(pinnedButtonSize(1200, "Mac")).toBe(44);
    expect(pinnedButtonSize(390, "Mac")).toBe(44);
    expect(pinnedButtonSize(820, "iPad")).toBe(44);
  });

  it("is 34 on an iPhone narrower than 400pt", () => {
    expect(pinnedButtonSize(390, "iPhone")).toBe(34);
    expect(pinnedButtonSize(375, "iPhone")).toBe(34);
  });

  it("is 38 on an iPhone 400pt or wider", () => {
    expect(pinnedButtonSize(400, "iPhone")).toBe(38);
    expect(pinnedButtonSize(440, "iPhone")).toBe(38);
  });
});
