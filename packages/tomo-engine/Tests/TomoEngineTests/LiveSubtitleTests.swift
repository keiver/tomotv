import AVFoundation
import Libavcodec
import Libavformat
import Libavutil
import XCTest

@testable import TomoEngine

/// A live HLS channel with a WebVTT rendition beside its variant: a real-time ffmpeg feed and a
/// subtitle playlist that grows a 2s VTT segment every 2s, one cue per segment.
final class LiveSubtitleTests: PlayerTestCase {
    /// Where the feed's MPEG-TS clock starts (1.4 s), which the VTT segments map to.
    private static let feedStartTicks = 126_000

    /// `relative`: each segment carries its own map, its cue at 0.5 s of WebVTT time, as a segmenter that restarts the clock writes it.
    private final class SubtitleWriter {
        private let root: URL
        private let ticks: Int
        private let relative: Bool
        private var stopped = false
        private let lock = NSLock()

        init(root: URL, ticks: Int, relative: Bool = false) {
            self.root = root
            self.ticks = ticks
            self.relative = relative
        }

        func start() {
            DispatchQueue.global().async { [self] in
                var playlist = "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:0\n"
                var n = 0
                while true {
                    lock.lock()
                    let done = stopped
                    lock.unlock()
                    if done { return }
                    let body = relative
                        ? "WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:\(ticks + 2 * n * 90_000),LOCAL:00:00:00.000\n\n00:00:00.500 --> 00:00:01.500\nline \(n)\n"
                        : "WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:\(ticks),LOCAL:00:00:00.000\n\n"
                        + String(format: "00:%02d:%06.3f --> 00:%02d:%06.3f\nline %d\n", (2 * n) / 60, Double((2 * n) % 60) + 0.5, (2 * n) / 60, Double((2 * n) % 60) + 1.5, n)
                    try? body.write(to: root.appendingPathComponent("subs\(n).vtt"), atomically: true, encoding: .utf8)
                    playlist += "#EXTINF:2.0,\nsubs\(n).vtt\n"
                    try? playlist.write(to: root.appendingPathComponent("subs.m3u8"), atomically: true, encoding: .utf8)
                    n += 1
                    Thread.sleep(forTimeInterval: 2)
                }
            }
        }

        func stop() {
            lock.lock()
            stopped = true
            lock.unlock()
        }
    }

    /// `tsOffsetSeconds` moves the feed's clock, and the VTT map with it; `deadFirst` lists a subtitle rendition with no segments first;
    /// `codecs` is the variant's CODECS; `lowerVariantFirst` lists a lower variant of the same feed before it.
    private func startChannel(in root: URL, defaultSubtitle: Bool = false, tsOffsetSeconds: Int = 0, deadFirst: Bool = false,
                              relativeCues: Bool = false, codecs: String? = nil, lowerVariantFirst: Bool = false) throws -> (feed: Process, subtitles: SubtitleWriter) {
        let subtitles = SubtitleWriter(root: root, ticks: Self.feedStartTicks + tsOffsetSeconds * 90_000, relative: relativeCues)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        try "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:0\n".write(to: root.appendingPathComponent("dead.m3u8"), atomically: true, encoding: .utf8)
        subtitles.start()
        let feed = try startLiveFeed(in: root, tsOffsetSeconds: tsOffsetSeconds)
        let dead = deadFirst ? "#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID=\"subs\",NAME=\"Spanish\",LANGUAGE=\"es\",DEFAULT=NO,AUTOSELECT=YES,URI=\"dead.m3u8\"\n" : ""
        let master = """
        #EXTM3U
        #EXT-X-VERSION:3
        \(dead)#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",LANGUAGE="en",DEFAULT=\(defaultSubtitle ? "YES" : "NO"),AUTOSELECT=YES,URI="subs.m3u8"
        \(lowerVariantFirst ? "#EXT-X-STREAM-INF:BANDWIDTH=400000,SUBTITLES=\"subs\"\nlive.m3u8\n" : "")#EXT-X-STREAM-INF:BANDWIDTH=900000\(codecs.map { ",CODECS=\"\($0)\"" } ?? ""),SUBTITLES="subs"
        live.m3u8

        """
        try master.write(to: root.appendingPathComponent("master.m3u8"), atomically: true, encoding: .utf8)
        return (feed, subtitles)
    }

    private func text(_ response: LocalHTTPResponse) -> String {
        if case .data(let data, _) = response { return String(decoding: data, as: UTF8.self) }
        return ""
    }

    /// Every cue the engine serves for the subtitle rendition: its number and output start, in seconds.
    private func servedCues(_ session: RemuxSession, name: String = "English") -> [Int: Double] {
        let master = text(session.route("master.m3u8"))
        guard let line = master.split(separator: "\n").first(where: { $0.contains("TYPE=SUBTITLES") && $0.contains("NAME=\"\(name)\"") }),
              let uri = LiveVariantPicker.attribute("URI", in: String(line)) else { return [:] }
        var cues: [Int: Double] = [:]
        for name in text(session.route(uri)).split(separator: "\n") where name.hasSuffix(".vtt") {
            let body = text(session.route(String(name))).components(separatedBy: "\n\n").dropFirst()
            for block in body {
                let lines = block.split(separator: "\n")
                guard lines.count >= 2, let n = Int(lines[1].split(separator: " ").last ?? ""),
                      let start = lines[0].components(separatedBy: " --> ").first else { continue }
                let fields = start.split(separator: ":").compactMap { Double($0) }
                cues[n] = fields.reduce(0) { $0 * 60 + $1 }
            }
        }
        return cues
    }

    /// Seconds from binding the host AVPlayer, once the session holds its start buffer, until its clock moves,
    /// and the legible options it lists, for a channel with or without a default WebVTT rendition.
    private func playerStart(withSubtitles: Bool, bufferSeconds: Double = 0, missingPlaylist: Bool = false) throws -> (seconds: Double, legible: Int) {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("live-subs-player-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: root) }
        let channel = try startChannel(in: root, defaultSubtitle: true)
        defer {
            channel.feed.terminate()
            channel.subtitles.stop()
        }
        let origin = try RecordingDirectoryServer(root: root)
        defer { origin.stop() }
        if missingPlaylist { origin.refusals = ["/subs.m3u8": 100] }
        var config = makeConfig(durationSeconds: 0, inputUrl: "\(origin.base)/\(withSubtitles ? "master" : "live").m3u8", audioTracks: [], isLive: true, liveSegmentSeconds: 2)
        config.liveBufferSeconds = bufferSeconds
        let session = try RemuxSession(config: config)
        let loopback = LocalHTTPServer { path in
            let parts = path.split(separator: "/").map(String.init)
            return parts.count == 2 && parts[0] == session.token ? session.route(parts[1]) : .notFound
        }
        let pending = DispatchSemaphore(value: 0)
        if missingPlaylist {
            loopback.requestObserver = { request in
                if request.path.hasSuffix(".vtt") {
                    XCTAssertEqual(request.status, 200)
                    let waitMs = RemuxSession.liveCaptionRetrySeconds * 1000
                    if Double(request.doneMs) >= waitMs - 100 && Double(request.doneMs) < waitMs + 1000 { pending.signal() }
                }
            }
        }
        let port = try loopback.start()
        defer { loopback.stop() }
        session.loopbackBase = "http://127.0.0.1:\(port)/\(session.token)"
        session.start()
        defer { session.stop() }
        if bufferSeconds > 0 {
            XCTAssertTrue(spinMainRunLoop(seconds: 40) { (session.progress()["bufferedSeconds"] as? Double ?? 0) >= bufferSeconds }, "the engine never held \(bufferSeconds)s")
        }
        let bound = Date()
        let player = AVPlayer(url: try XCTUnwrap(URL(string: "\(session.loopbackBase!)/master.m3u8")))
        player.play()
        XCTAssertTrue(spinMainRunLoop(seconds: 60) { player.currentItem?.status == .readyToPlay && player.currentTime().seconds > 0.5 },
                      "never played: \(String(describing: player.currentItem?.error))")
        let seconds = Date().timeIntervalSince(bound)
        let legible = player.currentItem?.asset.mediaSelectionGroup(forMediaCharacteristic: .legible)?.options.count ?? 0
        if missingPlaylist {
            let item = try XCTUnwrap(player.currentItem)
            let group = try XCTUnwrap(item.asset.mediaSelectionGroup(forMediaCharacteristic: .legible))
            item.select(try XCTUnwrap(group.options.first), in: group)
            XCTAssertTrue(spinMainRunLoop(seconds: 8) { pending.wait(timeout: .now()) == .success })
            let position = player.currentTime().seconds
            XCTAssertTrue(spinMainRunLoop(seconds: 15) { player.currentTime().seconds > position + 5 })
        }
        player.pause()
        return (seconds, legible)
    }

    /// A successfully fetched empty VTT covers the opening cut while a later file
    /// is still downloading. Use different video and subtitle sequence numbers.
    func testEmptyOpeningVttDoesNotTriggerAVPlayerBackoff() throws {
        guard FileManager.default.isExecutableFile(atPath: hostFfmpeg) else { throw XCTSkip("missing ffmpeg") }
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        func write(_ name: String, _ text: String) throws {
            try text.write(to: root.appendingPathComponent(name), atomically: true, encoding: .utf8)
        }
        let encoder = Process()
        encoder.executableURL = URL(fileURLWithPath: hostFfmpeg)
        encoder.arguments = ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=25", "-t", "20",
                             "-c:v", "libx264", "-g", "125", "-sc_threshold", "0", "-output_ts_offset", "100",
                             "-f", "hls", "-hls_time", "5", root.appendingPathComponent("video.m3u8").path]
        try encoder.run()
        encoder.waitUntilExit()
        XCTAssertEqual(encoder.terminationStatus, 0)
        try write("master.m3u8", """
        #EXTM3U
        #EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",LANGUAGE="en",DEFAULT=YES,AUTOSELECT=YES,URI="subs.m3u8"
        #EXT-X-STREAM-INF:BANDWIDTH=900000,SUBTITLES="subs"
        video.m3u8

        """)
        let header = "#EXTM3U\n#EXT-X-TARGETDURATION:5\n#EXT-X-DISCONTINUITY-SEQUENCE:4\n"
        let date = "#EXT-X-PROGRAM-DATE-TIME:2026-12-15T17:17:40.000Z\n"
        try write("video.m3u8", header + "#EXT-X-MEDIA-SEQUENCE:6303\n" + date
                  + (0..<4).map { "#EXTINF:5,\nvideo\($0).ts\n" }.joined())
        let slow = try RecordingDirectoryServer(root: root)
        defer { slow.stop() }
        slow.latency = 1.5
        try write("subs.m3u8", header + "#EXT-X-MEDIA-SEQUENCE:200\n" + date
                  + (0..<3).map { "#EXTINF:5,\nsub\($0).vtt\n" }.joined()
                  + "#EXTINF:5,\n\(slow.base)/sub3.vtt\n")
        try write("sub0.vtt", "WEBVTT\n\n")
        for n in 1..<4 {
            let ts = try Data(contentsOf: root.appendingPathComponent("video\(n).ts"))
            let pts = try XCTUnwrap(TsTimestampShift.observe(Array(ts)).firstPts)
            try write("sub\(n).vtt", "WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:\(pts),LOCAL:00:00:00.000\n\n00:00:00.100 --> 00:00:02.000\nline \(n)\n")
        }
        let origin = try RecordingDirectoryServer(root: root)
        defer { origin.stop() }
        let lock = NSLock()
        var requests: [LocalHTTPRequestRecord] = []
        let run = try EngineRun(inputUrl: "\(origin.base)/master.m3u8") { request in
            lock.lock()
            requests.append(request)
            lock.unlock()
        }
        defer { run.stop() }
        XCTAssertTrue(spinMainRunLoop(seconds: 10) { run.lastSegment >= 1 && slow.requests.contains { $0.path == "/sub3.vtt" } })
        let start = Date()
        let player = AVPlayer(url: try XCTUnwrap(URL(string: "\(run.session.loopbackBase!)/master.m3u8")))
        defer { player.pause() }
        let opening = try XCTUnwrap(player.currentItem)
        opening.add(AVPlayerItemVideoOutput(pixelBufferAttributes: nil))
        let captions = try XCTUnwrap(opening.asset.mediaSelectionGroup(forMediaCharacteristic: .legible))
        opening.select(try XCTUnwrap(captions.options.first), in: captions)
        player.play()
        let started = spinMainRunLoop(seconds: 10) { player.currentItem?.status == .readyToPlay && player.currentTime().seconds > 0.1 }
        let elapsed = Date().timeIntervalSince(start)
        lock.lock()
        let served = requests
        lock.unlock()
        let statuses = served.filter { $0.path.hasSuffix("/sub10000-0.vtt") }.map(\.status)
        if !started || elapsed >= 3 || statuses != [200] {
            let item = player.currentItem
            let errors = item?.errorLog()?.events.map { "\($0.errorStatusCode) \($0.errorComment ?? "")" } ?? []
            let trace = served.map { "\($0.path.split(separator: "/").last ?? "?") \($0.status) \($0.bytes)B \($0.doneMs)ms" }
            print("[LiveSubtitleTests] startup after \(elapsed)s: item=\(String(describing: item?.status)) time=\(player.currentTime().seconds) control=\(player.timeControlStatus) wait=\(player.reasonForWaitingToPlay?.rawValue ?? "none")")
            print("[LiveSubtitleTests] itemError=\(String(describing: item?.error)) errors=\(errors) engine=\(run.snapshot) served=\(trace)")
        }
        guard started else { return XCTFail("AVPlayer never reached readyToPlay with time past 0.1s in \(elapsed)s") }
        print("[LiveSubtitleTests] silent opening: \(statuses), playing in \(elapsed)s")
        XCTAssertEqual(statuses, [200])
        XCTAssertLessThan(elapsed, 3)
        XCTAssertTrue(text(run.session.route("sub10000-1.vtt")).contains("line 1"))
        // This source is video-only. AVPlayer must get the actual format during startup.
        let master = run.session.masterPlaylist()
        XCTAssertTrue(master.contains("RESOLUTION=160x90"), master)
        XCTAssertTrue(master.contains("FRAME-RATE=25,"), master)
        XCTAssertFalse(master.contains("mp4a"), master)
    }

    /// Opt in with a live HLS master carrying an English WebVTT rendition.
    func testLiveOriginServesCaptionsWithoutHTTPRetries() throws {
        guard let source = ProcessInfo.processInfo.environment["TOMO_LIVE_WEBVTT_SOURCE"] else {
            throw XCTSkip("set TOMO_LIVE_WEBVTT_SOURCE to a captioned HLS master")
        }
        let lock = NSLock()
        var requests: [LocalHTTPRequestRecord] = []
        let run = try EngineRun(inputUrl: source, livePlaylist: true) { request in
            guard request.path.hasSuffix(".vtt") else { return }
            lock.lock()
            requests.append(request)
            lock.unlock()
        }
        defer { run.stop() }
        XCTAssertTrue(spinMainRunLoop(seconds: 30) { run.lastSegment >= 0 })
        let start = Date()
        let player = AVPlayer(url: try XCTUnwrap(URL(string: "\(run.session.loopbackBase!)/master.m3u8")))
        defer { player.pause() }
        player.isMuted = true
        player.play()
        XCTAssertTrue(spinMainRunLoop(seconds: 20) { player.currentItem?.status == .readyToPlay && player.currentTime().seconds > 0.1 })
        let elapsed = Date().timeIntervalSince(start)
        let item = try XCTUnwrap(player.currentItem)
        let group = try XCTUnwrap(item.asset.mediaSelectionGroup(forMediaCharacteristic: .legible))
        item.select(try XCTUnwrap(group.options.first), in: group)
        XCTAssertTrue(spinMainRunLoop(seconds: 30) {
            lock.lock()
            defer { lock.unlock() }
            return requests.count >= 4 && player.currentTime().seconds > 10
        })
        lock.lock()
        let results = requests
        lock.unlock()
        print("[LiveSubtitleTests] origin: playing in \(elapsed)s, VTT statuses \(results.map(\.status)), ms \(results.map(\.doneMs))")
        XCTAssertTrue(results.allSatisfy { $0.status == 200 })
    }

    func testAVPlayerAdvancesWhileDefaultCaptionsAreUnavailable() throws {
        let result = try playerStart(withSubtitles: true, missingPlaylist: true)
        XCTAssertGreaterThanOrEqual(result.legible, 1)
    }

    func testADefaultLiveSubtitleRenditionDoesNotDelayTheFirstFrameBehindTheStartBuffer() throws {
        let plain = try playerStart(withSubtitles: false, bufferSeconds: 15)
        let subtitled = try playerStart(withSubtitles: true, bufferSeconds: 15)
        print(String(format: "[LiveSubtitleTests] with a 15s start buffer, host AVPlayer playing after %.2fs without subtitles, %.2fs with a default one (%d legible option(s))",
                     plain.seconds, subtitled.seconds, subtitled.legible))
        XCTAssertGreaterThanOrEqual(subtitled.legible, 1, "the player lists no subtitle")
        XCTAssertLessThanOrEqual(subtitled.seconds, plain.seconds + 1, "the default subtitle delayed the first frame")
    }

    private final class EngineRun {
        let session: RemuxSession
        let loopback: LocalHTTPServer
        private let lock = NSLock()
        private var events: [String] = []
        private var failure: String?

        init(inputUrl: String, windowSeconds: Double = 300, livePlaylist: Bool = false, observer: ((LocalHTTPRequestRecord) -> Void)? = nil) throws {
            // Match liveSessionConfig: discover the format instead of advertising makeConfig's 1080p/AAC defaults.
            var config = makeConfig(durationSeconds: 0, inputUrl: inputUrl, videoRange: "", codecs: "",
                                    width: 0, height: 0, frameRate: 0, bandwidth: 0,
                                    isLive: true, liveSegmentSeconds: 2, liveWindowSeconds: windowSeconds)
            config.describesInput = true
            config.livePlaylist = livePlaylist
            session = try RemuxSession(config: config)
            let session = session
            loopback = LocalHTTPServer { path in
                let parts = path.split(separator: "/").map(String.init)
                return parts.count == 2 && parts[0] == session.token ? session.route(parts[1]) : .notFound
            }
            loopback.requestObserver = observer
            let port = try loopback.start()
            session.loopbackBase = "http://127.0.0.1:\(port)/\(session.token)"
            session.onLive = { [weak self] payload in
                guard let self else { return }
                self.lock.lock()
                self.events.append(payload["event"] as? String ?? "?")
                self.lock.unlock()
            }
            session.onFailed = { [weak self] payload in
                guard let self else { return }
                self.lock.lock()
                self.failure = "\(payload)"
                self.lock.unlock()
            }
            session.start()
        }

        func stop() {
            session.stop()
            loopback.stop()
        }

        var snapshot: (events: [String], failure: String?) {
            lock.lock()
            defer { lock.unlock() }
            return (events, failure)
        }

        var lastSegment: Int {
            session.mediaPlaylist().split(separator: "\n").compactMap { line in line.hasPrefix("seg") ? Int(line.dropFirst(3).dropLast(4)) : nil }.max() ?? -1
        }
    }

    /// A feed whose clock runs a minute ahead of its WebVTT time keeps its cues once the window rolls:
    /// a cue leaves with its segment, measured on the output timeline.
    func testCuesWithAMapLargerThanTheWindowStayServedAsTheWindowRolls() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("live-subs-map-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: root) }
        let channel = try startChannel(in: root, tsOffsetSeconds: 60)
        defer {
            channel.feed.terminate()
            channel.subtitles.stop()
        }
        let origin = try RecordingDirectoryServer(root: root)
        defer { origin.stop() }
        let run = try EngineRun(inputUrl: "\(origin.base)/master.m3u8", windowSeconds: 8)
        defer { run.stop() }

        let rolled = Date().addingTimeInterval(40)
        while Date() < rolled, run.lastSegment < 8 {
            if let failed = run.snapshot.failure { return XCTFail("session failed: \(failed)") }
            Thread.sleep(forTimeInterval: 0.5)
        }
        XCTAssertGreaterThanOrEqual(run.lastSegment, 8, "the window never rolled")
        let served = servedCues(run.session)
        print("[LiveSubtitleTests] window to segment \(run.lastSegment), cues served: \(served.keys.sorted())")
        XCTAssertGreaterThanOrEqual(served.count, 2, "the window's cues were pruned")
        assertOnTheTimeline(served, run.session, sourceStart: Double(Self.feedStartTicks) / 90_000 + 60)
    }

    /// Each served cue sits at its source time (the feed's clock start, plus 2n + 0.5) less the generation's anchor.
    private func assertOnTheTimeline(_ served: [Int: Double], _ session: RemuxSession, sourceStart: Double) {
        session.stateLock.lock()
        let anchor = session.sessionAnchorSeconds ?? .nan
        session.stateLock.unlock()
        for (n, start) in served {
            XCTAssertEqual(start, sourceStart + Double(2 * n) + 0.5 - anchor, accuracy: 0.01, "cue \(n)")
        }
    }

    /// Every segment carries its own map, cue times restarting at each: each cue still lands at its source time.
    func testCuesFromSegmentsThatEachCarryTheirOwnMapLandAtTheirSourceTime() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("live-subs-relative-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: root) }
        let channel = try startChannel(in: root, relativeCues: true)
        defer {
            channel.feed.terminate()
            channel.subtitles.stop()
        }
        let origin = try RecordingDirectoryServer(root: root)
        defer { origin.stop() }
        let run = try EngineRun(inputUrl: "\(origin.base)/master.m3u8")
        defer { run.stop() }

        var served: [Int: Double] = [:]
        let read = Date().addingTimeInterval(30)
        while Date() < read, served.count < 3 {
            if let failed = run.snapshot.failure { return XCTFail("session failed: \(failed)") }
            Thread.sleep(forTimeInterval: 0.5)
            served = servedCues(run.session)
        }
        XCTAssertGreaterThanOrEqual(served.count, 3, "no cue served")
        assertOnTheTimeline(served, run.session, sourceStart: Double(Self.feedStartTicks) / 90_000)
        let reads = Dictionary(grouping: origin.requests.map(\.path).filter { $0.hasSuffix(".vtt") }, by: { $0 }).mapValues(\.count)
        XCTAssertEqual(reads.values.max(), 1, "a WebVTT segment was read more than once: \(reads)")
    }

    /// Waits for `count` served cues, or the session's failure.
    private func waitForCues(_ run: EngineRun, count: Int, seconds: Double = 30) -> [Int: Double] {
        var served: [Int: Double] = [:]
        let until = Date().addingTimeInterval(seconds)
        while Date() < until, served.count < count, run.snapshot.failure == nil {
            Thread.sleep(forTimeInterval: 0.5)
            served = servedCues(run.session)
        }
        return served
    }

    /// The first read of each of the first three WebVTT segments is refused: each is read again and its cue served.
    func testASubtitleSegmentWhoseReadFailsIsReadAgain() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("live-subs-refused-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: root) }
        let channel = try startChannel(in: root)
        defer {
            channel.feed.terminate()
            channel.subtitles.stop()
        }
        let origin = try RecordingDirectoryServer(root: root)
        defer { origin.stop() }
        origin.refusals = ["/subs0.vtt": 1, "/subs1.vtt": 1, "/subs2.vtt": 1]
        let run = try EngineRun(inputUrl: "\(origin.base)/master.m3u8")
        defer { run.stop() }

        let served = waitForCues(run, count: 5)
        XCTAssertNil(run.snapshot.failure)
        XCTAssertTrue(Set([0, 1, 2]).isSubset(of: Set(served.keys)), "a refused segment's cue was never served: \(served.keys.sorted())")
        assertOnTheTimeline(served, run.session, sourceStart: Double(Self.feedStartTicks) / 90_000)
    }

    /// A variant whose CODECS names IMSC and no WebVTT offers no text track.
    func testAnImscRenditionIsNotOffered() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("live-subs-imsc-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: root) }
        let channel = try startChannel(in: root, codecs: "avc1.64001f,mp4a.40.2,stpp.ttml.im1t")
        defer {
            channel.feed.terminate()
            channel.subtitles.stop()
        }
        let origin = try RecordingDirectoryServer(root: root)
        defer { origin.stop() }
        let run = try EngineRun(inputUrl: "\(origin.base)/master.m3u8")
        defer { run.stop() }

        let started = Date().addingTimeInterval(30)
        while Date() < started, run.lastSegment < 1, run.snapshot.failure == nil { Thread.sleep(forTimeInterval: 0.5) }
        XCTAssertNil(run.snapshot.failure)
        XCTAssertGreaterThanOrEqual(run.lastSegment, 1, "the video never cut")
        run.session.stateLock.lock()
        let tracks = (run.session.inputSubtitles ?? []).filter { $0.isEngineText }
        run.session.stateLock.unlock()
        XCTAssertEqual(tracks.map(\.name), [])
    }

    /// The engine's own master read fails, so FFmpeg opens the master untrimmed: a reopen opens it untrimmed too and rides on.
    func testAnInputFirstOpenedUntrimmedReopensUntrimmed() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("live-subs-untrimmed-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: root) }
        let channel = try startChannel(in: root, lowerVariantFirst: true)
        defer {
            channel.feed.terminate()
            channel.subtitles.stop()
        }
        let origin = try RecordingDirectoryServer(root: root)
        defer { origin.stop() }
        origin.refusals = ["/master.m3u8": 1]
        let run = try EngineRun(inputUrl: "\(origin.base)/master.m3u8")
        defer { run.stop() }

        let started = Date().addingTimeInterval(30)
        while Date() < started, run.lastSegment < 2, run.snapshot.failure == nil { Thread.sleep(forTimeInterval: 0.5) }
        XCTAssertGreaterThanOrEqual(run.lastSegment, 2, "the video never cut")
        origin.goSilent()
        Thread.sleep(forTimeInterval: 16)
        origin.speakAgain()
        let before = run.lastSegment
        let resumed = Date().addingTimeInterval(45)
        while Date() < resumed, run.lastSegment < before + 3, run.snapshot.failure == nil { Thread.sleep(forTimeInterval: 0.5) }
        print("[LiveSubtitleTests] untrimmed reopen: events \(run.snapshot.events), failure \(run.snapshot.failure ?? "none")")
        XCTAssertNil(run.snapshot.failure)
        XCTAssertTrue(run.snapshot.events.contains("reopened"), "the input was never reopened: \(run.snapshot.events)")
        XCTAssertGreaterThanOrEqual(run.lastSegment, before + 3, "the video stopped after the reopen")
    }

    /// A session with generation 0 anchored at 100 s of source time and segments 0 to 4 cut, 2 s each.
    private func placedSession() throws -> RemuxSession {
        let session = try RemuxSession(config: makeConfig(durationSeconds: 0, audioTracks: [], isLive: true, liveSegmentSeconds: 2))
        session.stateLock.lock()
        session.textSubtitles[10_000] = TextSubtitleDecoder(liveStreamIndex: 10_000)
        session.sessionAnchorSeconds = 100
        for n in 0..<5 {
            session.liveSegmentStarts[n] = Double(2 * n)
            session.liveDurations[n] = 2
        }
        session.stateLock.unlock()
        return session
    }

    /// Segment 5 opens generation 1 at 10 s of output on source time `keyframe`.
    private func roll(_ session: RemuxSession, keyframe: Double) {
        session.stateLock.lock()
        session.sessionAnchorSeconds = keyframe - 10
        session.liveGenerationStarts[5] = 1
        session.liveSegmentStarts[5] = 10
        session.liveDurations[5] = 2
        session.stateLock.unlock()
    }

    private func cueTexts(_ session: RemuxSession, segment: Int) -> [String] {
        guard let body = session.liveSubtitleBody(streamIndex: 10_000, segment: segment) else { return [] }
        return body.components(separatedBy: "\n\n").dropFirst()
            .compactMap { $0.split(separator: "\n").last.map(String.init) }
    }

    /// A timeline that steps back 5 s: each generation's segments serve only their own cues.
    func testCuesAcrossATimelineThatStepsBackStayInTheirOwnGeneration() throws {
        let session = try placedSession()
        XCTAssertEqual(session.placeLiveCues([TextSubtitleCue(start: 104.5, end: 105.5, text: "before")], streamIndex: 10_000), [])
        roll(session, keyframe: 104)
        XCTAssertEqual(session.placeLiveCues([TextSubtitleCue(start: 104.5, end: 105.5, text: "after")], streamIndex: 10_000), [])
        XCTAssertEqual(cueTexts(session, segment: 2), ["before"])
        XCTAssertEqual(cueTexts(session, segment: 5), ["after"])
    }

    /// A timeline that restarts at 0: its cue waits until the video reaches it, then lands in the new generation.
    func testACueFromARestartedTimelineWaitsForTheVideoAndSurvivesThePrune() throws {
        let session = try placedSession()
        let restarted = TextSubtitleCue(start: 0.5, end: 1.5, text: "restarted")
        XCTAssertEqual(session.placeLiveCues([TextSubtitleCue(start: 104.5, end: 105.5, text: "before"), restarted], streamIndex: 10_000), [restarted])
        roll(session, keyframe: 0)
        XCTAssertEqual(session.placeLiveCues([restarted], streamIndex: 10_000), [])
        session.stateLock.lock()
        session.textSubtitles[10_000]?.dropCues(endingBefore: 8)
        session.stateLock.unlock()
        XCTAssertEqual(cueTexts(session, segment: 5), ["restarted"])
    }

    /// Provider-clock cues need the source anchor to land inside the output window.
    func testAReStampedChannelPlacesProviderClockCuesWithTheSourceAnchor() throws {
        let cue = TextSubtitleCue(start: 213.5, end: 214.5, text: "restamped")
        let pruned = try placedSession() // anchor 100, no source anchor: the cue sits 113.5 s past output 0
        XCTAssertEqual(pruned.placeLiveCues([cue], streamIndex: 10_000), [cue], "a provider-clock cue is pruned without the source anchor")

        let placed = try placedSession()
        placed.stateLock.lock()
        placed.liveSourceAnchorSeconds = 211 // provider time at output zero
        placed.stateLock.unlock()
        XCTAssertEqual(placed.placeLiveCues([cue], streamIndex: 10_000), [], "the source anchor lands the cue in the window")
        XCTAssertEqual(cueTexts(placed, segment: 1), ["restamped"]) // output 2.5 s
    }

    /// The ad runs for six seconds, but the program date advances by only five. Publish the
    /// return after the ad is read so the muxer has to carry the actual video end across the splice.
    func testLiveCueFollowsWrittenVideoAcrossOverlappingProgramDates() throws {
        for tool in [hostFfmpeg, hostFfprobe] where !FileManager.default.isExecutableFile(atPath: tool) {
            throw XCTSkip("missing \(tool)")
        }
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("live-cue-splice-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        func write(_ name: String, _ body: String) throws {
            try body.write(to: root.appendingPathComponent(name), atomically: true, encoding: .utf8)
        }
        for (name, offset) in [("ad", 1), ("show", 100)] {
            let encoder = Process()
            encoder.executableURL = URL(fileURLWithPath: hostFfmpeg)
            encoder.arguments = ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=160x90:rate=25", "-t", "6",
                                 "-c:v", "libx264", "-g", "50", "-sc_threshold", "0", "-output_ts_offset", "\(offset)",
                                 "-f", "hls", "-hls_time", "2", root.appendingPathComponent("\(name).m3u8").path]
            try encoder.run()
            encoder.waitUntilExit()
            XCTAssertEqual(encoder.terminationStatus, 0)
        }
        try write("master.m3u8", """
        #EXTM3U
        #EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",LANGUAGE="en",URI="subs.m3u8"
        #EXT-X-STREAM-INF:BANDWIDTH=900000,SUBTITLES="subs"
        video.m3u8

        """)
        let header = "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-DISCONTINUITY-SEQUENCE:7\n"
        let ad = header + "#EXT-X-PROGRAM-DATE-TIME:2026-12-15T14:23:00.000Z\n"
            + (0..<3).map { "#EXTINF:2,\nad\($0).ts\n" }.joined()
        try write("video.m3u8", ad)
        // Tie the cue to the first video packet of the second program segment, independently
        // of the feed's offset and the session's timeline calculations.
        let source = try Data(contentsOf: root.appendingPathComponent("show1.ts"))
        let pts = try XCTUnwrap(TsTimestampShift.observe(Array(source)).firstPts)
        try write("cue.vtt", "WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:\(pts),LOCAL:00:00:00.000\n\n00:00:00.000 --> 00:00:01.000\nline 1\n")
        try write("subs.m3u8", header + "#EXTINF:2,\ncue.vtt\n")
        let origin = try RecordingDirectoryServer(root: root)
        defer { origin.stop() }
        let run = try EngineRun(inputUrl: "\(origin.base)/master.m3u8")
        defer { run.stop() }
        let deadline = Date().addingTimeInterval(15)
        while Date() < deadline, run.lastSegment < 1, run.snapshot.failure == nil { Thread.sleep(forTimeInterval: 0.1) }
        XCTAssertGreaterThanOrEqual(run.lastSegment, 1)
        try write("video.m3u8", ad + "#EXT-X-DISCONTINUITY\n#EXT-X-PROGRAM-DATE-TIME:2026-12-15T14:23:05.000Z\n"
            + (0..<3).map { "#EXTINF:2,\nshow\($0).ts\n" }.joined())

        let cue = try XCTUnwrap(waitForCues(run, count: 1)[1])
        let entries = playlistEntries(run.session.mediaPlaylist())
        let splice = try XCTUnwrap(entries.firstIndex { $0.closedBySplice })
        let entry = try XCTUnwrap(entries.dropFirst(splice + 2).first)
        let dir = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("localremux").appendingPathComponent(run.session.token)
        let probe = try probeRendition(dir: dir, map: entry.map, segment: entry.name, stream: "v:0", entries: "stream=start_time")
        let video = try XCTUnwrap(probe.fields.first.flatMap(Double.init), probe.context)
        XCTAssertEqual(cue, video, accuracy: 0.001, probe.context)
    }

    /// Records each caption line AVPlayer shows and the item time it shows it at.
    private final class CaptionRecorder: NSObject, AVPlayerItemLegibleOutputPushDelegate {
        var shown: [(line: Int, at: CMTime)] = []

        func legibleOutput(_ output: AVPlayerItemLegibleOutput, didOutputAttributedStrings strings: [NSAttributedString],
                           nativeSampleBuffers nativeSamples: [Any], forItemTime itemTime: CMTime) {
            if let line = strings.first.flatMap({ Int($0.string.split(separator: " ").last ?? "") }) { shown.append((line, itemTime)) }
        }
    }

    func testCaptionsStayOnThePictureAfterAReStampedChannelLosesASegment() throws {
        try assertCaptionsStayOnThePicture(losing: ["video", "audio"])
    }

    func testAReStampedChannelThatLosesOnlyAnAudioSegmentSplicesThere() throws {
        try assertCaptionsStayOnThePicture(losing: ["audio"])
    }

    func testAServedThroughChannelThatLosesOnlyAnAudioSegmentSplicesThere() throws {
        try assertCaptionsStayOnThePicture(losing: ["audio"], reStamped: false)
    }

    func testAServedThroughChannelThatLosesLessThanItsLongestSegmentSplicesThere() throws {
        try assertCaptionsStayOnThePicture(losing: ["video", "audio"], reStamped: false, longFirstSegment: true)
    }

    func testAKeyframeReadsAheadOnlyForAudioThatLeftAWhileAgo() {
        let keyframe: Int64 = 100_000_000
        XCTAssertFalse(RemuxSession.looksAheadForAudio(endedAtUs: keyframe - 499_999, keyframeUs: keyframe))
        XCTAssertTrue(RemuxSession.looksAheadForAudio(endedAtUs: keyframe - 500_000, keyframeUs: keyframe))
        XCTAssertTrue(RemuxSession.looksAheadForAudio(endedAtUs: keyframe - 29_999_999, keyframeUs: keyframe))
        XCTAssertFalse(RemuxSession.looksAheadForAudio(endedAtUs: keyframe - 30_000_000, keyframeUs: keyframe))
    }

    /// One upstream segment never arrives, with no discontinuity tag there, on a channel the feed re-stamps or serves through.
    /// Each segment's picture is its own gray and its caption its own number: AVPlayer shows them together after the hole.
    /// No packet after it may be stretched over the hole: the sound that follows would run early by that much.
    private func assertCaptionsStayOnThePicture(losing renditions: [String], reStamped: Bool = true, longFirstSegment: Bool = false) throws {
        guard FileManager.default.isExecutableFile(atPath: hostFfmpeg) else { throw XCTSkip("missing ffmpeg") }
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("live-hole-captions-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        func write(_ name: String, _ body: String) throws {
            try body.write(to: root.appendingPathComponent(name), atomically: true, encoding: .utf8)
        }
        let count = 9
        let missing = 2
        // The picture's first segment spans two of the 4 s steps the gray level, the captions and the sound count in.
        let extra = longFirstSegment ? 1 : 0
        func encode(_ input: [String], _ name: String) throws {
            let encoder = Process()
            encoder.executableURL = URL(fileURLWithPath: hostFfmpeg)
            encoder.arguments = ["-v", "error", "-f", "lavfi"] + input + ["-t", "\((count + extra) * 4)", "-output_ts_offset", "100", "-f", "hls", "-hls_time", "4",
                                 "-hls_list_size", "0", root.appendingPathComponent("\(name).m3u8").path]
            try encoder.run()
            encoder.waitUntilExit()
            XCTAssertEqual(encoder.terminationStatus, 0)
        }
        try encode(["-i", "color=c=gray:size=160x90:rate=25,format=yuv420p,geq=lum='30+20*floor(T/4)':cb=128:cr=128",
                    "-c:v", "libx264", "-g", "\(100 * (1 + extra))", "-sc_threshold", "0", "-force_key_frames", "expr:gte(t,(n_forced+\(extra)*gt(n_forced,0))*4)"], "video")
        try encode(["-i", "sine=frequency=440:sample_rate=48000", "-c:a", "aac"], "audio")
        try write("master.m3u8", """
        #EXTM3U
        #EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",DEFAULT=YES,AUTOSELECT=YES,URI="audio.m3u8"
        #EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",LANGUAGE="en",DEFAULT=YES,AUTOSELECT=YES,URI="subs.m3u8"
        #EXT-X-STREAM-INF:BANDWIDTH=900000,CODECS="avc1.64000b,mp4a.40.2",AUDIO="aud",SUBTITLES="subs"
        video.m3u8

        """)
        for n in 0..<count {
            let ts = try Data(contentsOf: root.appendingPathComponent("video\(n).ts"))
            let pts = try XCTUnwrap(TsTimestampShift.observe(Array(ts)).firstPts)
            try write("sub\(n).vtt", "WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:\(pts),LOCAL:00:00:00.000\n\n00:00:01.000 --> 00:00:03.000\nline \(n > 0 ? n + extra : 0)\n")
        }
        func publish(_ segments: Int) throws {
            let header = "#EXTM3U\n#EXT-X-TARGETDURATION:\(4 * (1 + extra))\n#EXT-X-MEDIA-SEQUENCE:0\n\(reStamped ? "#EXT-X-DISCONTINUITY-SEQUENCE:7\n" : "")#EXT-X-PROGRAM-DATE-TIME:2026-12-16T18:37:00.000Z\n"
            for (name, kind) in [("video", "ts"), ("audio", "ts"), ("sub", "vtt")] {
                try write(name == "sub" ? "subs.m3u8" : "\(name).m3u8", header + (0..<segments).map { "#EXTINF:4,\n\(name)\($0).\(kind)\n" }.joined())
            }
        }
        try publish(missing)
        for name in renditions {
            try FileManager.default.removeItem(at: root.appendingPathComponent("\(name)\(name == "audio" ? missing + extra : missing).ts"))
        }

        let origin = try RecordingDirectoryServer(root: root)
        defer { origin.stop() }
        let run = try EngineRun(inputUrl: "\(origin.base)/master.m3u8")
        defer { run.stop() }
        XCTAssertTrue(spinMainRunLoop(seconds: 15) { run.lastSegment >= 0 }, "\(run.snapshot)")
        try publish(count)
        XCTAssertTrue(spinMainRunLoop(seconds: 20) { run.lastSegment >= 4 }, "\(run.snapshot)")

        let player = AVPlayer(url: try XCTUnwrap(URL(string: "\(run.session.loopbackBase!)/master.m3u8")))
        defer { player.pause() }
        player.isMuted = true
        let item = try XCTUnwrap(player.currentItem)
        let picture = AVPlayerItemVideoOutput(pixelBufferAttributes: [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange])
        item.add(picture)
        let recorder = CaptionRecorder()
        let captions = AVPlayerItemLegibleOutput()
        captions.setDelegate(recorder, queue: .main)
        item.add(captions)
        let group = try XCTUnwrap(item.asset.mediaSelectionGroup(forMediaCharacteristic: .legible))
        item.select(try XCTUnwrap(group.options.first), in: group)
        XCTAssertTrue(spinMainRunLoop(seconds: 10) { item.status == .readyToPlay }, "\(String(describing: item.error))")
        item.seek(to: CMTime(seconds: 0, preferredTimescale: 600), completionHandler: nil)
        player.play()

        var onScreen: [(line: Int, picture: Int, at: Double)] = []
        var trace: [String] = []
        var shownPicture = -1
        let playlist = run.session.mediaPlaylist()
        let ended = Date().addingTimeInterval(60)
        while Date() < ended, onScreen.last?.line != count - 2 + extra {
            RunLoop.main.run(until: Date().addingTimeInterval(0.04))
            let now = item.currentTime()
            if picture.hasNewPixelBuffer(forItemTime: now), let buffer = picture.copyPixelBuffer(forItemTime: now, itemTimeForDisplay: nil) {
                CVPixelBufferLockBaseAddress(buffer, .readOnly)
                let luma = CVPixelBufferGetBaseAddressOfPlane(buffer, 0)!.assumingMemoryBound(to: UInt8.self)
                let level = Int(luma[CVPixelBufferGetBytesPerRowOfPlane(buffer, 0) * 45 + 80])
                CVPixelBufferUnlockBaseAddress(buffer, .readOnly)
                let seen = Int((Double(level - 30) / 20).rounded())
                if seen != shownPicture {
                    shownPicture = seen
                    trace.append(String(format: "picture %d at %.2f", seen, now.seconds))
                }
            }
            if let last = recorder.shown.last, last.line != onScreen.last?.line {
                onScreen.append((last.line, shownPicture, now.seconds))
                trace.append(String(format: "line %d at %.2f over picture %d", last.line, now.seconds, shownPicture))
            }
        }
        print("[LiveSubtitleTests] hole: \(trace)\n\(playlist)")
        let after = onScreen.filter { $0.line > missing + extra }
        XCTAssertGreaterThanOrEqual(after.count, 3, "\(trace)")
        XCTAssertTrue(after.allSatisfy { $0.line == $0.picture }, "\(trace)")
        XCTAssertTrue(playlist.contains("#EXT-X-DISCONTINUITY\n"), "no splice at the hole: \(playlist)")
        let dir = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("localremux").appendingPathComponent(run.session.token)
        for entry in playlistEntries(playlist) where !entry.closedBySplice {
            let probe = try probeRendition(dir: dir, map: entry.map, segment: entry.name, stream: "a:0", entries: "packet=duration_time")
            let lengths = probe.fields.flatMap { $0.split(whereSeparator: \.isNewline) }.compactMap { Double($0) }
            XCTAssertLessThan(try XCTUnwrap(lengths.max(), "\(entry.name): \(probe.context)"), 0.5, "\(entry.name) stretches a sound over the hole")
        }
        XCTAssertLessThanOrEqual(playlistEntries(playlist).dropFirst(extra).map(\.duration).max() ?? 0, 4.5, "a segment carries the hole: \(playlist)")
    }

    /// A cut that carried a hole of a second or more leaves the splice limit where it was.
    func testACutThatCarriedAHoleDoesNotRaiseTheSpliceLimit() {
        XCTAssertEqual(RemuxSession.longestLiveCut(2, cut: 3.9, largestStepUs: 1_900_000), 2)
        XCTAssertEqual(RemuxSession.longestLiveCut(2, cut: 4.2, largestStepUs: 40_000), 4.2)
    }

    /// A subtitle rendition with no segments yet is still offered, and the live one after it is followed.
    func testATrackIsFollowedFromItsOwnRenditionWhenAnEarlierOneIsDead() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("live-subs-dead-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: root) }
        let channel = try startChannel(in: root, deadFirst: true)
        defer {
            channel.feed.terminate()
            channel.subtitles.stop()
        }
        let origin = try RecordingDirectoryServer(root: root)
        defer { origin.stop() }
        let run = try EngineRun(inputUrl: "\(origin.base)/master.m3u8")
        defer { run.stop() }

        var served: [Int: Double] = [:]
        let read = Date().addingTimeInterval(30)
        while Date() < read, served.count < 2 {
            if let failed = run.snapshot.failure { return XCTFail("session failed: \(failed)") }
            Thread.sleep(forTimeInterval: 0.5)
            served = servedCues(run.session)
        }
        run.session.stateLock.lock()
        let tracks = (run.session.inputSubtitles ?? []).filter { $0.isEngineText }
        run.session.stateLock.unlock()
        XCTAssertEqual(tracks.map(\.name), ["Spanish", "English"], "every rendition the master names is offered")
        XCTAssertGreaterThanOrEqual(served.count, 2, "the English rendition's cues were not served")
        assertOnTheTimeline(served, run.session, sourceStart: Double(Self.feedStartTicks) / 90_000)
    }

    /// The video keeps cutting, with no reopen and no failure, while the subtitle rendition stops growing or goes away.
    private func assertVideoOutlivesItsSubtitles(removePlaylist: Bool) throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("live-subs-gone-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: root) }
        let channel = try startChannel(in: root)
        defer {
            channel.feed.terminate()
            channel.subtitles.stop()
        }
        let origin = try RecordingDirectoryServer(root: root)
        defer { origin.stop() }
        let run = try EngineRun(inputUrl: "\(origin.base)/master.m3u8")
        defer { run.stop() }

        let started = Date().addingTimeInterval(30)
        while Date() < started, servedCues(run.session).isEmpty {
            if let failed = run.snapshot.failure { return XCTFail("session failed: \(failed)") }
            Thread.sleep(forTimeInterval: 0.5)
        }
        XCTAssertFalse(servedCues(run.session).isEmpty, "no cue before the subtitles stopped")
        channel.subtitles.stop()
        Thread.sleep(forTimeInterval: 0.5)
        if removePlaylist { try FileManager.default.removeItem(at: root.appendingPathComponent("subs.m3u8")) }
        let before = run.lastSegment
        Thread.sleep(forTimeInterval: 30)
        print("[LiveSubtitleTests] subtitles \(removePlaylist ? "gone" : "frozen"): segment \(before) to \(run.lastSegment), events \(run.snapshot.events), failure \(run.snapshot.failure ?? "none")")
        XCTAssertNil(run.snapshot.failure)
        XCTAssertFalse(run.snapshot.events.contains("reopening"), "the channel was reopened: \(run.snapshot.events)")
        XCTAssertGreaterThanOrEqual(run.lastSegment, before + 10, "the video stopped cutting")
    }

    func testTheVideoPlaysOnWhenTheSubtitlePlaylistStopsGrowing() throws {
        try assertVideoOutlivesItsSubtitles(removePlaylist: false)
    }

    func testTheVideoPlaysOnWhenTheSubtitlePlaylistGoesAway() throws {
        try assertVideoOutlivesItsSubtitles(removePlaylist: true)
    }

    /// The engine serves the rendition's cues at their source time (WebVTT time plus the map) less the
    /// generation's anchor, before a reopen and after it.
    func testTheEngineServesALiveWebVttRenditionOnTheVideosTimelineAcrossAReopen() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("live-subs-engine-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: root) }
        let channel = try startChannel(in: root)
        defer {
            channel.feed.terminate()
            channel.subtitles.stop()
        }
        let origin = try RecordingDirectoryServer(root: root)
        defer { origin.stop() }
        let session = try RemuxSession(config: makeConfig(durationSeconds: 0, inputUrl: "\(origin.base)/master.m3u8", audioTracks: [], isLive: true, liveSegmentSeconds: 2))
        let loopback = LocalHTTPServer { path in
            let parts = path.split(separator: "/").map(String.init)
            return parts.count == 2 && parts[0] == session.token ? session.route(parts[1]) : .notFound
        }
        let port = try loopback.start()
        defer { loopback.stop() }
        session.loopbackBase = "http://127.0.0.1:\(port)/\(session.token)"
        session.start()
        defer { session.stop() }
        let source = { (n: Int) in Double(Self.feedStartTicks) / 90_000 + Double(2 * n) + 0.5 }

        var before: [Int: Double] = [:]
        let first = Date().addingTimeInterval(30)
        while Date() < first, before.count < 3 {
            Thread.sleep(forTimeInterval: 0.5)
            before = servedCues(session)
        }
        session.stateLock.lock()
        let anchor0 = session.sessionAnchorSeconds ?? .nan
        session.stateLock.unlock()
        XCTAssertGreaterThanOrEqual(before.count, 3, "no cue served")
        for (n, start) in before {
            XCTAssertEqual(start, source(n) - anchor0, accuracy: 0.01, "cue \(n) before the reopen")
        }

        origin.goSilent()
        let silencedAt = servedCues(session).keys.max() ?? 0
        Thread.sleep(forTimeInterval: 16)
        origin.speakAgain()
        // The feed ran on through the 16s of silence, so the reopened generation's cues come 8 or more later.
        var after: [Int: Double] = [:]
        let resumed = Date().addingTimeInterval(45)
        while Date() < resumed, after.count < 3 {
            Thread.sleep(forTimeInterval: 0.5)
            after = servedCues(session).filter { $0.key >= silencedAt + 8 }
        }
        session.stateLock.lock()
        let anchor1 = session.sessionAnchorSeconds ?? .nan
        session.stateLock.unlock()
        XCTAssertNotEqual(anchor0, anchor1, "the input was never reopened")
        XCTAssertGreaterThanOrEqual(after.count, 3, "no cue served after the reopen")
        for (n, start) in after {
            XCTAssertEqual(start, source(n) - anchor1, accuracy: 0.01, "cue \(n) after the reopen")
        }
    }
}
