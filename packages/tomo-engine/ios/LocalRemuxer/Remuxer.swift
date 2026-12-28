//
//  Remuxer.swift
//  TomoTV
//
//  On-device remux engine: reads the original file from Jellyfin over HTTP
//  (byte-range capable /stream?Static=true), stream-copies the video and the
//  selected audio track into fragmented-MP4 HLS segments on disk, and models
//  the session AVPlayer sees through LocalHTTPServer (hand-written VOD
//  playlists + numbered .m4s segments).
//
//  Why this shape: AVPlayer cannot ingest decoded frames, but it plays fMP4
//  HLS natively with its own transport UI. Rewrapping the container costs
//  roughly a file copy (no decode, no encode), so an Apple TV does it in
//  stride and the server never spawns a transcode session.
//
//  Video AVPlayer cannot decode at all (VP8/VP9, MPEG-2, MPEG-4/DivX, WMV,
//  VC-1, ...) rides the same pipeline through VideoTranscoder: software
//  decode + VideoToolbox H.264 encode, gated by resolution/format in
//  the JS caller. Segments on that path are cut on ENCODED packets
//  and forced to open on an IDR, which the copy path cannot guarantee.
//
//  Seeking follows Jellyfin's own strategy: the media playlist claims the
//  whole duration upfront in uniform segments, and a request for a segment
//  far from the producer's position restarts the pipeline at the keyframe at
//  or before that segment's start. Output timestamps are never bent to make
//  that keyframe look like it sits on the boundary: one session-wide anchor
//  means presentation time always equals source media time, which is what
//  keeps the WebVTT rendition (absolute source times, served straight from
//  Jellyfin and never rebased) aligned with the picture across seeks. The
//  cost is that the generation re-muxes from the keyframe forward, so its
//  opening segment can be short at the head; that one is discarded rather
//  than published.
//
//  The mov muxer enforces monotonic DTS across fragments, so every
//  seek-restart tears down and rebuilds the OUTPUT context (input stays open
//  and just seeks). The mov muxer normalizes each rebuilt track's timeline to
//  its first packet, so finishSegment() patches every tfdt back to absolute
//  position (see patchTfdtToAbsolute); that keeps the native seek bar
//  truthful even though real fragment boundaries sit on keyframes rather
//  than exact 6-second marks, and keeps segments from different generations
//  interchangeable in one AVPlayer buffer.
//
//  The FFmpeg build ships no hls/segment muxer, so segmentation is done here:
//  the mp4 muxer
//  runs with frag_custom into a custom write callback, and every explicit
//  fragment flush closes one .m4s file.
//

import Foundation
import Libavcodec
import Libavformat
import Libavutil

// FFmpeg's error/constant macros don't survive the Clang importer.
let SWIFT_AV_PKT_FLAG_KEY: Int32 = 0x0001
private let SWIFT_AVSEEK_FLAG_BACKWARD: Int32 = 1

/// The keyframe at or before `ts`, as `avformat_seek_file` BACKWARD. A Matroska seek ends with the read on its
/// cue's cluster, yet reports success when that read's HTTP request times out (matroskadec.c ignores avio_seek).
func seekBackward(_ input: UnsafeMutablePointer<AVFormatContext>, stream: Int32, to ts: Int64) -> Int32 {
    var ret = avformat_seek_file(input, stream, Int64.min, ts, ts, SWIFT_AVSEEK_FLAG_BACKWARD)
    guard input.pointee.iformat.map({ String(cString: $0.pointee.name).hasPrefix("matroska") }) == true,
          let pb = input.pointee.pb, let st = input.pointee.streams[Int(stream >= 0 ? stream : max(0, av_find_default_stream_index(input)))]
    else { return ret }
    // seek.c's terms: a default-stream target in AV_TIME_BASE, rescaled; matroskadec.c clamps it to the first cue.
    let target = stream >= 0 ? ts : av_rescale(ts, Int64(st.pointee.time_base.den), 1_000_000 * Int64(st.pointee.time_base.num))
    for _ in 0..<2 {
        guard ret >= 0, let first = avformat_index_get_entry(st, 0),
              let cue = avformat_index_get_entry_from_timestamp(st, max(target, first.pointee.timestamp), SWIFT_AVSEEK_FLAG_BACKWARD),
              avio_tell(pb) != cue.pointee.pos else { break }
        NSLog("[LocalRemuxer] Seek to %lld left the read at byte %lld, not its cue's %lld: seeking again", ts, avio_tell(pb), cue.pointee.pos)
        ret = avformat_seek_file(input, stream, Int64.min, ts, ts, SWIFT_AVSEEK_FLAG_BACKWARD)
    }
    return ret
}

/// find_stream_info with every decoder told to skip non-key frames. A stream joined mid-GOP
/// (a tuner, a tuner recording) then costs one slice-header line instead of one per packet, and
/// the parameters still come from the first keyframe, where they always came from.
func probeStreamInfo(_ ctx: UnsafeMutablePointer<AVFormatContext>) -> Int32 {
    let count = Int(ctx.pointee.nb_streams)
    var options = [OpaquePointer?](repeating: nil, count: max(count, 1))
    for i in 0..<count { av_dict_set(&options[i], "skip_frame", "nokey", 0) }
    let ret = avformat_find_stream_info(ctx, &options)
    for i in 0..<count { av_dict_free(&options[i]) }
    return ret
}

/// A file read silent this long reconnects at its offset (http.c). A tvOS receiver can withhold its
/// reopened window until the sender's 5s persist probe (measured; XNU tcp_output.c), so 15s waits it out.
let fileSourceReadTimeoutMicros = "2000000"
/// A live read's silence guard, past any origin's own wait on a channel still starting (Dispatcharr holds an
/// admitted client silent up to its 60 s client wait): the origin ends the open first, this only ends a dead socket.
let liveSourceSilenceMicros = "75000000"

/// The terms a source read opens with: reconnects on a dropped link, a bounded wait per I/O call, no
/// trust store to verify against, and the origin's headers.
func sourceHttpOptions(headers: [String: String], reconnects: Bool = true, file: Bool = false) -> OpaquePointer? {
    var opts: OpaquePointer? = nil
    av_dict_set(&opts, "reconnect", reconnects ? "1" : "0", 0)
    av_dict_set(&opts, "reconnect_streamed", reconnects ? "1" : "0", 0)
    av_dict_set(&opts, "reconnect_delay_max", "5", 0)
    av_dict_set(&opts, "rw_timeout", file ? fileSourceReadTimeoutMicros : liveSourceSilenceMicros, 0)
    av_dict_set(&opts, "tls_verify", "0", 0)
    for (name, value) in headers {
        if name.caseInsensitiveCompare("User-Agent") == .orderedSame {
            av_dict_set(&opts, "user_agent", value, 0)
        } else {
            av_dict_set(&opts, "headers", "\(name): \(value)\r\n", AV_DICT_APPEND)
        }
    }
    return opts
}

/// A tuner's MPEG-TS carries PIDs the probe can never parameterise (a packet-less AD track, DSM-CC and
/// private sections), so it runs to FFmpeg's 7 s / 5 MB limits; every keyframe measured arrives inside 2 s.
func liveProbeBound(format: String, isLive: Bool) -> Int64? {
    guard isLive, format == "mpegts" else { return nil }
    return 2_000_000
}

/// A single remux session: FFmpeg pipeline + segment store + playlist model.
/// One session exists at a time (mirrors MultiAudioResourceLoader's model).
final class RemuxSession {
    static let segmentDuration = 6.0

    /// A WebVTT segment's wait for the read loop. Matches the video segment's,
    /// and giving up early loses those cues: a VOD segment is fetched once.
    static let subtitleSegmentWaitSeconds = 25.0
    /// How long a window behind the read stays unanswered: a seek back sends its media request beside this one.
    static let unreachableSubtitleGraceSeconds = 0.5
    /// Produce-ahead depth when the config carries none.
    static let defaultAheadWindow = 5
    /// How far ahead of the producer a request may land and still be waited for; past it, a seek.
    static let seekAheadSegments = 2
    /// Keep producing this many segments past the one AVPlayer last asked for,
    /// then idle. Bounds eager download of the source; the JS side passes a
    /// deeper cushion so a stalling remote feed can be absorbed.
    /// The keyframe grid rescales it to the same seconds, before any playlist names the grid.
    var aheadWindow: Int
    /// Half-width of the on-disk window kept around the playhead. Segments
    /// outside it are deleted; the producer can always regenerate them with a
    /// seek-restart, so this only bounds disk use. Must stay >= aheadWindow or
    /// the pruner deletes fresh segments before they are ever served.
    var keepWindow: Int
    /// `seekAheadSegments`, rescaled with the windows above.
    var seekAheadWindow = RemuxSession.seekAheadSegments
    /// Live: segments listed and kept on disk, under stateLock. A hot neighbour starts short and
    /// widens when a player adopts it.
    var liveKeepSegments: Int
    /// The live input's connection lease while the input is open; guarded by stateLock.
    var inputLease: LiveConnectionBroker.Lease?
    /// "http://127.0.0.1:{port}/{token}", set before start() by whoever serves the session.
    var loopbackBase: String?
    /// The trimmed master a live HLS input opens through the loopback; guarded by stateLock.
    var sourcePlaylist: String?
    /// The live input reads `fallbackInputUrl`, not the origin its lease counts; guarded by stateLock.
    var inputIsFallback = false

    let token = UUID().uuidString
    let config: RemuxConfig
    let dir: URL
    /// Full input cost, including tracks that are dropped on output. Caller holds stateLock.
    var sourceBandwidth: Int {
        if let rates = inputBitrates {
            if rates.total > 0 { return rates.total }
            return max(rates.video, config.bandwidth)
        }
        return config.sourceBandwidth > 0 ? config.sourceBandwidth : config.bandwidth
    }

    let stateLock = NSLock()
    /// Chapter keyframes for the tvOS info panel, from a context of their own; the
    /// pipeline never sees them. Built on the first request, under the lock.
    var frameGrabber: FrameGrabber?
    /// The I-frame rendition's own context, so a chapter frame's decode never holds an I-frame request.
    var iframeGrabber: FrameGrabber?
    /// The source's keyframes when its demuxer indexes them; the I-frame rendition falls back to the segment grid.
    var keyframeIndex: KeyframeIndex?
    /// Whether the I-frame rendition encodes SDR frames (else copies keyframes), once the pipeline has
    /// planned the video; nil leaves the rendition out (live, audio-only, Dolby Vision without a base layer).
    var iframeTranscodes: Bool?
    /// The source file's size, bounding a run of Matroska keyframes by the clusters they sit in.
    var iframeFileSize: Int64 = 0
    /// The I-frame rendition's picture: the source's when copied, fitted to 1920x1080 when encoded.
    var iframeSize: (width: Int32, height: Int32)?
    /// The I-frame sample has started (once per session, after startup).
    var iframeSamplingStarted = false
    /// The video is encoded here, so every segment opens on an IDR (under stateLock).
    var videoSegmentsOpenOnIdr = false
    /// Serves the I-frame rendition through `iframeGrabber`. Built on the first request, under the lock.
    var iframeStore: IFrameStore?
    /// Byte positions of an MPEG-TS input's times, shared by the pipeline's seeks and the grabber's.
    var byteMap: ByteTimeMap?
    let poolEpoch = ChapterFramePool.epoch
    /// Primary rendition first, then one per alternate audio track. Built on
    /// the pipeline thread before production starts; the serving side reads it
    /// under the lock.
    var renditions: [Rendition] = []
    var renditionBitrates: [String: SegmentBitrates] = [:]
    var inputBitrates: InputBitrates?
    var indexedSourcePeak: Int?
    var producingSegment = 0
    /// Seeks the pipeline restarted on, under the lock.
    var seekRestarts = 0
    /// The segment AVPlayer asked for most recently: the playhead. Note this
    /// is NOT a high-water mark: after seeking backwards it must move back, or
    /// the producer would stay throttled and freshly written segments would be
    /// pruned the instant they landed.
    var lastRequestedSegment = 0
    /// The segment each track was asked for most recently, by rendition prefix (under stateLock).
    var newestRequest: [String: Int] = [:]
    /// Set by the first primary, audio or rung request; until then the playhead is the start offset's segment.
    var firstMediaRequestSeen = false
    /// Once the first local VOD picture is served, AVPlayer owns subsequent audio picks.
    var servedOpeningVideo = false
    /// The first media playlist served and the first video init or segment asked for, each reported once as a stage.
    var mediaPlaylistReported = false
    var firstVideoRequestReported = false
    /// Bound to the master for the session. Movie conversion starts on video demand.
    var primarySelection: VideoTranscoder.RateSelection?
    var sdrSelection: VideoTranscoder.SDRSelection?
    var sdrRejections: [String] = []
    var detectedFrameRate = 0.0

    /// Read under stateLock so the master and SDR encoder use the same rate.
    var videoFrameRateLocked: Double {
        if let rate = inputDescription?.frameRate, rate > 0 { return rate }
        return config.frameRate > 0 ? config.frameRate : detectedFrameRate
    }

    var sdrPipeline: VideoRenditionPipeline?
    // Only video requests select the producer. Audio has an independent cursor.
    var sdrDemand: Int?
    // Completed source cuts handed directly to SDR, never HDR cache hits.
    var directSDR = Set<Int>()
    /// Set once the input hits EOF. `lastProducedSegment` is then the highest
    /// segment the real stream actually yielded, which can be below the last
    /// index the playlist declares when the container runs slightly shorter
    /// than the runtime Jellyfin reported.
    var reachedEnd = false
    var lastProducedSegment = 0

    var pendingSeekSegment: Int? = nil
    /// A pick of a track prepared on demand: the restart that brings it up, at the segment asked
    /// for, taken whatever the producer holds (under stateLock).
    var activationSeekSegment: Int? = nil
    /// Audio renditions (by prefix) and subtitle tracks (by index) picked while inactive; the
    /// pipeline brings them up on the activation restart (under stateLock).
    var pendingAudioActivations: Set<String> = []
    var pendingSubtitleActivations: Set<Int> = []
    /// The running generation was restarted behind the producer for a pick, and has not yet
    /// reached where the producer was (`activationSpanEnd`): a request ahead of it waits for it
    /// instead of restarting forward over it, which would leave the pick without its segments.
    var activationGeneration = false
    var activationSpanEnd = 0
    /// The app has played long enough: the converted tracks still inactive come up one per
    /// segment, at a cut, while each step keeps the segment inside its own length (under stateLock).
    var rampArmed = false
    /// The rendition the ramp brought up at the last cut; the segment now closing is its first. Pipeline thread.
    var rampActivating: String? = nil
    /// Segment indices with a live segmentURL() request currently waiting on
    /// them, with a count per index (renditions can wait on the same n
    /// concurrently). The producer refuses to throttle while one of these sits
    /// inside its production window.
    var activeWaiters: [Int: Int] = [:]
    /// The same waiting requests, counted by track (rendition prefix) and then by segment (under stateLock).
    var trackWaiters: [String: [Int: Int]] = [:]
    var cancelled = false
    var failed = false
    /// True while the pipeline is retrying a failed input read. Segment waiters
    /// stretch their deadline instead of 404ing a promised segment mid-recovery.
    var recovering = false
    /// Input throughput accounting for the cushion diagnostics (pipeline thread
    /// writes, finishSegment logs).
    var inputBytesSinceLog: Int64 = 0
    var lastThroughputLog = Date()
    /// Wall time blocked in av_read_frame while making the current segment, and the bytes that
    /// arrived in it: together one link-rate sample per segment (pipeline thread).
    var readSecondsInSegment: Double = 0
    /// Time the segment spent in the Dolby Vision rewrite and the audio encoder, beside the reads.
    var doviSecondsInSegment: Double = 0
    var audioSecondsInSegment: Double = 0
    var subtitleSecondsInSegment: Double = 0
    /// The muxer's per-packet writes, the fragment flush at the cut, and the segment file write.
    var muxSecondsInSegment: Double = 0
    var flushSecondsInSegment: Double = 0
    /// Seconds the writer spent on segment files since the last report (under stateLock): off the pipeline thread.
    var fileSecondsInSegment: Double = 0
    /// Finished segments are written here, in order, while the pipeline reads on. One in flight: the next cut
    /// waits only when the last write is still going (measured: 0.9 to 1.5 s of every 3 to 6 s segment, 60 to
    /// 90 MB each, on an Apple TV), and the session holds at most two segments' bytes.
    let segmentWriter = DispatchQueue(label: "tomo.engine.segment-writer", qos: .userInitiated)
    let segmentWriteSlots = DispatchSemaphore(value: 1)
    var bytesInSegment: Int64 = 0
    /// Bytes and read time since the last link sample (one every 512KB; pipeline thread).
    var bytesSinceLinkSample: Int64 = 0
    /// What the other transfers had carried, and when, as the running source sample began.
    var besideAtLinkSample: Int64 = 0
    var linkSampleStartedAt = Date()
    var readSecondsSinceLinkSample: Double = 0
    /// The probe mark (TransferLedger.probeMark) the running source sample began under.
    var probeMarkAtLinkSample = 0
    /// Seconds AVPlayer holds past its playhead, as the app last reported them, and whether that
    /// buffer has reached the reservoir since the last seek (under stateLock).
    var playerAheadSeconds: Double?
    var playerAheadAt = Date.distantPast
    var playerBufferFilled = false
    /// The I-frame playlist's entries, fixed at its first request (under stateLock).
    var iframeTimelineEntries: IFrameEntries?
    /// The copy's declared BANDWIDTH once a master names it (under stateLock).
    var announcedCopyBandwidth: Int?
    /// The pull since the pipeline started, for the app's pre-flight (progress(); under stateLock).
    var pulledBytes: Int64 = 0
    /// Packet reads are timed only after the input has opened and the muxers are ready.
    var readWindowStartedAt: Date?
    var pulledReadSeconds: Double = 0
    /// The input context from its open until its close, pipeline thread only: the interrupt callback
    /// reads its IO byte count for `pulledBytes` while the open, the probe and the keyframe hunt run.
    var openingInput: UnsafeMutablePointer<AVFormatContext>?
    /// `pulledBytes` when the current input was opened: its IO counter starts at zero.
    var pulledBase: Int64 = 0
    var lastInputBytesPublish: CFAbsoluteTime = 0
    /// Whether the startup link probe has answered.
    var linkProbeDone = false
    var linkWindowBytes: Int64 = 0
    var linkWindowBusySeconds: Double = 0
    var linkWindowStart = Date()
    /// Test seam: stands in for the measured link rate. Never set in production.
    var testLinkBps: Double? = nil
    /// Seconds after stop() at which each stop request is sent; a job lives two segments plus 60s
    /// without a request, so the last repeat outlives any request queued before the stop.
    var stopRepeatDelays: [Double] = [0, 5, 15, 30, 60]
    /// A rung the player left: idle this long, with two segments served elsewhere since, its own server
    /// transcode is stopped (it would otherwise run two segments plus 60 s on the server's own timer).
    var rungIdleSeconds = 12.0
    /// Rung and copy segments served, each rung's last serve and the count then, and the kill generation a
    /// request for the rung bumps so pending repeats stop (under stateLock).
    var segmentsServed = 0
    var rungServedAt: [Int: Date] = [:]
    var rungServedMark: [Int: Int] = [:]
    var rungKillGeneration: [Int: Int] = [:]
    var rungStopped: Set<Int> = []
    let startedAt = Date()

    /// Image subtitle decoders by input stream index, built once the input is
    /// open. Written on the pipeline thread, read on the HTTP queue when the app
    /// asks for a cue manifest, so every touch goes through `stateLock`.
    var imageSubtitles: [Int32: ImageSubtitleDecoder] = [:]
    let imageSubtitleChanges = ImageSubtitleChanges()
    /// PGS tracks decoded from the server's raw stream, by source index, and how far each has read.
    var serverImageSubtitles: [Int32: ImageSubtitleDecoder] = [:]
    var serverImageReadUpTo: [Int32: Double] = [:]
    /// Image tracks whose server reader has started, by source index.
    var serverImageSubtitleTracks: Set<Int> = []

    /// Text subtitle decoders, same lifetime and locking as the image ones.
    var textSubtitles: [Int32: TextSubtitleDecoder] = [:]
    /// A sidecar's WebVTT as the server sent it, by stream index, fetched once for the session.
    var remoteSubtitleBodies: [Int: Data] = [:]
    /// Time offsets changed while the session runs, by stream index; a track not here keeps the one it was configured with.
    var subtitleTimeOffsets: [Int: Int] = [:]
    /// A subtitle list swapped in while the session runs re-anchors EXT-X-START here and names a fresh master.
    var resumeOffsetSeconds: Double? = nil
    var masterGeneration = 0

    /// The decoder set is decided: every text track that will have a decoder has
    /// one. A track that got none is answered now rather than waited out.
    var subtitleDecodersBuilt = false

    /// Session timeline anchor in seconds: output time is source minus this.
    /// nil until the first keyframe fixes it.
    var sessionAnchorSeconds: Double?

    // Live state. Written on the pipeline thread, read by the playlist under stateLock.
    /// Real length of each closed live segment; cuts land on keyframes, so EXTINF is measured.
    var liveDurations: [Int: Double] = [:]
    /// Actual local cut times.
    var liveDates: [Int: Date] = [:]
    /// Output second each live segment starts at, where its subtitle window opens.
    var liveSegmentStarts: [Int: Double] = [:]
    /// One clock for every rendition, even when a burst of input produces several segments at once.
    private var liveProgramOrigin: Date?
    var liveProgramDates: [Int: Date] = [:]

    func recordLiveStartLocked(_ segment: Int, seconds: Double, now: Date = Date()) {
        let origin = liveProgramOrigin ?? now.addingTimeInterval(-seconds)
        liveProgramOrigin = origin
        liveProgramDates[segment] = origin.addingTimeInterval(seconds)
        liveDates[segment] = now
        liveSegmentStarts[segment] = seconds
        if !liveSubtitleURIs.isEmpty, let anchor = sessionAnchorSeconds {
            liveSubtitleDates[segment] = liveHlsFeed?.videoDate(at: anchor + seconds)
        }
        // Drain before a completed segment becomes visible to the subtitle route.
        if !pendingLiveCues.isEmpty { placePendingLiveCuesLocked(through: seconds, now: now) }
    }

    /// Provider time at output zero for live subtitles. The generation anchor less the video
    /// re-stamp offset, or nil to use sessionAnchorSeconds when the feed passes timestamps through.
    var liveSourceAnchorSeconds: Double?
    /// Live: the engine's own HLS client, set for a channel served from a master playlist. It parses
    /// and re-stamps a rendition that carries a discontinuity, and serves the rest through.
    var liveHlsFeed: LiveHlsFeed?
    /// Live: the trimmed master's SUBTITLES renditions (attribute lists), kept out of what FFmpeg opens.
    var liveSubtitleRenditions: [String] = []
    /// Live text subtitle track -> the playlist URI of its rendition.
    var liveSubtitleURIs: [Int: String] = [:]
    /// Provider dates, separate from the locally generated HLS presentation dates.
    var liveSubtitleDates: [Int: Date] = [:]
    var liveSubtitleCoverage: [Int32: [DateInterval]] = [:]
    /// Provider-clock cues awaiting the video cut that establishes their output window.
    var pendingLiveCues: [Int32: [TextSubtitleCue: Date]] = [:]
    /// Do not charge the wait again for every segment during a continuous outage.
    var liveSubtitleLastRead: [Int32: DispatchTime] = [:]
    var liveSubtitleOutages = Set<Int32>()
    /// Segment -> track -> when its captions were first asked for and not ready.
    var liveSubtitleFirstAsked: [Int: [Int32: DispatchTime]] = [:]
    /// Segment index -> generation that opened there. Every entry after segment 0 is a splice.
    var liveGenerationStarts: [Int: Int] = [0: 0]
    /// Splices whose bookkeeping the prune dropped; DISCONTINUITY-SEQUENCE counts them still.
    var liveDiscontinuitiesRemoved = 0
    /// Lowest segment still on disk; MEDIA-SEQUENCE.
    var firstRetainedSegment = 0
    /// The live TARGETDURATION served so far: it never falls, and rises only for a segment longer than it.
    var liveTargetDuration: Int?
    /// Last segment first advertised on each plain HLS rendition, under stateLock.
    var livePlaylistEdges: [String: (segment: Int, since: TimeInterval)] = [:]
    /// EXT-X-START's distance behind the newest segment, fixed by the first live playlist.
    var liveStartSeconds: Double?
    /// Split live HLS may start with video-only cuts. Keep them out of every rendition's opening window.
    var liveOpeningFloor: Int?
    var liveOpeningVideoPublished = false
    var liveAudioWaitStarted: Date?
    /// A live read past this time is aborted by the interrupt callback and the input reopened. Pipeline thread only.
    var liveReadDeadline: Date?
    var liveReadStalled = false
    /// The live input was lost and is reopening in place, or has reopened: the app's account of a drop.
    var onLive: (([String: Any]) -> Void)?
    /// Longest keyframe interval seen on the source, which bounds a keyframe-aligned cut's overshoot.
    var maxKeyframeGapSeconds: Double = 0
    /// Live: this session serves LL-HLS parts, set once at the open (a continuous input with `liveLowLatency` on). Under stateLock.
    var lowLatencyInput = false
    /// Broadcast when a part is cut or a segment lands; LL-HLS waits take it before stateLock, never inside it.
    let partSignal = NSCondition()
    /// LL-HLS: a segment has run past the fixed target (logged once). Under stateLock.
    var liveTargetExceeded = false
    /// Every audio stream the demuxer found, in rendition order, for a session that reads its tracks
    /// off the input (live, `describesInput`); nil until the input is open.
    var inputAudioTracks: [RemuxAudioTrack]? = nil
    /// Every subtitle track the demuxer found, same sessions: image tracks, and text ones off a file.
    var inputSubtitles: [RemuxSubtitle]? = nil
    /// The input is open and its streams read; such a session's master playlist waits for this.
    var inputStreamsResolved = false
    /// A `describesInput` session's variant attributes, once its muxers are built (under stateLock).
    var inputDescription: InputDescription?
    /// A `describesInput` session's length off the container: written once on the pipeline thread
    /// before the source is ready, like the adopted grid.
    var containerDurationSeconds: Double = 0
    /// Where the picture ends, when the container says so and it is short of the runtime. The video
    /// track decides where an item ends, so the grid ends there and audio past it is not written.
    /// Written once on the pipeline thread before the source is ready, and only while no playlist
    /// has named the grid (gridPublished). 0 = not known.
    var pictureEndSeconds: Double = 0
    /// A playlist has named the grid, which can no longer move. Under stateLock.
    var gridPublished = false
    var durationSeconds: Double {
        let declared = config.durationSeconds > 0 ? config.durationSeconds : containerDurationSeconds
        return pictureEndSeconds > 0 && pictureEndSeconds < declared ? pictureEndSeconds : declared
    }
    /// The primary rendition's init is on disk, so its video CODECS is resolved (under stateLock).
    var primaryInitWritten = false
    /// Copied video whose opening packets carry CEA-608/708 in their SEI; the master declares them.
    var embeddedCaptions = false
    /// ADTS AAC inputs' setup from Apple's parser, by input stream index; pipeline thread only.
    var adtsConfigs: [Int32: AdtsConfig] = [:]
    /// Live: the read head on the output timeline, for image cue manifests and their window.
    var demuxedUpToOutput: Double = 0

    /// Slipstream: the adopted grid, the start second of each segment, index-
    /// aligned with the server tier's playlist. Empty = fixed 6s grid.
    /// Written once on the pipeline thread before production; playlist and
    /// serving reads go through the grid helpers below.
    var adoptedStarts: [Double] = []
    /// Segment durations of the shared grid (from the canonical rung).
    var adoptedDurations: [Double] = []
    /// A copy without rungs, on a source that indexes its keyframes: each segment starts on a keyframe
    /// (output seconds), and the index timestamp a seek to that keyframe takes. Empty = fixed grid.
    /// Written once on the pipeline thread, before any playlist names the grid.
    var keyframeStarts: [Double] = []
    var keyframeSeekTimestamps: [Int64] = []
    /// The copy's grid is settled, keyframe, adopted or fixed; its playlists wait for it. Under stateLock.
    var copyGridDecided = false
    /// A session with rungs whose link carried the copy at open, cut on the source's keyframes: the rungs'
    /// grid was let go, so every master lists the copy alone (as Jellyfin never lists a copy beside
    /// re-encodes). Under stateLock.
    var copyLatched = false
    var tierSegments: [Int: [TierSegment]] = [:]
    /// Per rung id, tier segment indices with a rewrapped file on disk (prune).
    var tierMaterialized: [Int: Set<Int>] = [:]
    var supplierRecovery: [SlipstreamSupplier: SupplierRecoveryState] = [:]
    /// Why adoption declined the tier, for the report the master sends.
    var tierUnavailableReason: String? = nil
    /// The opening segment was fetched and rewrapped ahead of the master, or found unavailable.
    var tierProbeResolved = false
    /// The rung the master leads with, latched by the first master, and whether its opening fetch has ended.
    var openingRung: Int?
    var openingRungResolved = false
    /// The master leads with a rung, so the opening segment is a rung's and not the copy's.
    var rungLeads = false
    /// The master named the copy alone: there is no other variant to defer AVPlayer to.
    var copyOnlyMaster = false
    /// The master lists server rungs, so the link may not carry the copy: only then may a sidecar's
    /// server stream stand in for the demuxer.
    var ladderListed = false
    /// The rung AVPlayer last asked a segment of, and when the producer last moved to follow it.
    var lastTierRung = 0
    var lastFollowSeekAt = Date.distantPast
    /// When the player last gave up a copy segment it had asked for.
    var copyAbandonedAt = Date.distantPast
    /// Live player requests per rung segment, and the transfer behind each. Guarded by fetchLock.
    let fetchLock = NSLock()
    var fetchInterest: [String: Int] = [:]
    var fetchTasks: [String: URLSessionTask] = [:]
    /// Keys whose transfer a release cancelled; the failure that follows is the player's, not the supplier's.
    var fetchAbandoned: Set<String> = []
    /// A follow move failed to seek: the producer holds under a rung for the rest of the session.
    var followDisabled = false
    /// How long that took, for the report: a rung the server feeds slower than it plays is one
    /// the viewer waits on.
    var probeSeconds: Double = 0
    /// A master listing the tier has been served; a drop after that is a mid-session failure.
    var tierListed = false
    var tierReported = false
    /// When the session opened, the origin of the master's wait budget.
    let openedAt = Date()
    /// True once adoptTierGrid has decided (adopted OR declined). The playlist
    /// serving paths wait on this so AVPlayer can never see a pre-adoption
    /// master and a post-adoption media playlist on different grids.
    var gridResolved = false
    var tierActive: Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        return !adoptedStarts.isEmpty
    }

    /// Slipstream audio-lo: per track POSITION, the adopted server audio-only
    /// rendition: its own grid (audio segments cut on codec frames, not the
    /// video grid) plus the resolved init URL. Adopted lazily on the first
    /// rendition request; nil entry = adoption failed for this session.
    var audioLoSegments: [Int: [TierSegment]] = [:]
    var audioLoInitRemote: [Int: URL] = [:]
    var audioLoInitData: [Int: Data] = [:]
    /// Segment anchors chain within a warm server session: the next expected
    /// index and its exact start (accumulated real durations from the
    /// rewrapper). A non-sequential request re-anchors to the declared grid;
    /// bounded one-codec-frame error at the seek, none during playback.
    var audioLoChain: [Int: (next: Int, start: Double)] = [:]
    /// Materialized audio-lo segment indices per track position (prune
    /// bookkeeping; a chronic tier session would otherwise accumulate the
    /// whole film's audio on disk).
    var audioLoMaterialized: [Int: Set<Int>] = [:]
    /// Producer hold while AVPlayer plays the tier: source reads pause when
    /// segment demand is tier/audio-lo only, so a starving link is not shared
    /// with a pull nobody consumes. Any primary/engine-rendition request
    /// resumes reads instantly (the cushion is already ahead for switch-backs).
    /// distantPast so a session whose first demand is tier-only holds at once
    /// instead of competing with the tier fetches for its first 10 seconds.
    var lastPrimaryDemandAt = Date.distantPast
    var lastTierDemandAt = Date.distantPast
    /// The producer is holding its source reads under a rung, so no cue window ahead of the read will fill.
    var producerHeld = false
    /// Segment keys with a materialization in flight: a duplicate request
    /// (AVPlayer hangs up and retries slow segments) waits for the winner
    /// instead of stacking parallel server fetches of the same bytes onto
    /// the slow link that made the first fetch slow.
    let inFlightCondition = NSCondition()
    var inFlightKeys: Set<String> = []

    /// Furthest source time the read loop has actually reached, in seconds.
    ///
    /// A seek abandons everything past this point, and the subtitle decoders
    /// need to know where their knowledge stops: their model is "the last
    /// display set wins", so without it a subtitle from before a seek would be
    /// painted over a region we never read. Pipeline thread only.
    var demuxedUpTo: Double = 0

    /// Source-time spans each read generation covered, so a subtitle window waits for the read
    /// that covers it. Under stateLock.
    var readSpans: [(from: Double, upTo: Double)] = []
    /// Per subtitle track, the first entry of `readSpans` read with its decoder open. Under stateLock.
    var subtitleSpanFloor: [Int32: Int] = [:]
    var readSpanFrom: Double?
    var readSpanUpTo: Double = 0
    /// The loudness of the first audio track for every stretch the read loop has passed.
    let speechLevels = SpeechLevels()

    /// Floor, not ceil: the remainder folds into the FINAL segment (which then
    /// runs 6..<12s) instead of becoming a sub-second segment of its own. A
    /// file of 90.018s would otherwise declare a 16th segment holding 18ms
    /// that the producer can never fill: the last packet sits below the 90s
    /// boundary, EOF hits, and AVPlayer turns the declared-but-missing segment
    /// into a hard -1100 error in the final second of playback.
    var segmentCount: Int {
        if config.isLive { return Int.max }
        if !adoptedStarts.isEmpty { return adoptedStarts.count }
        if !keyframeStarts.isEmpty { return keyframeStarts.count }
        return max(1, Int(durationSeconds / Self.segmentDuration))
    }


    /// Called once, on the pipeline thread, as soon as the engine has decided
    /// what to do with every stream. The payload is the dictionary
    /// `LocalRemuxer` forwards to JS as `onEnginePlan`. Set before `start()`.
    var onPlan: (([String: Any]) -> Void)?

    /// One sample per completed segment, after publication for VOD. How long the
    /// segment took against how long it plays (src/events.ts reads it).
    var onThroughput: (([String: Any]) -> Void)?
    /// Tier sessions only: `listed` or `declined` once, from the master; `dropped` if it dies later.
    var onTier: (([String: Any]) -> Void)?
    /// Once, on the pipeline thread, with the first failure's message; JS ends its pre-flight on it.
    var onFailed: (([String: Any]) -> Void)?
    /// Startup steps from the pipeline and the first live segment from the writer.
    var onStage: (([String: Any]) -> Void)?
    var reportedFirstLiveSegment = false
    /// The measured link rate, whenever it moves materially: the app caps AVPlayer's variant choice
    /// with it (the loopback tells the player nothing about the link behind the engine).
    var onLink: (([String: Any]) -> Void)?
    /// Last rate reported to the app, so a steady link is not re-reported every sample.
    var reportedLinkBps: Double?
    enum CopyVerdict { case undecided, listed, withheld }
    var copyVerdict = CopyVerdict.undecided
    /// A master naming the copy has gone out, so the copy can no longer be taken back.
    var copyAnnounced = false
    /// The renditions are built: the copy can be produced, so a master may name it.
    var sourceReady = false
    var pipelineStarted = false
    var resolvedAudioCodecs: [String: String] = [:]
    var resolvedAudioChannels: [String: Int] = [:]
    var resolvedVideoCodecs: String?
    enum SourceState: String { case dormant, warming, ready, retryWait, unavailable }
    var sourceState = SourceState.warming
    var sourceReleased: Bool { sourceState == .dormant || sourceState == .retryWait || sourceState == .unavailable }
    var sourceUnusable: Bool { sourceState == .unavailable }
    var sourceRetryAttempts = 0
    var sourceRetryAt = Date.distantPast
    var sourceTakeoverSegment: Int?
    var sourceProbeFailure: LinkProbeFailure?
    /// The canonical playlist's own transfer rate: what the ladder is sized by when the source
    /// cannot be read at all, so the probe has nothing to say.
    var playlistLinkBps: Double?
    /// Every server transfer in flight, for a probe to count what the link carried beside it.
    let transfers = TransferLedger()
    /// Server rendition transfers inside the link window, as the spans they arrived over.
    var floorSamples: [(start: Date, end: Date, bytes: Int64)] = []
    /// The link rate every decision reads (under stateLock), and the newest floor the server
    /// renditions put under it, with when that floor was seen.
    var link: LinkEstimate?
    /// The probe readings the link follows (under stateLock).
    var linkEwma = LinkEwma()
    var wireLinkBps: Double? { link?.bps }
    var floorLinkBps: Double?
    var floorSeenAt = Date.distantPast
    var lastLinkProbeAt = Date.distantPast
    let reprobeSignal = DispatchSemaphore(value: 0)
    var reprobeAsked = false
    /// Rungs whose playlist was refused or cut on another grid; their routes answer 404.
    var rungsUnavailable: Set<Int> = []
    /// Live: AVPlayer asked for a subtitle rendition's playlist, which it does only while that rendition is selected.
    var onSubtitleRequest: (([String: Any]) -> Void)?
    /// Counts seek restarts; the first segment of a generation carries no time.
    var generation = 0
    var segmentsInGeneration = 0
    var segmentClock = Date()
    /// Set while the loop sleeps on the read-ahead cap, so that segment's time
    /// measures the cap and is flagged rather than read as slow production.
    var sleptOnCap = false

    /// What `reportPlan` last published, so a seek-restart that reaches the same
    /// decisions stays quiet instead of re-emitting on every seek.
    var lastPlanSignature: String?

    init(config: RemuxConfig) throws {
        self.config = config
        if config.serverVideoOnly { sourceState = .unavailable }
        self.aheadWindow = config.readAheadSegments > 0 ? config.readAheadSegments : Self.defaultAheadWindow
        self.keepWindow = config.isLive
            ? max(3, Int(config.liveWindowSeconds / max(1, config.liveSegmentSeconds)))
            : max(20, self.aheadWindow * 2)
        self.liveKeepSegments = max(3, Int(config.liveWindowSeconds / max(1, config.liveSegmentSeconds)))
        let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
        let root = caches.appendingPathComponent("localremux", isDirectory: true)
        // Only this session's own directory is created here. This used to wipe
        // the whole root, which deleted the segments of any session still being
        // served: the overlapping-player freeze. Sessions clean up after
        // themselves in stop(); `sweepOrphans` handles anything a crash left.
        dir = root.appendingPathComponent(token, isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    }
}
