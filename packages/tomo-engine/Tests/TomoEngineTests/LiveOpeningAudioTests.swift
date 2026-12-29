import AVFoundation
import XCTest

@testable import TomoEngine

final class LiveOpeningAudioTests: PlayerTestCase {
    private func splitSession(target: Int = 0) throws -> RemuxSession {
        var config = makeConfig(durationSeconds: 0, isLive: true, liveSegmentSeconds: 2)
        config.liveBufferSeconds = 2
        config.liveLowLatencyTargetSeconds = target
        let session = try RemuxSession(config: config)
        addTeardownBlock { session.stop() }
        session.inputAudioTracks = ["eng", "spa"].enumerated().map { position, language in
            var track = RemuxAudioTrack(index: position + 1, name: language, language: language, serverAudioUrl: "")
            track.isDefault = position == 1
            return track
        }
        session.renditions = ["", "a0", "a1"].map { RemuxSession.Rendition(prefix: $0, inputStreams: [], transcoder: nil) }
        session.inputStreamsResolved = true
        return session
    }

    private func land(_ session: RemuxSession, _ prefix: String, _ index: Int) throws {
        let rendition = try XCTUnwrap(session.rendition(withPrefix: prefix))
        session.writeFinishedSegment(Data([1]), for: rendition, index: index, bytes: 1, duration: 2)
    }

    func testOnlyMatchingDefaultAudioReleasesBothPlayersAndSkipsTheUnpairedHead() throws {
        let s = try splitSession()
        var starts = 0
        s.onStage = { if $0["stage"] as? String == "first_segment" { starts += 1 } }
        XCTAssertTrue(s.masterPlaylist().split(separator: "\n").contains { $0.contains("DEFAULT=YES") && $0.contains("a1.m3u8") })
        try land(s, "", 0)
        try land(s, "a0", 0)
        try land(s, "a1", 1)
        XCTAssertEqual(starts, 0)
        XCTAssertEqual(s.progress()["bufferedSeconds"] as? Double, 0)
        XCTAssertGreaterThan(s.liveFirstAnswerDeadline, 20)
        try land(s, "", 1)
        XCTAssertEqual(starts, 1)
        XCTAssertEqual(s.progress()["bufferedSeconds"] as? Double, 2)
        for name in ["media.m3u8", "a1.m3u8"] {
            guard case .data(let data, _) = s.route(name) else { return XCTFail(name) }
            let body = String(decoding: data, as: UTF8.self)
            XCTAssertTrue(body.contains("#EXT-X-MEDIA-SEQUENCE:1\n"), body)
            XCTAssertFalse(body.contains("seg0.m4s"), body)
            XCTAssertTrue(body.contains("seg1.m4s"), body)
        }
        try land(s, "", 2)
        XCTAssertEqual(s.progress()["bufferedSeconds"] as? Double, 2)
        try land(s, "a1", 2)
        XCTAssertEqual(s.progress()["bufferedSeconds"] as? Double, 4)
        XCTAssertEqual(starts, 1)
        s.expireLiveAudioWait()
        XCTAssertFalse(s.failed)
    }

    func testVideoCannotLeadTheOpeningWindowWhileTheNextAudioFileIsWriting() throws {
        let s = try splitSession()
        try land(s, "", 0)
        try land(s, "a1", 0)
        try land(s, "", 1)
        XCTAssertTrue(s.mediaPlaylist(prefix: "a1").contains("a1-seg0.m4s"))
        XCTAssertFalse(s.mediaPlaylist().contains("seg1.m4s"))
        try land(s, "a1", 1)
        XCTAssertTrue(s.mediaPlaylist().contains("seg1.m4s"))
    }

    func testAnEarlyPlaylistRequestWaitsForTheSelectedTrack() throws {
        let s = try splitSession()
        try land(s, "", 0)
        try land(s, "a0", 0)
        let selected = try XCTUnwrap(s.rendition(withPrefix: "a1"))
        s.segmentWriter.asyncAfter(deadline: .now() + 0.25) {
            s.writeFinishedSegment(Data([1]), for: selected, index: 0, bytes: 1, duration: 2)
        }
        guard case .data(let data, _) = s.route("a1.m3u8") else { return XCTFail("missing audio playlist") }
        XCTAssertTrue(String(decoding: data, as: UTF8.self).contains("a1-seg0.m4s"))
        XCTAssertEqual(s.progress()["bufferedSeconds"] as? Double, 2)
    }

    func testMissingAudioFailsOnceWithoutAPlayerAndEmptyResponsesAreUnavailable() throws {
        let s = try splitSession()
        var failures: [String] = []
        s.onFailed = { failures.append($0["message"] as? String ?? "") }
        try land(s, "", 0)
        try land(s, "a0", 0)
        s.expireLiveAudioWait()
        s.expireLiveAudioWait()
        XCTAssertEqual(failures.count, 1)
        XCTAssertTrue(failures.first?.contains("a1") == true)
        for name in ["media.m3u8", "a1.m3u8"] {
            guard case .temporarilyUnavailable = s.route(name) else { return XCTFail(name) }
        }
    }

    func testPrunedPairsAndGapsDoNotInflateTheStartBuffer() throws {
        let s = try splitSession()
        s.firstRetainedSegment = 1
        for n in [0, 1, 3] {
            try land(s, "", n)
            try land(s, "a1", n)
        }
        XCTAssertEqual(s.progress()["bufferedSeconds"] as? Double, 2)
        XCTAssertTrue(s.mediaPlaylist().contains("#EXT-X-MEDIA-SEQUENCE:3\n"))
    }

    func testCancellationSuppressesPendingFailure() throws {
        let s = try splitSession()
        try land(s, "", 0)
        s.stop()
        s.expireLiveAudioWait()
        XCTAssertFalse(s.failed)
    }

    func testLowLatencyOpeningWaitsForTheSameCutAndAcceptsPartsWithAKnownTarget() throws {
        let s = try splitSession(target: 2)
        s.lowLatencyInput = true
        let video = s.renditions[0]
        let part = LivePart(data: Data([1]), size: 1, duration: 0.5, independent: true)
        video.liveParts[3] = [part]
        s.renditions[1].liveParts[3] = [part]
        s.renditions[2].liveParts[2] = [part]
        XCTAssertFalse(s.lowLatencyOpeningReadyLocked(video))
        s.renditions[2].liveParts[3] = [part]
        XCTAssertTrue(s.lowLatencyOpeningReadyLocked(video))
        for name in ["media.m3u8", "a1.m3u8"] {
            guard case .data(let data, _) = s.route(name) else { return XCTFail(name) }
            let playlist = String(decoding: data, as: UTF8.self)
            XCTAssertTrue(playlist.contains("#EXT-X-MEDIA-SEQUENCE:3"), playlist)
            XCTAssertTrue(playlist.contains("#EXT-X-PART:"), playlist)
        }
    }

    func testLowLatencyLearningTheTargetRequiresMatchingFullCuts() throws {
        let s = try splitSession()
        s.lowLatencyInput = true
        let video = s.renditions[0]
        video.completed = [0, 1]
        s.renditions[1].completed = [0]
        XCTAssertFalse(s.lowLatencyOpeningReadyLocked(video))
        s.renditions[2].completed = [1]
        XCTAssertTrue(s.lowLatencyOpeningReadyLocked(video))
        XCTAssertEqual(s.liveOpeningFloor, 1)
    }

    func testAVPlayerStartsWithTwoLiveAudioTracks() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("live-audio-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: root) }
        let feed = try startLiveFeed(in: root, audio: ["-map", "0:v", "-map", "1:a", "-map", "1:a", "-c:a", "aac", "-ac", "2",
                                                       "-metadata:s:a:0", "language=eng", "-metadata:s:a:1", "language=spa"])
        defer { feed.terminate(); feed.waitUntilExit() }
        let origin = try RecordingDirectoryServer(root: root)
        defer { origin.stop() }
        var config = makeConfig(durationSeconds: 0, inputUrl: "\(origin.base)/live.m3u8", codecs: "", width: 320, height: 180,
                                isLive: true, liveSegmentSeconds: 2)
        config.liveBufferSeconds = 2
        config.liveAudioLanguage = "spa"
        let session = try RemuxSession(config: config)
        defer { session.stop() }
        session.start()
        guard spinMainRunLoop(seconds: 30, until: { (session.progress()["bufferedSeconds"] as? Double ?? 0) >= 2 }) else {
            return XCTFail("No paired segments")
        }
        let master = session.masterPlaylist()
        XCTAssertTrue(master.split(separator: "\n").contains { $0.contains("DEFAULT=YES") && $0.contains("a1.m3u8") }, master)
        let server = LocalHTTPServer { path, query in session.route(String(path.split(separator: "/").last ?? ""), query: query) }
        defer { server.stop() }
        let url = try XCTUnwrap(URL(string: "http://127.0.0.1:\(try server.start())/master.m3u8"))
        let player = AVPlayer(url: url)
        defer { player.pause() }
        player.isMuted = true
        player.play()
        XCTAssertTrue(spinMainRunLoop(seconds: 20) { player.timeControlStatus == .playing }, String(describing: player.currentItem?.error))
        let start = player.currentTime().seconds
        XCTAssertTrue(spinMainRunLoop(seconds: 5) { player.currentTime().seconds > start + 0.5 })
        XCTAssertNil(player.currentItem?.error)
    }
}
