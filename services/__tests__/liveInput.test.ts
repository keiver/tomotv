/**
 * The raw TS lane: which channels read their origin with no server open, and which the server opens.
 */
import { NativeModules } from "react-native";
import { originKeyOf, rawLiveInput, splitPipeHeaders } from "../jellyfin/liveInput";
import type { JellyfinMediaSource } from "@/types/jellyfin";

const UA = { "User-Agent": "Mozilla/5.0 Chrome" };
const probeOriginReach = jest.fn();

const source = (overrides: Partial<JellyfinMediaSource> = {}): JellyfinMediaSource =>
  ({ Id: "ms", Path: "http://provider.example:8080/live/u/p/101.ts", Protocol: "Http", SupportsDirectPlay: true, RequiredHttpHeaders: UA, ...overrides }) as JellyfinMediaSource;

describe("raw live input", () => {
  beforeEach(() => {
    probeOriginReach.mockReset().mockResolvedValue("silent");
    NativeModules.LocalRemuxer = { ...(NativeModules.LocalRemuxer ?? {}), probeOriginReach, setLivePriority: jest.fn() };
  });

  it("splits a playlist line's pipe headers as the native parser does", () => {
    expect(splitPipeHeaders("http://h/1.ts|User-Agent=VLC%2F3.0&Referrer=http%3A%2F%2Fr&!X-Id=7&=bad")).toEqual({
      url: "http://h/1.ts",
      headers: { "user-agent": "VLC/3.0", referer: "http://r", "x-id": "7" },
    });
    expect(splitPipeHeaders("http://h/1.ts")).toEqual({ url: "http://h/1.ts", headers: {} });
  });

  it("keys a provider by host and port, credentials aside, so two servers on one address never share a budget", () => {
    expect(originKeyOf("http://user:pass@Provider.Example:8080/live/1.ts")).toBe("provider.example:8080");
    expect(originKeyOf("https://[2001:db8::1]:443/x.ts")).toBe("[2001:db8::1]:443");
    expect(originKeyOf("http://provider.example/live/1.ts")).toBe("provider.example");
  });

  it("preserves provider headers without a TCP preflight", () => {
    const input = rawLiveInput(source({ Path: "http://provider.example:8080/1.ts|user-agent=Own%2F1&Referer=x" }));
    expect(probeOriginReach).not.toHaveBeenCalled();
    expect(input).toEqual({
      url: "http://provider.example:8080/1.ts",
      headers: { "user-agent": "Own/1", referer: "x" },
      originKey: "provider.example:8080",
    });
  });

  it("uses the provider URL even when the native probe is unavailable", () => {
    NativeModules.LocalRemuxer = {};
    expect(rawLiveInput(source())).toMatchObject({ url: source().Path, originKey: "provider.example:8080" });
  });

  it("leaves tuners and manifests to their own resolution paths", () => {
    expect(rawLiveInput(source({ SupportsDirectPlay: false }))).toBeNull();
    expect(rawLiveInput(source({ Protocol: "Udp" }))).toBeNull();
    expect(rawLiveInput(source({ Path: "http://provider.example/live/index.m3u8" }))).toBeNull();
    expect(rawLiveInput(source({ Path: "http://jf/LiveTv/LiveStreamFiles/id/stream.ts" }))).toBeNull();
  });
});
