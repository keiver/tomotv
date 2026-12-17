import XCTest

@testable import TomoEngine

/// Live mode: an unbounded grid and a sliding-window playlist. The tags here are the
/// ones Apple's authoring spec makes mandatory for live (8.4, 8.13, 8.17) and the
/// ones a VOD playlist must never carry into it (ENDLIST, PLAYLIST-TYPE).
final class LivePlaylistTests: XCTestCase {
    func testLateReloadHasOneFixedDeadlinePerSegment() {
        XCTAssertEqual(RemuxSession.liveReloadWait(age: 2.99, target: 2), 0)
        XCTAssertEqual(RemuxSession.liveReloadWait(age: 3.03, target: 2), 0.97, accuracy: 0.001)
        XCTAssertEqual(RemuxSession.liveReloadWait(age: 4, target: 2), 0)
        XCTAssertEqual(RemuxSession.liveReloadWait(age: 1.5, target: 1), 0.5)
        XCTAssertEqual(RemuxSession.liveReloadWait(age: 9, target: 6), 1)
        XCTAssertEqual(RemuxSession.liveReloadWait(age: 10, target: 6), 0)
    }

    func testLatePlainReloadPicksUpTheFileLandingAcrossASplice() throws {
        let s = try RemuxSession(config: makeConfig(durationSeconds: 0, isLive: true, liveSegmentSeconds: 1))
        defer { s.stop() }
        let original = RemuxSession.Rendition(prefix: "", inputStreams: [], transcoder: nil)
        s.renditions = [original]
        s.writeFinishedSegment(Data([1]), for: original, index: 0, bytes: 1, duration: 1)
        XCTAssertTrue(s.mediaPlaylist().contains("seg0.m4s"))
        XCTAssertEqual(s.livePlaylistEdges[""]?.segment, 0)
        s.livePlaylistEdges[""]?.since = ProcessInfo.processInfo.systemUptime - 3.03
        s.segmentWriter.asyncAfter(deadline: .now() + 0.05) {
            let replacement = RemuxSession.Rendition(prefix: "", inputStreams: [], transcoder: nil)
            s.stateLock.lock()
            replacement.completed = original.completed
            s.renditions = [replacement]
            s.liveGenerationStarts[1] = 1
            s.stateLock.unlock()
            s.writeFinishedSegment(Data([2]), for: replacement, index: 1, bytes: 1, duration: 1)
        }
        let playlist = s.mediaPlaylist()
        XCTAssertTrue(playlist.contains("init-g1.mp4"))
        XCTAssertTrue(playlist.contains("seg1.m4s"))
        XCTAssertEqual(s.livePlaylistEdges[""]?.segment, 1)
    }

    func testFirstLiveSegmentReportsOnlyOnceAfterThePrimaryFileLands() throws {
        let session = try RemuxSession(config: makeConfig(durationSeconds: 0, isLive: true))
        defer { session.stop() }
        let video = RemuxSession.Rendition(prefix: "", inputStreams: [], transcoder: nil)
        let audio = RemuxSession.Rendition(prefix: "a0", inputStreams: [], transcoder: nil)
        session.renditions = [video, audio]
        var reports = 0
        session.onStage = { event in
            guard event["stage"] as? String == "first_segment" else { return }
            reports += 1
            XCTAssertTrue(video.completed.contains(1))
            XCTAssertTrue(FileManager.default.fileExists(atPath: session.dir.appendingPathComponent(video.segmentName(1)).path))
        }
        defer { session.onStage = nil }
        video.prunedWhileWriting.insert(0)
        session.writeFinishedSegment(Data([1]), for: audio, index: 0, bytes: 1, duration: 1)
        session.writeFinishedSegment(Data([1]), for: video, index: 0, bytes: 1, duration: 1)
        XCTAssertEqual(reports, 0)
        session.writeFinishedSegment(Data([1]), for: video, index: 1, bytes: 1, duration: 1)
        session.writeFinishedSegment(Data([1]), for: video, index: 2, bytes: 1, duration: 1)
        XCTAssertEqual(reports, 1)
    }

    private func render(
        prefix: String = "",
        target: Int = 7,
        firstRetained: Int = 0,
        segments: [Int],
        durations: [Int: Double] = [:],
        generationStarts: [Int: Int] = [0: 0],
        discontinuitiesRemoved: Int = 0,
        dates: [Int: Date] = [:]
    ) -> String {
        RemuxSession.renderLivePlaylist(
            prefix: prefix, target: target, firstRetained: firstRetained, segments: segments,
            durations: durations, generationStarts: generationStarts, discontinuitiesRemoved: discontinuitiesRemoved, dates: dates, fallbackDuration: 6.0)
    }

    func testLiveGridIsUnboundedAndFixedPitch() throws {
        let s = try RemuxSession(config: makeConfig(durationSeconds: 0, isLive: true, liveSegmentSeconds: 6))
        defer { s.stop() }
        XCTAssertEqual(s.segmentCount, Int.max)
        XCTAssertEqual(s.segmentStartSeconds(0), 0, accuracy: 0.0001)
        XCTAssertEqual(s.segmentStartSeconds(7), 42, accuracy: 0.0001)
        XCTAssertEqual(s.segmentIndex(atSeconds: 41.9), 6)
        XCTAssertEqual(s.segmentIndex(atSeconds: -3), 0)
        // Unmeasured segments report the target; a live session never declares a remainder.
        XCTAssertEqual(s.segmentDurationSeconds(3), 6, accuracy: 0.0001)
    }

    func testVodGridIsUntouchedByTheLiveFields() throws {
        let s = try RemuxSession(config: makeConfig(durationSeconds: 32))
        defer { s.stop() }
        XCTAssertEqual(s.segmentCount, 5)
        XCTAssertEqual(s.segmentDurationSeconds(4), 8, accuracy: 0.0001)
    }

    func testLivePlaylistCarriesNoVodTags() {
        let out = render(segments: [0, 1, 2])
        XCTAssertFalse(out.contains("#EXT-X-ENDLIST"))
        XCTAssertFalse(out.contains("#EXT-X-PLAYLIST-TYPE"))
        XCTAssertFalse(out.contains("#EXT-X-START"))
        XCTAssertTrue(out.contains("#EXT-X-TARGETDURATION:7\n"))
        XCTAssertTrue(out.contains("#EXT-X-MAP:URI=\"init.mp4\"\n"))
    }

    func testTheFirstAnswerWaitsAtMostTwentySecondsPastTheStartBufferCountedFromTheSessionStart() {
        XCTAssertEqual(RemuxSession.liveFirstAnswerWait(bufferSeconds: 15, elapsed: 0), 35)
        XCTAssertEqual(RemuxSession.liveFirstAnswerWait(bufferSeconds: 15, elapsed: 30), 5)
        XCTAssertEqual(RemuxSession.liveFirstAnswerWait(bufferSeconds: 15, elapsed: 40), 0)
    }

    func testAStartOffsetPutsThePlayerThatFarBehindTheNewestSegment() {
        let out = RemuxSession.renderLivePlaylist(
            prefix: "", target: 7, firstRetained: 0, segments: [0, 1, 2], durations: [0: 5, 1: 5, 2: 5.5],
            generationStarts: [0: 0], dates: [:], fallbackDuration: 6, startOffset: 15.5)
        XCTAssertTrue(out.contains("#EXT-X-START:TIME-OFFSET=-15.500,PRECISE=NO\n"), out)
        XCTAssertLessThan(out.range(of: "#EXT-X-START")!.lowerBound, out.range(of: "#EXTINF")!.lowerBound)
    }

    func testAStartOffsetUnderTwoAndAHalfTargetsIsLeftOutForThePlayerToPick() {
        XCTAssertNil(RemuxSession.publishedLiveStart(2, target: 4))
        XCTAssertNil(RemuxSession.publishedLiveStart(8, target: 4))
        XCTAssertEqual(RemuxSession.publishedLiveStart(10, target: 4), 10)
        XCTAssertNil(RemuxSession.publishedLiveStart(nil, target: 4))
    }

    func testTheTargetRoundsTheLongestSegmentTheCutAllowsToTheNearestSecondOnlyWhenAsked() throws {
        let cases: [(nearest: Bool, cut: Double, gap: Double, target: Int)] = [
            (false, 0, 2, 3), (true, 0, 2, 3), (false, 0.4, 2, 3), (true, 0.4, 2.002, 2), (true, 0.4, 1, 1), (true, 0.4, 0.5, 1), (true, 0.4, 4, 4),
        ]
        for c in cases {
            var config = makeConfig(durationSeconds: 0, isLive: true, liveSegmentSeconds: 1)
            config.liveTargetNearest = c.nearest
            config.liveCopyCutSeconds = c.cut
            let s = try RemuxSession(config: config)
            defer { s.stop() }
            s.stateLock.lock()
            s.maxKeyframeGapSeconds = c.gap
            s.stateLock.unlock()
            XCTAssertEqual(s.liveTarget(), c.target, "nearest \(c.nearest), cut \(c.cut), keyframe gap \(c.gap)")
        }
    }

    func testTheCopyCutThresholdLeavesTheTranscodeLaneOnTheSegmentTarget() throws {
        var config = makeConfig(durationSeconds: 0, isLive: true, liveSegmentSeconds: 1)
        config.liveCopyCutSeconds = 0.4
        let s = try RemuxSession(config: config)
        defer { s.stop() }
        XCTAssertEqual(s.liveCutSeconds(transcoding: false), 0.4)
        XCTAssertEqual(s.liveCutSeconds(transcoding: true), 1)
    }

    func testTheStartOffsetIsFixedByTheFirstPlaylistAndCoversWhatItListed() throws {
        let s = try RemuxSession(config: makeConfig(durationSeconds: 0, isLive: true, liveSegmentSeconds: 2))
        defer { s.stop() }
        s.stateLock.lock()
        defer { s.stateLock.unlock() }
        XCTAssertNil(s.liveStartOffsetLocked(segments: [], durations: [:]), "no offset before anything is listed")
        XCTAssertEqual(s.liveStartOffsetLocked(segments: [0, 1, 2], durations: [0: 5, 1: 5, 2: 5]), 15)
        XCTAssertEqual(s.liveStartOffsetLocked(segments: [0, 1, 2, 3], durations: [0: 5, 1: 5, 2: 5, 3: 5]), 15, "a later playlist keeps the first one's offset")
    }

    func testWindowSetsMediaSequenceAndListsOnlyRetainedSegments() {
        let out = render(firstRetained: 40, segments: [40, 41, 42])
        XCTAssertTrue(out.contains("#EXT-X-MEDIA-SEQUENCE:40\n"))
        XCTAssertTrue(out.contains("seg40.m4s\n"))
        XCTAssertFalse(out.contains("seg39.m4s"))
        XCTAssertEqual(out.components(separatedBy: "#EXTINF").count - 1, 3)
    }

    func testExtinfIsTheMeasuredLength() {
        let out = render(segments: [0, 1], durations: [0: 6.4, 1: 7.25])
        XCTAssertTrue(out.contains("#EXTINF:6.400000,\nseg0.m4s\n"))
        XCTAssertTrue(out.contains("#EXTINF:7.250000,\nseg1.m4s\n"))
    }

    func testSpliceEmitsDiscontinuityAndANewMap() {
        let out = render(segments: [0, 1, 2, 3], generationStarts: [0: 0, 2: 1])
        let lines = out.split(separator: "\n").map(String.init)
        let disc = lines.firstIndex(of: "#EXT-X-DISCONTINUITY")
        XCTAssertNotNil(disc)
        XCTAssertEqual(lines[disc! + 1], "#EXT-X-MAP:URI=\"init-g1.mp4\"")
        // Exactly one splice, placed before seg2 and after seg1.
        XCTAssertEqual(out.components(separatedBy: "#EXT-X-DISCONTINUITY\n").count - 1, 1)
        XCTAssertLessThan(lines.firstIndex(of: "seg1.m4s")!, disc!)
        XCTAssertGreaterThan(lines.firstIndex(of: "seg2.m4s")!, disc!)
        XCTAssertTrue(out.contains("#EXT-X-DISCONTINUITY-SEQUENCE:0\n"))
    }

    func testDiscontinuitySequenceCountsSplicesThatLeftTheWindow() {
        // Splices at 2 and 10; the window opens at 10, so the one at 2 is gone and the
        // one at 10 opens the listing without a DISCONTINUITY line of its own.
        let out = render(firstRetained: 10, segments: [10, 11], generationStarts: [0: 0, 2: 1, 10: 2])
        XCTAssertTrue(out.contains("#EXT-X-DISCONTINUITY-SEQUENCE:2\n"))
        XCTAssertFalse(out.contains("#EXT-X-DISCONTINUITY\n"))
        XCTAssertTrue(out.contains("#EXT-X-MAP:URI=\"init-g2.mp4\"\n"))
    }

    func testDiscontinuitySequenceKeepsCountingAfterThePruneDropsAGeneration() {
        // The prune has dropped generation 1's entry (the splice at 2) and counted it; only the
        // current generation's start survives below the window, yet the sequence still reads 2.
        let out = render(firstRetained: 10, segments: [10, 11], generationStarts: [0: 0, 10: 2], discontinuitiesRemoved: 1)
        XCTAssertTrue(out.contains("#EXT-X-DISCONTINUITY-SEQUENCE:2\n"))
        XCTAssertTrue(out.contains("#EXT-X-MAP:URI=\"init-g2.mp4\"\n"))
    }

    func testProgramDateTimeIsEmittedWithEveryMap() {
        let t0 = Date(timeIntervalSince1970: 1_757_600_000)
        let out = render(segments: [0, 1, 2], generationStarts: [0: 0, 2: 1], dates: [0: t0, 2: t0.addingTimeInterval(12.5)])
        XCTAssertEqual(out.components(separatedBy: "#EXT-X-PROGRAM-DATE-TIME:").count - 1, 2)
        XCTAssertTrue(out.contains("#EXT-X-PROGRAM-DATE-TIME:2025-09-11T14:13:20.000Z\n"))
    }

    func testAlternateAudioRenditionNamesItsOwnFiles() {
        let out = render(prefix: "a1", segments: [5], generationStarts: [0: 0, 5: 3])
        XCTAssertTrue(out.contains("#EXT-X-MAP:URI=\"a1-init-g3.mp4\"\n"))
        XCTAssertTrue(out.contains("a1-seg5.m4s\n"))
    }

    func testInitNamesRoundTripThroughTheRoutes() {
        XCTAssertEqual(RemuxSession.liveInitName(prefix: "", generation: 0), "init.mp4")
        XCTAssertEqual(RemuxSession.liveInitName(prefix: "", generation: 4), "init-g4.mp4")
        XCTAssertEqual(RemuxSession.liveInitName(prefix: "a2", generation: 0), "a2-init.mp4")
        XCTAssertEqual(RemuxSession.liveInitName(prefix: "a2", generation: 1), "a2-init-g1.mp4")
    }
}
