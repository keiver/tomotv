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
        if let file = env["TOMO_SDR_CAPTURE"] {
            try (header + fragment).write(to: URL(fileURLWithPath: file), options: .withoutOverwriting)
        }
    }
}
