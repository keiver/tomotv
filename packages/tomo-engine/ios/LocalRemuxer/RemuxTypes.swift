//
//  RemuxTypes.swift
//  TomoTV
//
//  Data types the remux engine is configured with and reports through: the
//  master-playlist subtitle/audio descriptors, the session config, and the
//  Slipstream tier's adopted grid and rungs. Behaviour lives in RemuxSession
//  and its extensions; this file is only the shapes they pass around.
//

import Foundation

/// One subtitle rendition surfaced in the master playlist. An engine-decoded
/// text track is cut on the session grid; every other kind resolves to a single
/// full-duration segment.
struct RemuxSubtitle {
    let index: Int
    let name: String
    let language: String
    /// Jellyfin's WebVTT endpoint, for a sidecar: it is not in the container.
    let vttUrl: String
    /// Filesystem path of a track saved with a download. Served over the loopback like an
    /// image track's body: a file:// URI inside an http playlist is a scheme AVFoundation
    /// will not follow.
    let localVtt: String
    let isDefault: Bool
    /// Dialogue the viewer is meant to see with subtitles off (foreign speech, signs).
    let isForced: Bool
    /// A bitmap track (PGS, DVD/VobSub, DVB, XSUB). Jellyfin cannot render one
    /// as WebVTT, so `vttUrl` is empty and the rendition serves a cue-less
    /// playlist instead: proven on a real Apple TV to be listed and selectable
    /// in AVKit's picker while drawing nothing, which leaves the picture to us.
    /// The images come from ImageSubtitleDecoder.
    let isImage: Bool
    /// An embedded text track this engine decodes itself, as WebVTT segments on
    /// the session grid. `vttUrl` instead costs a server ffmpeg extraction
    /// before AVPlayer reports ready.
    let isEngineText: Bool
    /// The server's raw copy of an image sidecar. A track inside the file never names the server:
    /// Jellyfin reads the whole film to answer for it.
    var serverSupUrl: String = ""
    /// Where the track is read while the file is not: a server transcode carrying it beside a small picture,
    /// with `{startTicks}` and `{playSessionId}` to fill in, or the original file itself, which has neither.
    var serverTrackUrl: String = ""
    var isExternal = false
    /// The track the viewer's stored choice lands on: decoded from the start, beside the file's
    /// default and forced ones. Any other track gets its decoder when it is picked.
    var isSelected = false
    /// SDH: the rendition carries the accessibility CHARACTERISTICS (HLS authoring spec 4.5).
    var isHearingImpaired = false
    var source: SourcePosition? = nil
    /// The viewer's correction, added to every cue time when the track is served: positive delays the cues.
    var timeOffsetMs = 0
}

/// Where a track sits in the container: the nth stream of its type, of how many, and its FFmpeg codec name.
/// Jellyfin's Index is not a file position: 12.0 lists sidecars first and renumbers.
struct SourcePosition {
    let ordinal: Int
    let count: Int
    let codec: String

    init(ordinal: Int, count: Int, codec: String) {
        self.ordinal = ordinal
        self.count = count
        self.codec = codec
    }

    init?(_ raw: Any?) {
        guard let raw = raw as? [String: Any], let ordinal = raw["ordinal"] as? Int, let count = raw["count"] as? Int,
              let codec = raw["codec"] as? String, ordinal >= 0, ordinal < count, !codec.isEmpty else { return nil }
        self.init(ordinal: ordinal, count: count, codec: codec)
    }
}

/// One selectable audio track. With several tracks, every one becomes its own
/// audio-only rendition and the variant is video-only; a lone track is muxed
/// with the video as before. The order is the source's; `isDefault` names the track that opens.
struct RemuxAudioTrack {
    /// Jellyfin's stream Index: the track's identity in URLs, routes and reports. `source` is its file position.
    let index: Int
    let name: String
    let language: String
    /// Jellyfin audio-only HLS playlist for this track (main.m3u8, fMP4).
    /// Feeds the tier's "audio-lo" rendition group so the survival rung never
    /// needs the engine's source pull. Empty = no server rendition; the tier
    /// then shares the engine's audio group as before.
    let serverAudioUrl: String
    /// Channels the server rendition arrives with, written as CHANNELS. 0 = not told.
    var serverAudioChannels = 0
    var usesServerAudio = false
    var codecs = ""
    var bandwidth = 0
    var identity = ""
    var source: SourcePosition? = nil
    var isDefault = false

    /// The slot of the track that opens: the one marked default, else the first.
    static func openingPosition(_ tracks: [RemuxAudioTrack]) -> Int {
        tracks.firstIndex(where: \.isDefault) ?? 0
    }
}

struct RemuxConfig {
    let inputUrl: String
    /// Every audio track to expose, default first. Empty means "pick the best
    /// audio stream in the file".
    let audioTracks: [RemuxAudioTrack]
    let durationSeconds: Double
    let subtitles: [RemuxSubtitle]
    /// HLS VIDEO-RANGE for the variant: "SDR", "PQ" (HDR10) or "HLG". Comes
    /// from Jellyfin's stream metadata because the
    /// master playlist is served before FFmpeg has parsed the input. Required
    /// by Apple's HLS spec; AVFoundation hard-fails PQ content in a variant
    /// that doesn't declare it (-12927, found by the HDR10 harness run).
    let videoRange: String
    /// SUPPLEMENTAL-CODECS for a backward-compatible Dolby Vision source
    /// ("dvh1.08.06/db1p"), empty otherwise. Additive: CODECS keeps its hvc1
    /// token, so a player ignoring this attribute still gets the HDR10 base.
    let supplementalCodecs: String
    /// RFC 6381 CODECS for the variant (e.g. "hvc1.2.4.L123.B0,mp4a.40.2").
    /// Empty omits the attribute. Required alongside a non-SDR VIDEO-RANGE:
    /// AVFoundation refuses to select a PQ/HLG variant whose codec support it
    /// cannot verify, and with no selectable variant the whole master fails.
    let codecs: String
    /// Source video size, frame rate and peak bit rate, from the same Jellyfin
    /// metadata and for the same reason: Apple's authoring specification
    /// requires RESOLUTION (9.2), FRAME-RATE (9.15), BANDWIDTH (9.13) and
    /// AVERAGE-BANDWIDTH (9.14) on every variant, and this playlist is written
    /// before FFmpeg has opened the input. Zero omits the attribute.
    let width: Int
    let height: Int
    let frameRate: Double
    let bandwidth: Int
    /// Producer read-ahead depth in segments; 0 means the built-in default.
    /// Config-driven from JS so the cushion is tunable without a rebuild.
    let readAheadSegments: Int
    /// Segments produced before any player has asked for one; 0 means no limit beyond `readAheadSegments`.
    var idleReadAheadSegments: Int = 0
    /// Offer the I-frame rendition for scrubbing. Seeking and chapter stills use their own paths.
    var scrubThumbnails = true
    /// Slipstream ladder (memories/CLAUDE-slipstream.md): server transcode
    /// variants, sorted ascending by bandwidth. Empty (every non-gateway
    /// session) keeps the fixed 6s grid untouched. The first rung's playlist
    /// defines the ADOPTED grid; the rest are validated against it and dropped
    /// on a mismatch. Each rung is one EXT-X-STREAM-INF in the master.
    let tiers: [TierConfig]
    /// Resume position. Positive emits EXT-X-START in every media playlist
    /// (RFC 8216 §4.3.5.2, honored by tvOS, probe-verified): AVPlayer opens
    /// at the offset instead of buffering position zero and seeking away, and
    /// its first segment request drives the producer's seek-restart there.
    let startOffsetSeconds: Double
    /// Jellyfin item id, the chapter frame pool's key. Empty keeps frames in the session directory.
    var itemId: String = ""
    /// Live TV: unbounded input on a sliding-window playlist, no seeks. durationSeconds is ignored.
    var isLive: Bool = false
    /// Live segment target (Apple HLS authoring spec 7.5), independent of the VOD grid.
    var liveSegmentSeconds: Double = 6.0
    /// Live window kept on disk and listed in the playlist (AVPlayer's seekable range).
    var liveWindowSeconds: Double = 300.0
    /// Headers the input origin requires (a live manifest's User-Agent); User-Agent maps to FFmpeg's user_agent.
    var httpHeaders: [String: String] = [:]
    /// Live: the input is an origin's HLS playlist, checked for refusal alongside the open.
    var probeOrigin: Bool = false
    /// The provider whose connection budget the input spends, and how it ranks. A live input always
    /// takes a lease (on its host when nil); a file takes one per connection only when this names the provider.
    var liveOriginKey: String? = nil
    var liveRelayToken: String? = nil
    /// Connections a file's input reads over; 0 is the reader's default. Under a provider key the
    /// input opens as many of them as the budget spares, and never fewer than one.
    var inputConnections: Int = 0
    /// Live: the same channel through the server, opened once when the input itself cannot be (its headers do not apply).
    var fallbackInputUrl: String? = nil
    var livePriority: LiveConnectionBroker.Priority = .playback
    /// Live: the audio track made the default, by language code (an HLS rendition or a TS stream); empty keeps the source's default.
    var liveAudioLanguage = ""
    /// Live: the input is an HLS playlist whatever its URL's extension.
    var livePlaylist = false
    /// Live: seconds of output the media playlists wait for before they answer, the player's start buffer; 0 answers on the first segment.
    var liveBufferSeconds: Double = 0
    /// Live copy lane: the cut threshold past a segment's open keyframe; 0 is `liveSegmentSeconds`. The transcode lane keeps the target.
    var liveCopyCutSeconds: Double = 0
    /// Live: TARGETDURATION is the nearest integer of the longest segment the cut allows, not its ceiling (RFC 8216 4.3.3.1).
    var liveTargetNearest = false
    /// Live: serve LL-HLS parts (draft-pantos-hls-rfc8216bis 4.4.4.9) when the input is continuous (MPEG-TS).
    var liveLowLatency = false
    /// Live LL-HLS: the PART-TARGET, fixed for the session.
    var livePartSeconds: Double = 0.5
    /// Live LL-HLS: the least TARGETDURATION, fixed at the first answer, which comes at the first part, before a second keyframe
    /// shows the source's interval. 0: the first answer waits for the first full segment and the target is fixed from it.
    var liveLowLatencyTargetSeconds = 4
    var primaryVideoCodecs = ""
    var primaryVideoBandwidth = 0
    var videoRateEstimated = false
    var sourceBandwidth = 0
    var serverVideoOnly = false
    /// Requests fired once, unawaited, when the session stops: the app's way to end whatever a
    /// tier or audio rendition started on its server.
    var stopRequests: [StopRequest] = []
    /// The open input describes the session: its range, size, rate and bit rate, and whichever of the
    /// audio tracks, subtitles and duration the config leaves empty.
    var describesInput: Bool = false
}

/// The variant attributes a `describesInput` session reads off its own input.
struct InputDescription {
    var videoRange = ""
    var supplementalCodecs = ""
    var width = 0
    var height = 0
    var frameRate = 0.0
}

struct StopRequest {
    let url: String
    let method: String
}

struct SegmentBitrates {
    struct Sample {
        let bytes: Int
        let duration: Double
    }

    var segments: [Int: Sample] = [:]

    mutating func record(index: Int, bytes: Int, duration: Double) {
        guard index >= 0, bytes > 0, duration.isFinite, duration > 0 else { return }
        segments[index] = Sample(bytes: bytes, duration: duration)
    }

    func average(for count: Int) -> Int? {
        guard count > 0, segments.count == count, segments.keys.allSatisfy({ $0 < count }) else { return nil }
        return sampleAverage
    }

    var sampleAverage: Int? {
        let bytes = segments.values.reduce(0.0) { $0 + Double($1.bytes) }
        let seconds = segments.values.reduce(0.0) { $0 + $1.duration }
        let rate = bytes * 8 / seconds
        guard rate > 0, rate < Double(Int.max) else { return nil }
        return Int(ceil(rate))
    }

    /// The longest set of segments a peak covers (draft-pantos-hls-rfc8216bis 4.1).
    static func peakWindowLimit(_ targetDuration: Double) -> Double { targetDuration * 1.5 + 0.5 }

    func peak(targetDuration: Double) -> Int? {
        guard targetDuration.isFinite, targetDuration > 0 else { return nil }
        var maximum = 0.0
        for index in segments.keys {
            var next = index
            var bytes = 0.0
            var duration = 0.0
            while let sample = segments[next] {
                bytes += Double(sample.bytes)
                duration += sample.duration
                if duration > Self.peakWindowLimit(targetDuration) { break }
                if duration >= targetDuration * 0.5 {
                    maximum = max(maximum, bytes * 8 / duration)
                }
                if next == Int.max { break }
                next += 1
            }
        }
        guard maximum > 0, maximum < Double(Int.max) else { return nil }
        return Int(ceil(maximum))
    }

    struct IndexPoint {
        let seconds: Double
        let position: Int64
    }

    static func indexedPeak(points: [IndexPoint], durations: [Double], targetDuration: Double) -> Int? {
        guard points.count > 1, points[0].position >= 0, targetDuration.isFinite, targetDuration > 0,
              durations.allSatisfy({ $0.isFinite && $0 > 0 }),
              zip(points, points.dropFirst()).allSatisfy({ $0.seconds.isFinite && $1.seconds.isFinite && $1.seconds > $0.seconds && $1.position > $0.position }) else { return nil }
        // Compare cuts at the same microsecond precision as the demuxer index.
        func microseconds(_ seconds: Double) -> Double { (seconds * 1_000_000).rounded() }
        func boundary(_ seconds: Double, roundUp: Bool) -> Int64 {
            let cut = microseconds(seconds)
            var lower = 0
            var upper = points.count - 1
            while lower < upper {
                let middle = (lower + upper) / 2
                if microseconds(points[middle].seconds) < cut { lower = middle + 1 } else { upper = middle }
            }
            let index = !roundUp && microseconds(points[lower].seconds) > cut ? max(0, lower - 1) : lower
            return points[index].position
        }
        var maximum = 0.0
        var start = 0.0
        for index in durations.indices {
            var duration = 0.0
            for end in index..<durations.count {
                duration += durations[end]
                if duration > peakWindowLimit(targetDuration) { break }
                if duration >= targetDuration * 0.5 {
                    let bytes = boundary(start + duration, roundUp: true) - boundary(start, roundUp: false)
                    maximum = max(maximum, Double(bytes) * 8 / duration)
                }
            }
            start += durations[index]
        }
        guard maximum > 0, maximum < Double(Int.max) else { return nil }
        return Int(ceil(maximum))
    }
}

/// One adopted segment of the server tier's playlist: the server's own
/// duration and its verbatim segment URL (relative to the item's HLS root),
/// PlaySessionId included, never recomputed on our side (M1: the server's
/// grid is item-intrinsic and its URLs embed the authoritative runtimeTicks).
struct TierSegment {
    let duration: Double
    let url: String
}

/// One rung of the Slipstream ladder: a server transcode variant. Every rung of
/// an item shares the segment grid (source keyframes, item-intrinsic, M1), so
/// AVPlayer's ABR switches between rungs on aligned boundaries. The master lists
/// them beside the on-device copy, or alone once the source is unusable (masterPlaylist).
struct TierConfig {
    let playlistUrl: String
    let bandwidth: Int
    let codecs: String
    let width: Int
    let height: Int
    /// Ends this rung's own server transcode once the player has left the rung; the session stop covers it too.
    var stopRequest: StopRequest? = nil
}
