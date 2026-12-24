import XCTest
@testable import TomoEngine

final class PlaybackReadinessTests: XCTestCase {
    func testDeepResumeQueuesTheIndexedSegmentBeforeAnyMediaRequest() throws {
        var config = makeConfig(durationSeconds: 8936, readAheadSegments: 20, startOffsetSeconds: 8154.1676455)
        config.idleReadAheadSegments = 2
        let s = try RemuxSession(config: config)
        defer { s.stop() }
        s.keyframeStarts = (0..<1357).map { Double($0) * 6 } + [8148.8, 8158.76, 8160.84]
        XCTAssertTrue(s.scheduleResumeLocked())
        XCTAssertEqual(s.pendingSeekSegment, 1357)
        XCTAssertFalse(s.firstMediaRequestSeen)
        s.producingSegment = 1357
        XCTAssertFalse(s.idleBudgetReachedLocked())
        s.producingSegment = 1359
        XCTAssertTrue(s.idleBudgetReachedLocked())
    }

    func testResumePreservesPlayerRequestsAndPendingSeeks() throws {
        let s = try RemuxSession(config: makeConfig(durationSeconds: 600, startOffsetSeconds: 480))
        defer { s.stop() }
        s.pendingSeekSegment = 12
        XCTAssertFalse(s.scheduleResumeLocked())
        XCTAssertEqual(s.pendingSeekSegment, 12)
        s.pendingSeekSegment = nil
        s.firstMediaRequestSeen = true
        XCTAssertFalse(s.scheduleResumeLocked())
        XCTAssertNil(s.pendingSeekSegment)
    }

    func testOpeningAtZeroOrWithinSequentialReadWindowDoesNotSeek() throws {
        for offset in [0.0, 7.0] {
            let s = try RemuxSession(config: makeConfig(durationSeconds: 600, startOffsetSeconds: offset))
            defer { s.stop() }
            XCTAssertFalse(s.scheduleResumeLocked())
            XCTAssertNil(s.pendingSeekSegment)
        }
    }

    func testVodWritesTheDefaultBeforeVideoWithoutChangingTheMasterOrResumeGrid() throws {
        let other = RemuxAudioTrack(index: 1, name: "English", language: "eng", serverAudioUrl: "")
        var selected = RemuxAudioTrack(index: 2, name: "Spanish", language: "spa", serverAudioUrl: "")
        selected.isDefault = true
        let s = try RemuxSession(config: makeConfig(durationSeconds: 60, audioTracks: [other, selected], startOffsetSeconds: 24))
        defer { s.stop() }
        let tracks = ["", "a0", "a1"].map { RemuxSession.Rendition(prefix: $0, inputStreams: [], transcoder: nil) }
        let order = RemuxSession.segmentWriteOrder(tracks, openingAudio: s.openingAudioPrefixLocked())
        XCTAssertEqual(order.map(\.prefix), ["a1", "", "a0"])
        XCTAssertEqual(tracks.map(\.prefix), ["", "a0", "a1"])
        for name in ["media.m3u8", "a1.m3u8"] {
            guard case .data(let data, _) = s.route(name) else { return XCTFail(name) }
            let playlist = String(decoding: data, as: UTF8.self)
            XCTAssertTrue(playlist.contains("#EXT-X-START:TIME-OFFSET=24"))
            XCTAssertTrue(playlist.contains("#EXT-X-ENDLIST"))
        }
    }

    func testVodResumeWaitsForTheSelectedTrackAtTheRequestedIndex() throws {
        let other = RemuxAudioTrack(index: 1, name: "English", language: "eng", serverAudioUrl: "")
        var selected = RemuxAudioTrack(index: 2, name: "Spanish", language: "spa", serverAudioUrl: "")
        selected.isDefault = true
        let s = try RemuxSession(config: makeConfig(durationSeconds: 60, audioTracks: [other, selected], startOffsetSeconds: 24))
        defer { s.stop() }
        s.renditions = ["", "a0", "a1"].map { RemuxSession.Rendition(prefix: $0, inputStreams: [], transcoder: nil) }
        s.producingSegment = 4
        let sound = s.renditions[2]
        for (track, index) in [(s.renditions[0], 4), (s.renditions[1], 4), (sound, 0)] {
            s.writeFinishedSegment(Data([1]), for: track, index: index, bytes: 1, duration: 6)
        }
        guard case .segment(_, _, _, let serve) = s.route("seg4.m4s") else { return XCTFail("unpaired video served") }
        let abandoned = SegmentRequest()
        abandoned.abandon()
        XCTAssertNil(serve(abandoned))
        XCTAssertFalse(s.servedOpeningVideo)
        let served = expectation(description: "the requested pair is available")
        DispatchQueue.global().async {
            XCTAssertEqual(serve(SegmentRequest())?.lastPathComponent, "seg4.m4s")
            served.fulfill()
        }
        let waiting = spinMainRunLoop(seconds: 2) {
            s.stateLock.lock()
            defer { s.stateLock.unlock() }
            return s.trackWaiters["a1"]?[4] != nil
        }
        XCTAssertTrue(waiting)
        s.writeFinishedSegment(Data([1]), for: sound, index: 4, bytes: 1, duration: 6)
        wait(for: [served], timeout: 2)
        XCTAssertTrue(s.servedOpeningVideo)
        XCTAssertNil(s.pendingSeekSegment)
    }

    func testServerAndMuxedAudioRequireNoSeparateLocalWrites() throws {
        var track = RemuxAudioTrack(index: 1, name: "Main", language: "eng", serverAudioUrl: "")
        let muxed = try RemuxSession(config: makeConfig(durationSeconds: 60, audioTracks: [track]))
        defer { muxed.stop() }
        XCTAssertNil(muxed.openingAudioPrefixLocked())
        track.usesServerAudio = true
        let server = try RemuxSession(config: makeConfig(durationSeconds: 60, audioTracks: [track]))
        defer { server.stop() }
        XCTAssertNil(server.openingAudioPrefixLocked())
    }

    func testNoSuccessfulPlaylistForAHeaderHintOrDurationWithoutMedia() {
        for body in ["", "#EXT-X-PRELOAD-HINT:TYPE=PART,URI=\"next.m4s\"", "#EXTINF:2,\n#EXT-X-ENDLIST"] {
            guard case .temporarilyUnavailable = LocalHTTPResponse.mediaPlaylist("#EXTM3U\n" + body) else {
                return XCTFail(body)
            }
        }
    }
}
