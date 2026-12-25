import AVFoundation
import Foundation
import XCTest
@testable import TomoEngine

final class SDRStreamLevelTests: XCTestCase {
    func testSourceRateAndDeviceSpecificLimits() throws {
        let source = 96_000_000
        let wanted = VideoTranscoder.SDRSettings(width: 3840, height: 2160, frameRate: 59.94, sourceVideoRate: source)
        for limit in [source, 71_000_000, 32_000_000] {
            var attempts = [Int]()
            let selection = wanted.selectingEncoder(main10: true) { settings in
                XCTAssertEqual(settings.encoder, .hevcMain10)
                attempts.append(settings.target)
                let codec = settings.target <= limit ? "hvc1.2.4.H153.90" : "hvc1.2.4.L183.B0"
                let output = makeSdrSelection(width: settings.width, height: settings.height, codecs: codec).configuration
                return output.validateSdrLevel(for: settings.encoder)
            }
            let result = try XCTUnwrap(selection)
            XCTAssertEqual(attempts.first, source)
            XCTAssertLessThanOrEqual(attempts.count, limit == source ? 1 : 9)
            XCTAssertEqual(result.settings.target, attempts.filter { $0 <= limit }.max())
            XCTAssertLessThan(limit - result.settings.target, source / 256)
            XCTAssertEqual(result.settings.frameRate, wanted.frameRate)
            XCTAssertEqual(result.configuration.codecs, "hvc1.2.4.H153.90")
        }
    }

    func testHevcProfileTierAndLevel() {
        for codec in ["hvc1.2.4.L156.B0", "hvc1.2.4.H183.B0"] {
            XCTAssertEqual(makeSdrSelection(codecs: codec).configuration.validateSdrLevel(for: .hevcMain10), .levelExceeded)
        }
        for codec in ["hvc1.1.6.L153.B0", "hvc1.2.4.H93.B0", "hvc1.2.4.L0.B0"] {
            XCTAssertEqual(makeSdrSelection(codecs: codec).configuration.validateSdrLevel(for: .hevcMain10), .rejected)
        }
        let valid = makeSdrSelection(codecs: "hvc1.2.4.L153.B0").configuration
        XCTAssertEqual(valid.validateSdrLevel(for: .hevcMain10), .accepted(valid))
    }

    func testAvcPlatformLevelBoundary() {
        #if os(tvOS)
        let highest = "avc1.640033", above = "avc1.640034"
        #elseif os(macOS) || targetEnvironment(macCatalyst)
        let highest = "avc1.640032", above = "avc1.640033"
        #else
        let highest = "avc1.640034", above = "avc1.64003C"
        #endif
        let valid = makeSdrSelection(codecs: highest).configuration
        XCTAssertEqual(valid.validateSdrLevel(for: .h264), .accepted(valid))
        XCTAssertEqual(makeSdrSelection(codecs: above).configuration.validateSdrLevel(for: .h264), .levelExceeded)
        for codec in ["avc1.6E0032", "avc1.640000", "avc1.64", "hvc1.1.6.L150.B0"] {
            XCTAssertEqual(makeSdrSelection(codecs: codec).configuration.validateSdrLevel(for: .h264), .rejected)
        }
    }

    func testNextEncoderStartsAtSourceRateAfterExhaustedSearch() throws {
        let wanted = VideoTranscoder.SDRSettings(width: 1920, height: 1080, frameRate: 24, sourceVideoRate: 90_000_000)
        var attempts = [VideoTranscoder.SDREncoder]()
        let selected = wanted.selectingEncoder(main10: true) { settings in
            attempts.append(settings.encoder)
            let codec = settings.encoder == .hevcMain10 ? "hvc1.2.4.L183.B0" : "hvc1.1.6.L150.B0"
            return makeSdrSelection(codecs: codec).configuration.validateSdrLevel(for: settings.encoder)
        }
        let result = try XCTUnwrap(selected)
        XCTAssertEqual(attempts, Array(repeating: .hevcMain10, count: 9) + [.hevcMain])
        XCTAssertEqual(result.settings.encoder, .hevcMain)
        XCTAssertEqual(result.settings.target, wanted.target)
    }

    func testExhaustedSearchIsBounded() {
        for rate in [0, 90_000_000] {
            let wanted = VideoTranscoder.SDRSettings(width: 3840, height: 2160, frameRate: 24, sourceVideoRate: rate)
            var attempts = 0
            XCTAssertNil(wanted.selectingEncoder(main10: true) { _ in
                attempts += 1
                return .levelExceeded
            })
            XCTAssertEqual(attempts, rate == 0 ? 3 : 27)
        }
    }

    private func longHDRSession() throws -> RemuxSession {
        let env = ProcessInfo.processInfo.environment
        guard let path = env["TOMO_HDR_FILE"], let duration = Double(env["TOMO_HDR_SECONDS"] ?? ""), duration > 120 else {
            throw XCTSkip("Provide a long HDR MKV with split audio")
        }
        let track = RemuxAudioTrack(index: 1, name: "English", language: "eng", serverAudioUrl: "", codecs: "fLaC,mp4a.40.2", isDefault: true)
        let session = try RemuxSession(config: makeConfig(durationSeconds: duration, inputUrl: path, audioTracks: [track],
            videoRange: "PQ", codecs: "hvc1.2.4.H153.90,fLaC", width: 3840, height: 2160, frameRate: 24000.0 / 1001, readAheadSegments: 2))
        return session
    }

    func testAVPlayerContinuesAcrossDirectAudioBoundaries() throws {
        let session = try longHDRSession()
        session.start()
        defer { session.stop() }
        XCTAssertNotNil(session.segmentURL(0))
        // HDR-capable hosts otherwise select passthrough. Keep the shared
        // audio group and the original SDR playlist and segment routes.
        let master = session.masterPlaylist().components(separatedBy: "\n").filter {
            $0 != "media.m3u8" && !($0.hasPrefix("#EXT-X-STREAM-INF:") && !$0.contains("VIDEO-RANGE=SDR"))
        }.joined(separator: "\n")
        XCTAssertTrue(master.contains("\nsdr.m3u8"))
        let server = LocalHTTPServer { path in
            if path == "/master.m3u8" { return .data(Data(master.utf8), contentType: "application/vnd.apple.mpegurl") }
            return session.route(String(path.dropFirst()))
        }
        let port = try server.start()
        defer { server.stop() }
        let item = AVPlayerItem(url: try XCTUnwrap(URL(string: "http://127.0.0.1:\(port)/master.m3u8")))
        let observer = NotificationCenter.default.addObserver(forName: AVPlayerItem.playbackStalledNotification,
                                                               object: item, queue: .main) { _ in
            XCTFail("AVPlayer stalled during SDR playback")
        }
        defer { NotificationCenter.default.removeObserver(observer) }
        let player = AVPlayer(playerItem: item)
        defer { player.pause() }
        XCTAssertTrue(spinMainRunLoop(seconds: 45) { item.status != .unknown })
        guard item.status == .readyToPlay else { return XCTFail("Playback failed: \(String(describing: item.error))") }
        player.play()
        XCTAssertTrue(spinMainRunLoop(seconds: 50) { player.currentTime().seconds > 30 },
                      "Stopped at \(player.currentTime().seconds) with \(String(describing: item.error))")
        XCTAssertTrue(FileManager.default.fileExists(atPath: session.dir.appendingPathComponent("sdr-seg4.m4s").path))
        XCTAssertEqual(item.accessLog()?.events.reduce(0) { $0 + max(0, $1.numberOfStalls) }, 0)
    }

    func testAudioCompletesWhileBothDirectInputsAreOccupied() throws {
        let session = try longHDRSession()
        session.start()
        defer { session.stop() }
        XCTAssertNotNil(session.segmentURL(0))
        _ = session.masterPlaylist()
        func fetch(_ name: String) -> URL? {
            switch session.route(name) {
            case .segment(_, _, _, let provider): return provider(SegmentRequest())
            case .file(let url, _): return url
            default: return nil
            }
        }
        XCTAssertNotNil(fetch("sdr-init.mp4"))
        let pipeline = try XCTUnwrap(session.sdrPipeline)
        let start = session.segmentCount / 2
        let entered = DispatchSemaphore(value: 0)
        let release = DispatchSemaphore(value: 0)
        defer { release.signal() }
        pipeline.beforePacketConversion = { index in
            if index == start + 1 {
                entered.signal()
                _ = release.wait(timeout: .now() + 15)
            }
        }
        XCTAssertNotNil(fetch("sdr-seg\(start).m4s"))
        XCTAssertEqual(entered.wait(timeout: .now() + 5), .success)
        let server = LocalHTTPServer { path in session.route(String(path.dropFirst())) }
        let port = try server.start()
        defer { server.stop() }
        let video = expectation(description: "pending video")
        let audio = DispatchSemaphore(value: 0)
        let root = try XCTUnwrap(URL(string: "http://127.0.0.1:\(port)/"))
        func request(_ name: String, done: @escaping () -> Void) {
            URLSession.shared.dataTask(with: root.appendingPathComponent(name)) { data, response, error in
                XCTAssertNil(error)
                XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
                XCTAssertNotNil(data?.range(of: Data("moof".utf8)))
                done()
            }.resume()
        }
        request("sdr-seg\(start + 1).m4s") { video.fulfill() }
        request("a0-seg\(start + 2).m4s") { audio.signal() }
        XCTAssertEqual(audio.wait(timeout: .now() + 4), .success, "Audio waited for a video slot")
        release.signal()
        wait(for: [video], timeout: 15)
        for index in (start + 2)...(start + 3) {
            XCTAssertNotNil(fetch("sdr-seg\(index).m4s"))
            XCTAssertFalse(FileManager.default.fileExists(atPath: session.dir.appendingPathComponent("seg\(index).m4s").path))
        }
    }

    func testHighRateLocalSdr() throws {
        let env = ProcessInfo.processInfo.environment
        guard let path = env["TOMO_HDR_FILE"] else { throw XCTSkip("Provide a high-rate 4K Main 10 HDR MKV in TOMO_HDR_FILE") }
        let audio = RemuxAudioTrack(index: 1, name: "English", language: "eng", serverAudioUrl: "", codecs: "fLaC,mp4a.40.2", isDefault: true)
        let config = makeConfig(durationSeconds: Double(env["TOMO_HDR_SECONDS"] ?? "") ?? 11.021,
                                inputUrl: path, audioTracks: [audio], videoRange: "PQ", codecs: "hvc1.2.4.H153.90,fLaC",
                                width: 3840, height: 2160, frameRate: 24000.0 / 1001, readAheadSegments: 2)
        let session = try RemuxSession(config: config)
        defer { session.stop() }
        session.start()
        XCTAssertNotNil(session.segmentURL(0))
        let master = session.masterPlaylist()
        let chosen = try XCTUnwrap(session.sdrSelection, session.sdrRejections.description)
        XCTAssertEqual(chosen.settings.encoder, .hevcMain10)
        let source = try XCTUnwrap(session.inputBitrates?.video)
        XCTAssertGreaterThan(chosen.settings.target, 0)
        XCTAssertLessThanOrEqual(chosen.settings.target, source)
        XCTAssertEqual(chosen.settings.frameRate, 24000.0 / 1001, accuracy: 0.001)
        XCTAssertEqual(chosen.configuration.width, 3840)
        XCTAssertEqual(chosen.configuration.height, 2160)
        XCTAssertTrue(chosen.configuration.isBT709VideoRange)
        XCTAssertTrue(chosen.configuration.codecs.hasPrefix("hvc1.2."), master)
        let level = try XCTUnwrap(Int(chosen.configuration.codecs.split(separator: ".")[3].dropFirst()))
        XCTAssertLessThanOrEqual(level, 153)
        XCTAssertTrue(master.contains("VIDEO-RANGE=PQ"), master)
        XCTAssertTrue(master.contains("VIDEO-RANGE=SDR,CODECS=\"\(chosen.configuration.codecs)"), master)
        func load(_ name: String) throws -> Data {
            guard case .segment(_, _, _, let provider) = session.route(name) else { throw CocoaError(.fileReadUnknown) }
            return try Data(contentsOf: XCTUnwrap(provider(SegmentRequest()), name))
        }
        let header = try load("sdr-init.mp4")
        XCTAssertEqual(VideoCodecDeclaration.configuration(in: header), chosen.configuration)
        let fragment = try load("sdr-seg0.m4s")
        XCTAssertFalse(fragment.isEmpty)
        if session.segmentCount > 20 {
            for start in [0, session.segmentCount / 2] {
                if start != 0 { XCTAssertFalse(try load("sdr-seg\(start).m4s").isEmpty) }
                session.stateLock.lock()
                let firstEligible = start == 0 ? session.producingSegment + 1 : start + 1
                session.stateLock.unlock()
                XCTAssertLessThanOrEqual(firstEligible, start + 4)
                XCTAssertNotNil(session.segmentURL(start + 1, prefix: "a0"))
                for index in (start + 1)...(start + 8) {
                    // Audio crosses the next GOP boundary before video demand advances.
                    XCTAssertNotNil(session.segmentURL(index + 1, prefix: "a0"))
                    XCTAssertFalse(try load("sdr-seg\(index).m4s").isEmpty)
                    if index >= firstEligible {
                        session.stateLock.lock()
                        let direct = session.directSDR.contains(index)
                        session.stateLock.unlock()
                        XCTAssertTrue(direct, "Expected direct SDR at \(index)")
                        XCTAssertFalse(FileManager.default.fileExists(atPath: session.dir.appendingPathComponent("seg\(index).m4s").path))
                    }
                }
            }
        }
        if let file = env["TOMO_SDR_CAPTURE"] {
            try (header + fragment).write(to: URL(fileURLWithPath: file), options: .withoutOverwriting)
        }
    }
}
