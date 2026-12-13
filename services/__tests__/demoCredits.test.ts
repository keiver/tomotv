import bundledJson from "@/constants/demo-credits.json";
import { BUNDLED_DEMO_CREDITS, creditLibraries, DEMO_CREDITS_URL, distinctLicenses, fetchDemoCredits, licenseShortName, newerManifest, parseDemoCredits, type DemoCredit } from "../demoCredits";

const mockFetchWithTimeout = jest.fn();
jest.mock("@/services/jellyfin/http", () => ({ fetchWithTimeout: (...args: unknown[]) => mockFetchWithTimeout(...args) }));
jest.mock("@/utils/logger", () => ({ logger: { warn: jest.fn() } }));

const credit = (library: string, title: string, more: Partial<DemoCredit> = {}): DemoCredit => ({
  library,
  title,
  by: "Someone",
  year: 2000,
  license: "CC0",
  licenseUrl: "https://creativecommons.org/publicdomain/zero/1.0/",
  source: `https://example.org/${title}`,
  image: `https://example.org/${title}.jpg`,
  ...more,
});

describe("parseDemoCredits", () => {
  it("keeps a manifest with the full shape and fills a missing year or image with null", () => {
    const parsed = parseDemoCredits({
      generated: "2026-10-24T00:00:00Z",
      items: [credit("Space", "A clip"), { ...credit("Books", "Short Fiction"), year: undefined, image: undefined }, credit("Live TV", "Sintel", { image: null })],
    });
    expect(parsed?.items.map((item) => item.year)).toEqual([2000, null, 2000]);
    expect(parsed?.items.map((item) => item.image)).toEqual(["https://example.org/A clip.jpg", null, null]);
  });

  it("rejects a manifest missing a field, a license, the generated stamp or with an empty image", () => {
    expect(parseDemoCredits(null)).toBeNull();
    expect(parseDemoCredits({ items: [credit("Space", "A clip")] })).toBeNull();
    expect(parseDemoCredits({ generated: "now", items: [credit("Space", "A clip", { license: "" })] })).toBeNull();
    expect(parseDemoCredits({ generated: "now", items: [credit("Space", "A clip", { image: "" })] })).toBeNull();
    expect(parseDemoCredits({ generated: "now", items: [{ title: "No source" }] })).toBeNull();
  });

  it("reads a manifest that spells the license fields licence and licenceUrl", () => {
    const { license, licenseUrl, ...rest } = credit("Space", "A clip");
    const parsed = parseDemoCredits({ generated: "now", items: [{ ...rest, licence: license, licenceUrl: licenseUrl }] });
    expect(parsed?.items).toEqual([credit("Space", "A clip")]);
  });
});

describe("newerManifest", () => {
  const current = { generated: "2026-10-24T10:00:00Z", items: [credit("Space", "Old")] };

  it("takes the fetched manifest only when it was generated later", () => {
    const later = { generated: "2026-10-25T10:00:00Z", items: [credit("Space", "New")] };
    const earlier = { generated: "2026-10-23T10:00:00Z", items: [credit("Space", "Older")] };
    expect(newerManifest(current, later)).toBe(later);
    expect(newerManifest(current, earlier)).toBe(current);
    expect(newerManifest(current, { ...current })).toBe(current);
    expect(newerManifest(current, null)).toBe(current);
  });
});

describe("creditLibraries", () => {
  it("groups by library in the demo's order, unknown libraries last, items in their given order", () => {
    const libraries = creditLibraries([credit("Live TV", "Sintel"), credit("Books", "Dracula"), credit("Extras", "Thing"), credit("Space", "Aurora"), credit("Books", "Jane Eyre")]);
    expect(libraries.map((group) => group.library)).toEqual(["Space", "Books", "Live TV", "Extras"]);
    expect(libraries[1].items.map((item) => item.title)).toEqual(["Dracula", "Jane Eyre"]);
  });
});

describe("licenseShortName", () => {
  it("keeps the license's first clause and drops a trailing 'text'", () => {
    expect(licenseShortName("CC BY 4.0")).toBe("CC BY 4.0");
    expect(licenseShortName("Public domain")).toBe("Public domain");
    expect(licenseShortName("CC0 1.0, public domain dedication")).toBe("CC0 1.0");
    expect(licenseShortName("Public domain text; this edition by Standard Ebooks released under CC0")).toBe("Public domain");
  });
});

describe("distinctLicenses", () => {
  it("names each license once with its page, in first-seen order", () => {
    const nasa = { license: "Public domain", licenseUrl: "https://nasa.example/license" };
    const cc = { license: "CC BY 4.0", licenseUrl: "https://creativecommons.org/licenses/by/4.0/" };
    expect(distinctLicenses([credit("Photos", "Earthrise", nasa), credit("Photos", "Carina", cc), credit("Space", "Pillars", nasa)])).toEqual([nasa, cc]);
  });
});

describe("fetchDemoCredits", () => {
  beforeEach(() => mockFetchWithTimeout.mockReset());

  it("asks the demo server for credits.json and returns the parsed manifest", async () => {
    const manifest = { generated: "2026-10-25T00:00:00Z", items: [credit("Music", "Trova de La Habana, 1918-1923")] };
    mockFetchWithTimeout.mockResolvedValue({ ok: true, json: async () => manifest });
    expect(await fetchDemoCredits()).toEqual(manifest);
    expect(mockFetchWithTimeout.mock.calls[0][0]).toBe(DEMO_CREDITS_URL);
    expect(DEMO_CREDITS_URL).toBe("https://tomotv.cubita.studio/credits.json");
  });

  it("returns null on a failed response, a malformed body or a thrown fetch", async () => {
    mockFetchWithTimeout.mockResolvedValueOnce({ ok: false, status: 503 });
    expect(await fetchDemoCredits()).toBeNull();
    mockFetchWithTimeout.mockResolvedValueOnce({ ok: true, json: async () => ({ items: "nope" }) });
    expect(await fetchDemoCredits()).toBeNull();
    mockFetchWithTimeout.mockRejectedValueOnce(new Error("offline"));
    expect(await fetchDemoCredits()).toBeNull();
  });
});

describe("the bundled manifest", () => {
  it("has the full shape, keeps every item and lists every demo library", () => {
    expect(BUNDLED_DEMO_CREDITS.items).toHaveLength(bundledJson.items.length);
    expect(BUNDLED_DEMO_CREDITS.items.length).toBeGreaterThan(0);
    expect(creditLibraries(BUNDLED_DEMO_CREDITS.items).map((group) => group.library)).toEqual(["Space", "Music", "Books", "Photos", "Shows", "Live TV", "Films"]);
  });
});
