import Foundation
import XCTest
@testable import TomoEngine

/// A re-encoded segment decodes on its own only when its first video sample is a keyframe.
final class ReencodedSegmentKeyframeTests: XCTestCase {
    private static let ffmpeg = "/opt/homebrew/bin/ffmpeg"
    private static let seconds = 20.0

    private static func fixture(_ name: String, video: [String], seconds: Double = seconds) -> URL? {
        let dir = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent(".build/codec-fixtures", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let out = dir.appendingPathComponent(name)
        if FileManager.default.fileExists(atPath: out.path) { return out }
        guard FileManager.default.isExecutableFile(atPath: ffmpeg) else { return nil }
        let p = Process()
        p.executableURL = URL(fileURLWithPath: ffmpeg)
        p.arguments = ["-hide_banner", "-loglevel", "error", "-y",
                       "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=24", "-t", String(seconds)]
            + video + ["-g", "240", "-keyint_min", "240", "-an", out.path]
        p.standardOutput = FileHandle.nullDevice
        p.standardError = FileHandle.nullDevice
        guard (try? p.run()) != nil else { return nil }
        p.waitUntilExit()
        return p.terminationStatus == 0 && FileManager.default.fileExists(atPath: out.path) ? out : nil
    }

    func testSegmentsOneAndTwoOfAReencodedVp9FileOpenOnAKeyframe() throws {
        try assertOpensOnKeyframes(Self.fixture("gop10-vp9.mkv", video: ["-c:v", "libvpx-vp9", "-deadline", "realtime", "-cpu-used", "8", "-b:v", "300k"]))
    }

    func testSegmentsOneAndTwoOfAReencodedMpeg2FileWithBFramesOpenOnAKeyframe() throws {
        try assertOpensOnKeyframes(Self.fixture("gop10-mpeg2-b.mkv", video: ["-c:v", "mpeg2video", "-bf", "2", "-b:v", "600k"]))
    }

    func testSegmentsOneAndTwoOfAReencodedMpeg4FileOpenOnAKeyframe() throws {
        try assertOpensOnKeyframes(Self.fixture("gop10-mpeg4.mkv", video: ["-c:v", "mpeg4", "-b:v", "600k"]))
    }

    func testTheSegmentASeekLandsOnOpensOnAKeyframe() throws {
        try assertOpensOnKeyframes(Self.fixture("gop10-mpeg4-120s.mkv", video: ["-c:v", "mpeg4", "-b:v", "600k"], seconds: 120), seconds: 120, segments: [12])
    }

    private func assertOpensOnKeyframes(_ fixture: URL?, seconds: Double = seconds, segments: [Int] = [1, 2]) throws {
        guard FileManager.default.isExecutableFile(atPath: Self.ffmpeg) else { throw XCTSkip("no ffmpeg at \(Self.ffmpeg)") }
        let file = try XCTUnwrap(fixture, "ffmpeg produced no fixture")
        let session = try RemuxSession(config: makeConfig(durationSeconds: seconds, inputUrl: file.path, codecs: "avc1.640028",
                                                          width: 320, height: 180, frameRate: 24, bandwidth: 600_000, readAheadSegments: 8))
        session.start()
        defer { session.stop() }
        for n in segments {
            let segment = try XCTUnwrap(session.segmentURL(n), "segment \(n) is served")
            let initSegment = try Data(contentsOf: try XCTUnwrap(session.initSegmentURL(), "the init is served"))
            let reading = try XCTUnwrap(CopySegmentIndependenceTests.read(initSegment: initSegment, fragment: try Data(contentsOf: segment), index: n), "segment \(n) reads")
            print("[reencoded keyframe] segment \(n): first video packet \(reading.firstPacketIsKey ? "is a keyframe" : "is NOT a keyframe"), \(reading.decoded) of \(reading.packets) packets decode, first video at \(reading.firstVideoSeconds ?? -1) s")
            XCTAssertTrue(reading.firstPacketIsKey, "segment \(n) opens on a keyframe")
            XCTAssertEqual(reading.decoded, reading.packets, "every video packet of segment \(n) decodes on its own")
        }
    }
}
