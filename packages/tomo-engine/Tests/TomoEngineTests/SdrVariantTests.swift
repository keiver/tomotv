import Foundation
import XCTest
import Libavcodec
import Libavutil
@testable import TomoEngine

final class SdrVariantTests: XCTestCase {
    func testPacketQueueRetainsItsReferenceAndRejectsIncompleteInput() throws {
        var owned = av_packet_alloc()
        defer { av_packet_free(&owned) }
        let packet = try XCTUnwrap(owned)
        XCTAssertEqual(av_new_packet(packet, 32), 0)
        packet.pointee.pts = 123
        let valid = SDRPacketInput(index: 1, budget: SDRPacketBudget())
        let overflow = SDRPacketInput(index: 2, budget: SDRPacketBudget(limit: SDRPacketInput.charge(packet.pointee)))
        let interrupted = SDRPacketInput(index: 3, budget: SDRPacketBudget())
        XCTAssertTrue(valid.append(packet))
        XCTAssertTrue(interrupted.append(packet))
        XCTAssertTrue(overflow.append(packet))
        XCTAssertTrue(overflow.append(packet))
        av_packet_unref(packet)
        valid.close(committed: true)
        var timestamps = [Int64]()
        XCTAssertEqual(valid.consume { timestamps.append($0.pointee.pts) }?.count, 1)
        XCTAssertEqual(timestamps, [123])
        interrupted.close(committed: false)
        XCTAssertNil(interrupted.consume { _ in XCTFail("Partial segment escaped") })
        overflow.close(committed: true)
        let result = try XCTUnwrap(overflow.consume { timestamps.append($0.pointee.pts) })
        XCTAssertEqual(timestamps, [123, 123])
        XCTAssertEqual(result.spill?.offset, 1)
        XCTAssertEqual(result.spill?.reason, "bytes")
        XCTAssertEqual(result.count, 2)
    }

    func testPacketBudgetSharedAndReclaimedOnConsumptionAndCancellation() throws {
        var owned = av_packet_alloc()
        defer { av_packet_free(&owned) }
        let packet = try XCTUnwrap(owned)
        XCTAssertEqual(av_new_packet(packet, 32), 0)
        packet.pointee.pts = 0
        let size = SDRPacketInput.charge(packet.pointee)
        let budget = SDRPacketBudget(limit: size)
        let first = SDRPacketInput(index: 1, budget: budget)
        let second = SDRPacketInput(index: 2, budget: budget)
        XCTAssertTrue(first.append(packet))
        XCTAssertTrue(second.append(packet))
        first.close(committed: true)
        XCTAssertEqual(first.consume { _ in }?.count, 1)
        XCTAssertTrue(second.append(packet))
        second.close(committed: true)
        let result = try XCTUnwrap(second.consume { _ in XCTFail("Queued across a gap") })
        XCTAssertEqual(result.spill?.offset, 0)
        XCTAssertEqual(result.count, 2)
        for index in 3...4 {
            let input = SDRPacketInput(index: index, budget: budget)
            XCTAssertTrue(input.append(packet))
            XCTAssertFalse(budget.reserve(size))
            input.close(committed: false)
            XCTAssertTrue(budget.reserve(size))
            budget.release(size)
        }
        XCTAssertEqual(budget.peakBytes, size)
    }

    func testPacketChargeIncludesMetadataAndPaddedSideData() throws {
        var owned = av_packet_alloc()
        defer { av_packet_free(&owned) }
        let packet = try XCTUnwrap(owned)
        XCTAssertEqual(av_new_packet(packet, 16), 0)
        packet.pointee.pts = 0
        let base = SDRPacketInput.charge(packet.pointee)
        XCTAssertGreaterThanOrEqual(base, packet.pointee.buf.pointee.size + MemoryLayout<AVPacket>.stride
            + MemoryLayout<AVBufferRef>.stride + MemoryLayout<UnsafeMutablePointer<AVPacket>>.stride + MemoryLayout<Int>.stride)
        XCTAssertNotNil(av_packet_new_side_data(packet, AV_PKT_DATA_STRINGS_METADATA, 37))
        let size = SDRPacketInput.charge(packet.pointee)
        XCTAssertEqual(size - base, MemoryLayout<AVPacketSideData>.stride + 37 + SWIFT_AV_INPUT_BUFFER_PADDING_SIZE)
        let input = SDRPacketInput(index: 0, budget: SDRPacketBudget(limit: size - 1))
        XCTAssertTrue(input.append(packet))
        input.close(committed: true)
        let result = try XCTUnwrap(input.consume { _ in XCTFail("Exceeded budget") })
        XCTAssertEqual(result.spill?.reason, "bytes")
        XCTAssertEqual(result.spill?.offset, 0)
    }

    func testPacketInputRejectsLeadingPictures() throws {
        var owned = av_packet_alloc()
        defer { av_packet_free(&owned) }
        let packet = try XCTUnwrap(owned)
        XCTAssertEqual(av_new_packet(packet, 16), 0)
        let openGOP = SDRPacketInput(index: 2, budget: SDRPacketBudget())
        packet.pointee.pts = 10
        XCTAssertTrue(openGOP.append(packet))
        packet.pointee.pts = 9
        XCTAssertFalse(openGOP.append(packet))
        XCTAssertNil(openGOP.consume { _ in XCTFail("Invalid input escaped") })
    }

    func testTwoFragmentsShare150MiBWithoutAPacketCountLimit() throws {
        var owned = av_packet_alloc()
        defer { av_packet_free(&owned) }
        let packet = try XCTUnwrap(owned)
        // Clones reference the same payload. Charge each as a distinct buffer.
        XCTAssertEqual(av_new_packet(packet, 256 * 1024), 0)
        let size = SDRPacketInput.charge(packet.pointee)
        let budget = SDRPacketBudget()
        let first = SDRPacketInput(index: 1, budget: budget)
        let second = SDRPacketInput(index: 2, budget: budget)
        let capacity = 150 * 1024 * 1024 / size
        XCTAssertGreaterThan(capacity, 2 * 288)
        for i in 0...capacity {
            packet.pointee.pts = Int64(i)
            XCTAssertTrue((i < 288 ? first : second).append(packet))
        }
        first.close(committed: true)
        second.close(committed: true)
        var timestamps = [Int64]()
        let a = try XCTUnwrap(first.consume { timestamps.append($0.pointee.pts) })
        XCTAssertNil(a.spill)
        XCTAssertEqual(a.count, 288)
        let b = try XCTUnwrap(second.consume { timestamps.append($0.pointee.pts) })
        XCTAssertEqual(b.spill?.reason, "bytes")
        XCTAssertEqual(b.spill?.offset, capacity - 288)
        XCTAssertEqual(timestamps, (0..<capacity).map { Int64($0) })
        XCTAssertEqual(budget.peakBytes, capacity * size)
        XCTAssertTrue(budget.reserve(150 * 1024 * 1024))
        budget.release(150 * 1024 * 1024)
    }

    func testPacketOrderAndBudgetWhenReaderAppendsDuringConsumption() throws {
        var owned = av_packet_alloc()
        defer { av_packet_free(&owned) }
        let packet = try XCTUnwrap(owned)
        XCTAssertEqual(av_new_packet(packet, 16), 0)
        let limit = 3 * SDRPacketInput.charge(packet.pointee)
        let budget = SDRPacketBudget(limit: limit)
        for cancel in [false, true] {
            let input = SDRPacketInput(index: 1, budget: budget)
            for i in 0..<2 {
                packet.pointee.pts = Int64(i)
                XCTAssertTrue(input.append(packet))
            }
            var seen = [Int64]()
            let result = input.consume { current in
                seen.append(current.pointee.pts)
                if seen.count == 1 {
                    packet.pointee.pts = 2
                    XCTAssertTrue(input.append(packet))
                    input.close(committed: !cancel)
                }
            }
            XCTAssertEqual(seen, cancel ? [0] : [0, 1, 2])
            XCTAssertEqual(result?.count, cancel ? nil : 3)
            XCTAssertNil(result?.spill)
            XCTAssertTrue(budget.reserve(limit))
            budget.release(limit)
        }
    }

    func testPacketReadAheadSurvivesOverlapAndReleasesOnSeekAndStop() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let pipeline = VideoRenditionPipeline(directory: directory, prefix: "sdr", header: Data(),
                                               source: { _ in nil }, factory: { _ in nil })
        defer { pipeline.stop() }
        XCTAssertNil(pipeline.beginPackets(1))
        for n in [0, 8] {
            try Data([1]).write(to: directory.appendingPathComponent("sdr-seg\(n).m4s"))
        }
        XCTAssertNotNil(pipeline.file(0, abandoned: { false }))
        XCTAssertNil(pipeline.beginPackets(0))
        let switched = try XCTUnwrap(pipeline.beginPackets(2))
        XCTAssertNil(pipeline.beginPackets(2))
        pipeline.suspendReadAhead(at: 1)
        XCTAssertFalse(switched.isCancelled)
        XCTAssertNil(pipeline.beginPackets(1))
        XCTAssertNotNil(pipeline.file(0, abandoned: { false }))
        XCTAssertNil(pipeline.beginPackets(2), "The queued input must still be reusable")
        switched.close(committed: true)
        let second = try XCTUnwrap(pipeline.beginPackets(3))
        second.close(committed: true)
        XCTAssertNil(pipeline.beginPackets(4))
        let boundary = try XCTUnwrap(pipeline.beginPackets(4, trailingAudio: true))
        XCTAssertTrue(boundary.budget === switched.budget)
        XCTAssertNil(pipeline.beginPackets(5, trailingAudio: true))
        XCTAssertNotNil(pipeline.file(8, abandoned: { false }))
        XCTAssertTrue(boundary.isCancelled)
        XCTAssertTrue(second.isCancelled)
        XCTAssertNil(switched.consume { _ in XCTFail() })
        let stopped = try XCTUnwrap(pipeline.beginPackets(10))
        pipeline.stop()
        XCTAssertNil(stopped.consume { _ in XCTFail() })
        XCTAssertNil(pipeline.beginPackets(9))
    }

    func testPacketConsumerCanStartBeforeCommitAndAbortWhileWaiting() throws {
        var owned = av_packet_alloc()
        defer { av_packet_free(&owned) }
        let packet = try XCTUnwrap(owned)
        XCTAssertEqual(av_new_packet(packet, 16), 0)
        packet.pointee.pts = 0
        let input = SDRPacketInput(index: 1, budget: SDRPacketBudget())
        let started = expectation(description: "Overlaps source reading")
        let cancelled = expectation(description: "Seek releases worker")
        DispatchQueue.global().async {
            XCTAssertNil(input.consume { _ in started.fulfill() })
            cancelled.fulfill()
        }
        XCTAssertTrue(input.append(packet))
        wait(for: [started], timeout: 2)
        input.close(committed: false)
        wait(for: [cancelled], timeout: 2)
    }

    func testLateSdrSourceCannotDiscardNewSeekPackets() throws {
        let session = try RemuxSession(config: makeConfig(durationSeconds: 600))
        defer { session.stop() }
        let video = RemuxSession.Rendition(prefix: "", inputStreams: [], transcoder: nil)
        session.renditions = [video]
        let pipe = VideoRenditionPipeline(directory: session.dir, prefix: "sdr", header: Data(),
                                          source: { _ in nil }, factory: { _ in nil })
        session.sdrPipeline = pipe
        session.directSDR = [60]
        session.producingSegment = 30
        try Data([1]).write(to: session.dir.appendingPathComponent("sdr-seg60.m4s"))
        let done = expectation(description: "late completion")
        DispatchQueue.global().async {
            _ = session.sdrFile(30, request: SegmentRequest())
            done.fulfill()
        }
        XCTAssertTrue(session.waitUntil(deadline: 3) {
            session.stateLock.lock()
            defer { session.stateLock.unlock() }
            return session.activeWaiters[30] != nil
        })
        XCTAssertNotNil(session.sdrFile(60, request: SegmentRequest()))
        let input = try XCTUnwrap(pipe.beginPackets(62))
        session.stateLock.lock()
        session.directSDR.insert(30)
        session.stateLock.unlock()
        wait(for: [done], timeout: 3)
        XCTAssertEqual(session.sdrDemand, 60)
        XCTAssertFalse(input.isCancelled)
    }

    func testSpeculativeBoundaryReleasesWorkerAndWakesOnCommit() throws {
        let session = try RemuxSession(config: makeConfig(durationSeconds: 24))
        defer { session.stop() }
        let pipeline = VideoRenditionPipeline(directory: session.dir, prefix: "sdr", header: Data(),
                                              source: { _ in nil }, idleSeconds: 0.1, factory: { _ in nil })
        defer { pipeline.stop() }
        let cached = session.dir.appendingPathComponent("sdr-seg0.m4s")
        try Data([1]).write(to: cached)
        XCTAssertNotNil(pipeline.file(0, abandoned: { false }))
        let boundary = try XCTUnwrap(pipeline.beginPackets(1))
        XCTAssertTrue(session.waitUntil(deadline: 2) { !pipeline.workerRunning })
        XCTAssertNil(boundary.stoppedReason)
        // A cached result lets the worker retire the committed input without opening hardware.
        try Data([1]).write(to: session.dir.appendingPathComponent("sdr-seg1.m4s"))
        boundary.close(committed: true)
        pipeline.committedInput()
        XCTAssertTrue(session.waitUntil(deadline: 2) { boundary.isCancelled })
    }

    func testAudioCompletionDuringAdmissionDoesNotRestartDirectVideo() throws {
        let session = try RemuxSession(config: makeConfig(durationSeconds: 600))
        defer { session.stop() }
        let video = RemuxSession.Rendition(prefix: "", inputStreams: [], transcoder: nil)
        let audio = RemuxSession.Rendition(prefix: "a0", inputStreams: [], transcoder: nil)
        session.stateLock.lock()
        defer { session.stateLock.unlock() }
        session.renditions = [video, audio]
        session.producingSegment = 80
        session.directSDR.insert(79)
        audio.audioSegment = 80
        audio.completed.insert(79)
        XCTAssertFalse(session.initialSeekHeldLocked(79, prefix: "a0", allowDirect: false))
        XCTAssertFalse(session.initialSeekHeldLocked(79, prefix: "", allowDirect: true))
        XCTAssertNil(session.pendingSeekSegment)
        XCTAssertNil(session.activationSeekSegment)
        audio.completed.remove(79)
        XCTAssertFalse(session.initialSeekHeldLocked(79, prefix: "a0", allowDirect: false))
        XCTAssertEqual(session.pendingSeekSegment, 79)
    }

    func testDirectSdrCacheFollowsTheSourceWindowWithoutClaimingHdr() throws {
        let session = try RemuxSession(config: makeConfig(durationSeconds: 24))
        defer { session.stop() }
        let video = RemuxSession.Rendition(prefix: "", inputStreams: [], transcoder: nil)
        session.renditions = [video]
        session.directSDR = [1, 2]
        session.sdrPipeline = VideoRenditionPipeline(directory: session.dir, prefix: "sdr", header: Data(),
                                                     source: { _ in nil }, factory: { _ in nil })
        let files = [1, 2].map { session.dir.appendingPathComponent("sdr-seg\($0).m4s") }
        for file in files { try Data([1]).write(to: file) }
        XCTAssertEqual(session.sdrFile(1, request: SegmentRequest()), files[0])
        XCTAssertTrue(video.completed.isEmpty)
        XCTAssertNil(session.activationSeekSegment)
        session.pruneSegments(outside: 2...3)
        XCTAssertEqual(session.directSDR, [2])
        XCTAssertFalse(FileManager.default.fileExists(atPath: files[0].path))
        XCTAssertEqual(session.sdrFile(2, request: SegmentRequest()), files[1])
    }

    func testVODPreflightWaitsForPublication() throws {
        let session = try RemuxSession(config: makeConfig(durationSeconds: 12))
        defer { session.stop() }
        let video = RemuxSession.Rendition(prefix: "", inputStreams: [], transcoder: nil)
        session.renditions = [video]
        let file = session.dir.appendingPathComponent(video.segmentName(0))
        let reported = expectation(description: "Opening fragment is readable at preflight")
        session.onThroughput = { sample in
            XCTAssertEqual(sample["segment"] as? Int, 0)
            XCTAssertTrue(FileManager.default.fileExists(atPath: file.path))
            reported.fulfill()
        }
        session.segmentWriter.suspend()
        session.segmentWriter.async {
            session.writeFinishedSegment(Data([1]), for: video, index: 0, bytes: 1, duration: 6)
        }
        session.reportThroughput(segment: 0, cushion: 0)
        session.segmentWriter.resume()
        wait(for: [reported], timeout: 3)
    }

    func testSdrUsesTheOriginalStandInWhenVideoEndsEarly() throws {
        let session = try RemuxSession(config: makeConfig(durationSeconds: 12))
        defer { session.stop() }
        let video = RemuxSession.Rendition(prefix: "", inputStreams: [], transcoder: nil)
        session.renditions = [video]
        session.writeFinishedSegment(Data([1]), for: video, index: 0, bytes: 1, duration: 6)
        video.empty.insert(1)
        let cached = session.dir.appendingPathComponent("sdr-seg0.m4s")
        try Data([2]).write(to: cached)
        session.sdrPipeline = VideoRenditionPipeline(directory: session.dir, prefix: "sdr", header: Data(),
                                                     source: { _ in nil }, factory: { _ in nil })
        XCTAssertEqual(session.sdrFile(1, request: SegmentRequest()), cached)
        XCTAssertTrue(video.standIns.contains(0))
    }

    func testPendingOriginalAndSharedAudioUseTheSameKeepAliveAsSDR() throws {
        let session = try RemuxSession(config: makeConfig(durationSeconds: 24))
        defer { session.stop() }
        session.sourceReady = true
        session.sdrSelection = makeSdrSelection()
        for name in ["seg1.m4s", "a0-seg1.m4s", "sdr-seg1.m4s"] {
            guard case .segment(_, let lead, let padding, _) = session.route(name) else {
                return XCTFail("Expected a pending segment for \(name)")
            }
            XCTAssertEqual(lead, RemuxSession.stypBox)
            XCTAssertEqual(padding, RemuxSession.freeBox)
        }
    }

    func testDelayedAudioSendsPaddingAndOneCopyOfThePayload() throws {
        let session = try RemuxSession(config: makeConfig(durationSeconds: 24))
        defer { session.stop() }
        let audio = RemuxSession.Rendition(prefix: "a0", inputStreams: [], transcoder: nil)
        session.renditions = [audio]
        session.sdrSelection = makeSdrSelection()
        session.sourceReady = true
        let body = Data("audio payload".utf8)
        let server = LocalHTTPServer { path in
            let response = session.route(String(path.dropFirst()))
            session.segmentWriter.asyncAfter(deadline: .now() + 6.3) {
                session.writeFinishedSegment(body, for: audio, index: 1, bytes: body.count, duration: 6)
            }
            return response
        }
        let recorded = expectation(description: "Shared audio delivery timed")
        server.requestObserver = { record in
            guard record.path == "/a0-seg1.m4s" else { return }
            XCTAssertEqual(record.outcome, "sent")
            XCTAssertEqual(record.bytes, body.count)
            XCTAssertGreaterThanOrEqual(record.paddingBoxes, 1)
            XCTAssertGreaterThanOrEqual(record.firstBodyMs, 0)
            XCTAssertLessThan(record.firstBodyMs, 2000)
            XCTAssertGreaterThanOrEqual(record.doneMs, 6000)
            XCTAssertGreaterThanOrEqual(record.doneMs, record.firstBodyMs)
            recorded.fulfill()
        }
        let port = try server.start()
        defer { server.stop() }
        let url = try XCTUnwrap(URL(string: "http://127.0.0.1:\(port)/a0-seg1.m4s"))
        let bytes = try Data(contentsOf: url)
        XCTAssertTrue(bytes.starts(with: RemuxSession.stypBox))
        var remainder = bytes.dropFirst(RemuxSession.stypBox.count)
        XCTAssertTrue(remainder.starts(with: RemuxSession.freeBox))
        while remainder.starts(with: RemuxSession.freeBox) {
            remainder = remainder.dropFirst(RemuxSession.freeBox.count)
        }
        XCTAssertEqual(Data(remainder), body)
        wait(for: [recorded], timeout: 2)
    }

    func testAbandonedSdrRequestIsRecordedAsCancelled() throws {
        let server = LocalHTTPServer { _ in
            .segment(contentType: "video/iso.segment") { request in
                request.abandon()
                return nil
            }
        }
        let recorded = expectation(description: "Cancelled SDR waiter timed")
        recorded.assertForOverFulfill = false
        server.requestObserver = { record in
            XCTAssertEqual(record.outcome, "cancelled")
            XCTAssertEqual(record.bytes, 0)
            XCTAssertEqual(record.firstBodyMs, -1)
            recorded.fulfill()
        }
        let port = try server.start()
        defer { server.stop() }
        let url = try XCTUnwrap(URL(string: "http://127.0.0.1:\(port)/sdr-seg0.m4s"))
        _ = try? Data(contentsOf: url)
        wait(for: [recorded], timeout: 2)
    }

    func testSdrSourceHasNoSpuriousVariant() throws {
        let session = try RemuxSession(config: makeConfig(durationSeconds: 24))
        defer { session.stop() }
        XCTAssertFalse(session.masterPlaylist().contains("sdr.m3u8"))
        for path in ["sdr.m3u8", "sdr-init.mp4", "sdr-seg0.m4s"] {
            guard case .notFound = session.route(path) else { return XCTFail(path) }
        }
    }

    func testProgressReportsAnSdrVariantFromTheSelectionOrALiveConverter() throws {
        let session = try RemuxSession(config: makeConfig(durationSeconds: 24))
        defer { session.stop() }
        XCTAssertEqual(session.progress()["hasSdrVariant"] as? Bool, false)
        session.sdrSelection = makeSdrSelection()
        XCTAssertEqual(session.progress()["hasSdrVariant"] as? Bool, true)
        session.sdrPipeline = VideoRenditionPipeline(directory: session.dir, prefix: "sdr", header: Data(),
                                                     source: { _ in nil }, factory: { _ in nil })
        session.sdrSelection = nil
        XCTAssertEqual(session.progress()["hasSdrVariant"] as? Bool, true)
    }

    private func checkPacketContinuation(header: Data, url: URL) throws {
        let input = SDRPacketInput(index: 3, budget: SDRPacketBudget(limit: 32 * 1024))
        var expected = [Int64]()
        try VideoRenditionPipeline.readPackets(header: header, url: url, active: { true }) { packet, _, _ in
            expected.append(packet.pointee.pts)
            XCTAssertTrue(input.append(packet))
        }
        input.close(committed: true)
        var actual = [Int64]()
        let result = try XCTUnwrap(input.consume { actual.append($0.pointee.pts) })
        XCTAssertFalse(actual.isEmpty)
        XCTAssertLessThan(actual.count, expected.count)
        XCTAssertEqual(result.spill?.offset, actual.count)
        try VideoRenditionPipeline.readPackets(header: header, url: url, continuation: result, active: { true }) { packet, _, _ in
            actual.append(packet.pointee.pts)
        }
        XCTAssertEqual(actual, expected)
        let spill = try XCTUnwrap(result.spill)
        let mismatch = SDRPacketInput.Completion(count: result.count, spill: .init(
            reason: spill.reason, firstPTS: spill.firstPTS + 1, firstSize: spill.firstSize, offset: spill.offset))
        XCTAssertThrowsError(try VideoRenditionPipeline.readPackets(header: header, url: url, continuation: mismatch,
                                                                    active: { true }) { _, _, _ in XCTFail() })
        XCTAssertThrowsError(try VideoRenditionPipeline.readPackets(header: header, url: url, continuation: result,
                                                                    active: { false }) { _, _, _ in XCTFail() })
    }

    func testLocalSdrSharesTheOriginalTimelineAndAudio() throws {
        for (transfer, range, av1) in [("smpte2084", "PQ", false), ("arib-std-b67", "HLG", false), ("smpte2084", "PQ", true)] {
            let ffmpeg = "/opt/homebrew/bin/ffmpeg"
            guard FileManager.default.isExecutableFile(atPath: ffmpeg) else { throw XCTSkip("ffmpeg required") }
            let movie = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID()).mp4")
            defer { try? FileManager.default.removeItem(at: movie) }
            let process = Process()
            process.executableURL = URL(fileURLWithPath: ffmpeg)
            let codec = av1
                ? ["libsvtav1", "-preset", "12", "-g", "48", "-svtav1-params",
                   "color-primaries=9:transfer-characteristics=16:matrix-coefficients=9"]
                : ["libx265", "-preset", "ultrafast", "-x265-params",
                   "log-level=error:open-gop=0:keyint=48:colorprim=bt2020:transfer=\(transfer):colormatrix=bt2020nc"]
            let aspect = range == "HLG" ? "4/3" : "1/1"
            process.arguments = ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=24,setsar=\(aspect)",
                                 "-f", "lavfi", "-i", "sine=frequency=440", "-t", "36", "-pix_fmt", "yuv420p10le",
                                 "-c:v"] + codec + ["-color_trc", transfer, "-color_primaries", "bt2020", "-colorspace", "bt2020nc",
                                                   "-tag:v", av1 ? "av01" : "hvc1", "-c:a", "aac", movie.path]
            try process.run()
            process.waitUntilExit()
            XCTAssertEqual(process.terminationStatus, 0)
            let track = RemuxAudioTrack(index: 1, name: "Audio", language: "eng", serverAudioUrl: "", codecs: "mp4a.40.2")
            let session = try RemuxSession(config: makeConfig(durationSeconds: 36, inputUrl: movie.path, audioTracks: [track],
                videoRange: range, codecs: av1 ? "av01.0.05M.10,mp4a.40.2" : "hvc1.2.4.L120.B0,mp4a.40.2", width: 320, height: 180, frameRate: av1 ? 24 : 0,
                readAheadSegments: range == "PQ" && !av1 ? 1 : 0))
            defer { session.stop() }
            let plan = expectation(description: "Engine reports the selected SDR configuration")
            session.onPlan = { [weak session] payload in
                let sdr = payload["localSdr"] as? [String: Any]
                XCTAssertEqual(sdr?["width"] as? Int, 320)
                XCTAssertEqual(sdr?["height"] as? Int, 180)
                XCTAssertEqual(sdr?["codecs"] as? String, session?.sdrSelection?.configuration.codecs)
                plan.fulfill()
            }
            session.start()
            let master = session.masterPlaylist()
            wait(for: [plan], timeout: 5)
            let versions = master.split(separator: "\n").filter { $0.hasPrefix("#EXT-X-STREAM-INF:") }
            XCTAssertEqual(versions.count, 2, master)
            XCTAssertTrue(versions.allSatisfy { $0.contains("FRAME-RATE=24,") }, master)
            XCTAssertTrue(versions.first?.contains("VIDEO-RANGE=\(range)") == true, master)
            let sdrVersion = String(try XCTUnwrap(versions.last))
            let selected = try XCTUnwrap(session.sdrSelection)
            XCTAssertTrue(sdrVersion.contains("VIDEO-RANGE=SDR,CODECS=\"\(selected.configuration.codecs),mp4a.40.2\""), master)
            XCTAssertTrue(sdrVersion.contains(",RESOLUTION=320x180,"), master)
            XCTAssertTrue(versions.allSatisfy { $0.contains("AUDIO=\"audio\"") })
            XCTAssertTrue(master.contains("\nmedia.m3u8\n"))
            XCTAssertTrue(master.contains("\nsdr.m3u8\n"))
            let times: (String) -> [Substring] = { $0.split(separator: "\n").filter { $0.hasPrefix("#EXTINF:") } }
            XCTAssertEqual(times(session.mediaPlaylist()), times(session.mediaPlaylist(prefix: "sdr")))
            XCTAssertFalse(FileManager.default.fileExists(atPath: session.dir.appendingPathComponent("sdr-init.mp4").path))
            func load(_ name: String) throws -> Data {
                guard case .segment(_, _, _, let provider) = session.route(name) else {
                    XCTFail("No response for \(name)")
                    return Data()
                }
                return try Data(contentsOf: XCTUnwrap(provider(SegmentRequest()), name))
            }
            XCTAssertNil(session.sdrPipeline)
            let header = try load("sdr-init.mp4")
            let served = try XCTUnwrap(VideoCodecDeclaration.fromInit(header))
            XCTAssertEqual(VideoCodecDeclaration.configuration(in: header), selected.configuration)
            XCTAssertTrue(selected.configuration.isBT709VideoRange)
            switch selected.settings.encoder {
            case .hevcMain10: XCTAssertTrue(served.hasPrefix("hvc1.2.4."), served)
            case .hevcMain: XCTAssertTrue(served.hasPrefix("hvc1.1.6."), served)
            case .h264: XCTAssertTrue(served.hasPrefix("avc1."), served)
            }
            var fragments: [Int: Data] = [:]
            var audioBytes = 0
            let pipeline = try XCTUnwrap(session.sdrPipeline)
            let count = times(session.mediaPlaylist()).count
            XCTAssertGreaterThan(count, 3)
            var order = Array(0..<count)
            if range == "HLG" { order.insert(order.removeLast(), at: 0) }
            let originalHeader = try Data(contentsOf: XCTUnwrap(session.initSegmentURL()))
            if range == "PQ" && !av1 {
                guard case .segment(_, _, _, let provide) = session.route("sdr-seg0.m4s") else {
                    return XCTFail("Expected pending SDR segment")
                }
                let abandoned = SegmentRequest()
                let detached = expectation(description: "Abandoned waiter exits")
                DispatchQueue.global().async {
                    XCTAssertNil(provide(abandoned))
                    detached.fulfill()
                }
                abandoned.abandon()
                DispatchQueue.concurrentPerform(iterations: 3) { _ in
                    XCTAssertNotNil(provide(SegmentRequest()))
                }
                wait(for: [detached], timeout: 3)
                XCTAssertTrue(session.waitUntil(deadline: 5) {
                    FileManager.default.fileExists(atPath: session.dir.appendingPathComponent("sdr-seg1.m4s").path)
                })
                // Audio advances past the first packet of 3 while the
                // latest video request is still 0.
                XCTAssertNotNil(session.segmentURL(2, prefix: "a0"))
                XCTAssertFalse(try load("sdr-seg1.m4s").isEmpty)
                XCTAssertNotNil(session.segmentURL(1))
                XCTAssertTrue(session.waitUntil(deadline: 5) {
                    FileManager.default.fileExists(atPath: session.dir.appendingPathComponent("seg2.m4s").path)
                })
                XCTAssertNotNil(session.segmentURL(3, prefix: "a0"))
                XCTAssertFalse(try load("sdr-seg2.m4s").isEmpty)
                XCTAssertNotNil(session.segmentURL(2))
                XCTAssertTrue(session.waitUntil(deadline: 5) {
                    FileManager.default.fileExists(atPath: session.dir.appendingPathComponent("sdr-seg3.m4s").path)
                })
                XCTAssertFalse(FileManager.default.fileExists(atPath: session.dir.appendingPathComponent("sdr-seg4.m4s").path))
                for n in 3..<count {
                    XCTAssertFalse(try load("sdr-seg\(n).m4s").isEmpty)
                    XCTAssertFalse(FileManager.default.fileExists(atPath: session.dir.appendingPathComponent("seg\(n).m4s").path))
                    XCTAssertNotNil(session.segmentURL(n, prefix: "a0"))
                }
                // A real HDR switch must rebuild a skipped segment at its original time.
                XCTAssertFalse(try load("seg3.m4s").isEmpty)
            }
            for index in order {
                let fragment = try load("sdr-seg\(index).m4s")
                XCTAssertNotNil(fragment.range(of: Data("moof".utf8)))
                XCTAssertEqual(try load("sdr-seg\(index).m4s"), fragment)
                let originalURL = try XCTUnwrap(session.segmentURL(index))
                let original = try Data(contentsOf: originalURL)
                if range == "PQ" && !av1 && index == 3 {
                    try checkPacketContinuation(header: originalHeader, url: originalURL)
                }
                let before = try XCTUnwrap(CopySegmentIndependenceTests.read(initSegment: originalHeader, fragment: original, index: index))
                let after = try XCTUnwrap(CopySegmentIndependenceTests.read(initSegment: header, fragment: fragment, index: index))
                XCTAssertTrue(after.firstPacketIsKey)
                XCTAssertEqual(after.decoded, after.packets)
                if range == "PQ" && !av1 { XCTAssertEqual(after.packets, before.packets) }
                XCTAssertEqual(try XCTUnwrap(after.firstVideoSeconds), try XCTUnwrap(before.firstVideoSeconds), accuracy: 0.001)
                fragments[index] = fragment
                audioBytes += try Data(contentsOf: session.dir.appendingPathComponent("a0-seg\(index).m4s")).count
            }
            session.stateLock.lock()
            let recorded = session.renditionBitrates["sdr"]?.segments
            session.stateLock.unlock()
            for (index, data) in fragments { XCTAssertEqual(recorded?[index]?.bytes, data.count) }
            let seconds = (0..<count).reduce(0.0) { $0 + session.segmentDurationSeconds($1) }
            let videoBytes = fragments.values.reduce(0) { $0 + $1.count }
            let expected = ceil(Double(videoBytes) * 8 / seconds) + ceil(Double(audioBytes) * 8 / seconds)
            let sdrLine = try XCTUnwrap(session.masterPlaylist().split(separator: "\n").first {
                $0.hasPrefix("#EXT-X-STREAM-INF:") && $0.contains("VIDEO-RANGE=SDR")
            })
            let field = try XCTUnwrap(sdrLine.split(separator: ",").first { $0.hasPrefix("AVERAGE-BANDWIDTH=") })
            let advertised = try XCTUnwrap(Double(field.dropFirst("AVERAGE-BANDWIDTH=".count)))
            XCTAssertEqual(advertised, expected, accuracy: 1, String(sdrLine))
            XCTAssertTrue(session.servedOpeningVideo)
            let subtitle = RemuxSubtitle(index: 9, name: "English", language: "eng", vttUrl: "https://example.invalid/en.vtt",
                                         localVtt: "", isDefault: false, isForced: false, isImage: false, isEngineText: false)
            XCTAssertNotNil(session.updateSubtitles([subtitle], resumeAt: 5))
            XCTAssertTrue(session.masterPlaylist().contains("SUBTITLES=\"subs\""))
            XCTAssertTrue(pipeline === session.sdrPipeline)
            XCTAssertEqual(try load("sdr-init.mp4"), header)
            // Decode all fragments with the original map, including the one made after a seek.
            let converted = session.dir.appendingPathComponent("joined.mp4")
            var joined = header
            for i in 0..<count { joined.append(try XCTUnwrap(fragments[i])) }
            try joined.write(to: converted)
            let probe = Process()
            probe.executableURL = URL(fileURLWithPath: "/opt/homebrew/bin/ffprobe")
            probe.arguments = ["-v", "error", "-count_frames", "-show_entries", "stream=codec_name,sample_aspect_ratio,color_transfer,color_space,color_primaries,nb_read_frames,duration",
                               "-of", "default=nw=1", converted.path]
            let output = Pipe()
            probe.standardOutput = output
            try probe.run()
            let facts = String(decoding: output.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
            probe.waitUntilExit()
            XCTAssertEqual(probe.terminationStatus, 0)
            XCTAssertTrue(facts.contains(selected.settings.encoder == .h264 ? "codec_name=h264" : "codec_name=hevc"), facts)
            XCTAssertTrue(facts.contains("color_transfer=bt709"), facts)
            XCTAssertTrue(facts.contains("color_space=bt709"), facts)
            XCTAssertTrue(facts.contains("color_primaries=bt709"), facts)
            XCTAssertTrue(facts.contains("sample_aspect_ratio=\(aspect.replacingOccurrences(of: "/", with: ":"))"), facts)
            XCTAssertTrue(facts.contains("nb_read_frames=864"), facts)
            XCTAssertTrue(session.masterPlaylist().contains("\nsdr.m3u8\n"))
        }
    }
}
