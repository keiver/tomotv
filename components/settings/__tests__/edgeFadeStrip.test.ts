import { edgeFadeOpacity } from "@/components/settings/EdgeFadeStrip";

describe("edgeFadeOpacity", () => {
  it("is fully opaque for a cell that sits wholly inside the strip", () => {
    expect(edgeFadeOpacity(0, 240, 1740)).toBe(1);
    expect(edgeFadeOpacity(1500, 240, 1740)).toBe(1);
  });

  it("fades a cell by how much of it has passed the right edge", () => {
    const quarterOut = edgeFadeOpacity(1560, 240, 1740);
    const halfOut = edgeFadeOpacity(1620, 240, 1740);
    expect(quarterOut).toBeLessThan(1);
    expect(halfOut).toBeLessThan(quarterOut);
  });

  it("fades a cell the same way past the left edge", () => {
    expect(edgeFadeOpacity(-120, 240, 1740)).toBe(edgeFadeOpacity(1620, 240, 1740));
  });

  it("never goes fully transparent, even for a cell wholly outside the strip", () => {
    expect(edgeFadeOpacity(-500, 240, 1740)).toBe(0.02);
    expect(edgeFadeOpacity(2000, 240, 1740)).toBe(0.02);
  });

  it("is too faint to see once half the cell has passed the edge", () => {
    expect(edgeFadeOpacity(1620, 240, 1740)).toBeLessThan(0.1);
  });

  it("is fully opaque until the cell and the strip have been measured", () => {
    expect(edgeFadeOpacity(0, 0, 1740)).toBe(1);
    expect(edgeFadeOpacity(0, 240, 0)).toBe(1);
  });
});
