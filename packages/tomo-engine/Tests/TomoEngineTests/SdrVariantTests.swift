import Foundation
import XCTest
@testable import TomoEngine

final class SdrVariantTests: XCTestCase {
    func testPendingSharedAudioGetsTheSameKeepAliveAsVideo() throws {
        let session = try RemuxSession(config: makeConfig(durationSeconds: 24))
        defer { session.stop() }
        session.sourceReady = true
        session.sdrVideoBandwidth = 12_000_000
        guard case .segment(_, let lead, let padding, _) = session.segmentResponse(1, prefix: "a0") else {
            return XCTFail("Expected a pending audio segment")
        }
        XCTAssertEqual(lead, RemuxSession.stypBox)
        XCTAssertEqual(padding, RemuxSession.freeBox)
    }

    func testDelayedAudioSendsPaddingAndOneCopyOfThePayload() throws {
        let session = try RemuxSession(config: makeConfig(durationSeconds: 24))
        defer { session.stop() }
        let audio = RemuxSession.Rendition(prefix: "a0", inputStreams: [], transcoder: nil)
        session.renditions = [audio]
        session.sdrVideoBandwidth = 12_000_000
        session.sourceReady = true
        let body = Data("audio payload".utf8)
        let server = LocalHTTPServer { path in
            let response = session.route(String(path.dropFirst()))
            // Hold this fragment longer than the six-second failure seen on T106.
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
            XCTAssertGreaterThanOrEqual(record.firstBodyMs, 6000)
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
            process.arguments = ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=24",
                                 "-f", "lavfi", "-i", "sine=frequency=440", "-t", "36", "-pix_fmt", "yuv420p10le",
                                 "-c:v"] + codec + ["-color_trc", transfer, "-color_primaries", "bt2020", "-colorspace", "bt2020nc",
                                                   "-tag:v", av1 ? "av01" : "hvc1", "-c:a", "aac", movie.path]
            try process.run()
            process.waitUntilExit()
            XCTAssertEqual(process.terminationStatus, 0)
            let track = RemuxAudioTrack(index: 1, name: "Audio", language: "eng", serverAudioUrl: "", codecs: "mp4a.40.2")
            let session = try RemuxSession(config: makeConfig(durationSeconds: 36, inputUrl: movie.path, audioTracks: [track],
                videoRange: range, codecs: av1 ? "av01.0.05M.10,mp4a.40.2" : "hvc1.2.4.L120.B0,mp4a.40.2", width: 320, height: 180, frameRate: 24))
            defer { session.stop() }
            session.start()
            let master = session.masterPlaylist()
            let versions = master.split(separator: "\n").filter { $0.hasPrefix("#EXT-X-STREAM-INF:") }
            XCTAssertEqual(versions.count, 2, master)
            XCTAssertTrue(versions.first?.contains("VIDEO-RANGE=\(range)") == true, master)
            XCTAssertTrue(versions.last?.contains("VIDEO-RANGE=SDR,CODECS=\"avc1.640028,mp4a.40.2\"") == true, master)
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
            XCTAssertNotNil(header.range(of: Data("avcC".utf8)))
            var fragments: [Int: Data] = [:]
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
                XCTAssertFalse(FileManager.default.fileExists(atPath: session.dir.appendingPathComponent("sdr-seg3.m4s").path))
            }
            for index in order {
                let fragment = try load("sdr-seg\(index).m4s")
                XCTAssertNotNil(fragment.range(of: Data("moof".utf8)))
                XCTAssertEqual(try load("sdr-seg\(index).m4s"), fragment)
                let original = try Data(contentsOf: XCTUnwrap(session.segmentURL(index)))
                let before = try XCTUnwrap(CopySegmentIndependenceTests.read(initSegment: originalHeader, fragment: original, index: index))
                let after = try XCTUnwrap(CopySegmentIndependenceTests.read(initSegment: header, fragment: fragment, index: index))
                XCTAssertTrue(after.firstPacketIsKey)
                XCTAssertEqual(after.decoded, after.packets)
                XCTAssertEqual(try XCTUnwrap(after.firstVideoSeconds), try XCTUnwrap(before.firstVideoSeconds), accuracy: 0.001)
                fragments[index] = fragment
            }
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
            probe.arguments = ["-v", "error", "-count_frames", "-show_entries", "stream=codec_name,color_transfer,nb_read_frames,duration",
                               "-of", "default=nw=1", converted.path]
            let output = Pipe()
            probe.standardOutput = output
            try probe.run()
            let facts = String(decoding: output.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
            probe.waitUntilExit()
            XCTAssertEqual(probe.terminationStatus, 0)
            XCTAssertTrue(facts.contains("codec_name=h264"), facts)
            XCTAssertTrue(facts.contains("color_transfer=bt709"), facts)
            XCTAssertTrue(facts.contains("nb_read_frames=864"), facts)
            XCTAssertTrue(session.masterPlaylist().contains("\nsdr.m3u8\n"))
        }
    }
}
