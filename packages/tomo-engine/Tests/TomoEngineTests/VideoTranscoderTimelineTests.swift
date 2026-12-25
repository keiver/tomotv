import CoreGraphics
import CoreVideo
import Foundation
import Libavcodec
import Libavformat
import Libavutil
import XCTest

@testable import TomoEngine

/// The transcoder's output keeps the input's clock: an interlaced source through bwdif, whose
/// output time base is half its input's, must encode the same span of time it was fed.
final class VideoTranscoderTimelineTests: XCTestCase {
    private static let noPts = Int64(bitPattern: 0x8000_0000_0000_0000)
    private static let ffmpeg: String = {
        let jellyfin = "/Applications/Jellyfin.app/Contents/MacOS/ffmpeg"
        return FileManager.default.isExecutableFile(atPath: jellyfin) ? jellyfin : "/opt/homebrew/bin/ffmpeg"
    }()

    private static let fixtureDir: URL = {
        let dir = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent(".build/codec-fixtures", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }()

    private func fixture(_ name: String, _ args: [String]) throws -> URL {
        guard FileManager.default.isExecutableFile(atPath: Self.ffmpeg) else {
            throw XCTSkip("no ffmpeg at \(Self.ffmpeg); fixtures cannot be generated")
        }
        let out = Self.fixtureDir.appendingPathComponent(name)
        if FileManager.default.fileExists(atPath: out.path) { return out }
        let p = Process()
        p.executableURL = URL(fileURLWithPath: Self.ffmpeg)
        p.arguments = ["-hide_banner", "-loglevel", "error", "-y"] + args + [out.path]
        p.standardOutput = FileHandle.nullDevice
        p.standardError = FileHandle.nullDevice
        try p.run()
        p.waitUntilExit()
        guard p.terminationStatus == 0, FileManager.default.fileExists(atPath: out.path) else {
            try? FileManager.default.removeItem(at: out)
            throw XCTSkip("ffmpeg could not generate \(name)")
        }
        return out
    }

    /// Feeds `seconds` of the source's video through a transcoder; the input and output spans in seconds.
    private func spans(_ url: URL, seconds: Double) throws -> (input: Double, output: Double, frames: Int, deinterlaced: Bool) {
        var ctx: UnsafeMutablePointer<AVFormatContext>?
        guard avformat_open_input(&ctx, url.path, nil, nil) >= 0, let input = ctx else { throw XCTSkip("fixture did not open") }
        defer { avformat_close_input(&ctx) }
        guard avformat_find_stream_info(input, nil) >= 0 else { throw XCTSkip("no stream info") }
        let index = av_find_best_stream(input, AVMEDIA_TYPE_VIDEO, -1, -1, nil, 0)
        guard index >= 0, let stream = input.pointee.streams[Int(index)] else { throw XCTSkip("no video stream") }
        let transcoder = try XCTUnwrap(VideoTranscoder(inputStream: stream))
        let inTb = stream.pointee.time_base
        var firstIn: Int64?
        var lastIn: Int64 = 0
        var outPts: [Int64] = []
        let collect = { (packet: UnsafeMutablePointer<AVPacket>) in
            if packet.pointee.pts != Self.noPts { outPts.append(packet.pointee.pts) }
        }
        var packet = av_packet_alloc()
        defer { av_packet_free(&packet) }
        let pkt = try XCTUnwrap(packet)
        while av_read_frame(input, pkt) >= 0 {
            defer { av_packet_unref(pkt) }
            guard pkt.pointee.stream_index == index, pkt.pointee.pts != Self.noPts else { continue }
            let origin = firstIn ?? pkt.pointee.pts
            firstIn = origin
            if Double(pkt.pointee.pts - origin) * av_q2d(inTb) >= seconds { break }
            lastIn = pkt.pointee.pts
            // The pipeline hands the transcoder a timeline that starts at zero.
            pkt.pointee.pts -= origin
            if pkt.pointee.dts != Self.noPts { pkt.pointee.dts -= origin }
            transcoder.process(packet: pkt, emit: collect)
            XCTAssertFalse(transcoder.failed)
        }
        transcoder.process(packet: nil, emit: collect)
        let outTb = transcoder.encoderTimeBase
        let inputSpan = Double(lastIn - (firstIn ?? lastIn)) * av_q2d(inTb)
        let outputSpan = Double((outPts.max() ?? 0) - (outPts.min() ?? 0)) * av_q2d(outTb)
        // The transcoder deinterlaces exactly the sources whose container declares a field order.
        let order = stream.pointee.codecpar.pointee.field_order
        return (inputSpan, outputSpan, outPts.count, !(order == AV_FIELD_PROGRESSIVE || order == AV_FIELD_UNKNOWN))
    }

    private func hdrFixture(_ transfer: String, size: String) throws -> URL {
        try fixture("timeline-sdr-\(transfer)-\(size).mp4", [
            "-f", "lavfi", "-i", "testsrc2=size=\(size):rate=24:duration=1",
            "-pix_fmt", "yuv420p10le", "-c:v", "libx265", "-preset", "ultrafast",
            "-x265-params", "colorprim=bt2020:transfer=\(transfer):colormatrix=bt2020nc",
            "-tag:v", "hvc1", "-an",
        ])
    }

    private func sdrFrames(_ transfer: String, size: String = "320x180", encoder: VideoTranscoder.EncoderProfile = .hevcMain10,
                           renderer: () -> VideoTranscoder.SDRRender?) throws -> String {
        let url = try hdrFixture(transfer, size: size)
        var ctx: UnsafeMutablePointer<AVFormatContext>?
        defer { avformat_close_input(&ctx) }
        XCTAssertGreaterThanOrEqual(avformat_open_input(&ctx, url.path, nil, nil), 0)
        let input = try XCTUnwrap(ctx)
        XCTAssertGreaterThanOrEqual(avformat_find_stream_info(input, nil), 0)
        let stream = try XCTUnwrap(input.pointee.streams[0])
        let original = stream.pointee.codecpar.pointee
        var settings = VideoTranscoder.SDRSettings(width: original.width, height: original.height, frameRate: 24, sourceVideoRate: 0)
        settings.encoder = encoder
        let converter = try XCTUnwrap(VideoTranscoder.makeSdr(stream: stream, settings: settings, renderer: renderer))
        let params = try XCTUnwrap(converter.encoderParameters).pointee
        XCTAssertEqual(stream.pointee.codecpar.pointee.bit_rate, original.bit_rate)
        XCTAssertEqual(params.bit_rate, Int64(settings.target))
        XCTAssertEqual(params.codec_id, encoder == .h264 ? AV_CODEC_ID_H264 : AV_CODEC_ID_HEVC)
        if params.format != AV_PIX_FMT_VIDEOTOOLBOX.rawValue {
            XCTAssertEqual(params.format, (encoder == .hevcMain10 ? AV_PIX_FMT_P010LE : AV_PIX_FMT_NV12).rawValue)
        }
        XCTAssertEqual(params.color_trc, AVCOL_TRC_BT709)
        XCTAssertEqual(params.color_primaries, AVCOL_PRI_BT709)
        XCTAssertEqual(params.color_space, AVCOL_SPC_BT709)
        XCTAssertEqual(params.width, original.width)
        XCTAssertEqual(params.height, original.height)
        var packet = av_packet_alloc()
        defer { av_packet_free(&packet) }
        let pkt = try XCTUnwrap(packet)
        var source: [Int64] = [], output: [Int64] = []
        let collect = { (p: UnsafeMutablePointer<AVPacket>) in output.append(p.pointee.pts) }
        while av_read_frame(input, pkt) >= 0 {
            source.append(pkt.pointee.pts)
            converter.process(packet: pkt, emit: collect)
            av_packet_unref(pkt)
        }
        converter.process(packet: nil, emit: collect)
        XCTAssertFalse(converter.failed)
        XCTAssertEqual(source.count, 24)
        XCTAssertEqual(output, source.sorted())
        return try XCTUnwrap(converter.toneMapReport)
    }

    func testDirectRatesPrecedeEstimatesAndLiveRatesUseOnlyTheSelectedProgram() throws {
        let input = try XCTUnwrap(avformat_alloc_context())
        defer { avformat_free_context(input) }
        let video = try XCTUnwrap(avformat_new_stream(input, nil))
        let audio = try XCTUnwrap(avformat_new_stream(input, nil))
        var config = makeConfig(durationSeconds: 12)
        func rate() -> Int { RemuxSession.InputBitrates(input, videoIn: 0, config: config).video }
        XCTAssertEqual(rate(), 0)
        audio.pointee.codecpar.pointee.bit_rate = 192_000
        config.sourceBandwidth = 192_000
        XCTAssertEqual(rate(), 0)
        config.sourceBandwidth = 5_000_000
        XCTAssertEqual(rate(), 4_808_000)
        input.pointee.bit_rate = 8_000_000
        config.primaryVideoBandwidth = 6_000_000
        config.videoRateEstimated = true
        XCTAssertEqual(rate(), 7_808_000)
        let other = try XCTUnwrap(avformat_new_stream(input, nil))
        other.pointee.codecpar.pointee.bit_rate = 3_000_000
        XCTAssertEqual(rate(), 4_808_000)
        let live = RemuxSession.InputBitrates(input, videoIn: 0, config: config, programRate: 4_000_000, programStreams: [0, 1])
        XCTAssertEqual(live.video, 3_808_000)
        config.videoRateEstimated = false
        XCTAssertEqual(rate(), 6_000_000)
        av_dict_set(&video.pointee.metadata, "BPS", "7600000", 0)
        XCTAssertEqual(rate(), 7_600_000)
        video.pointee.codecpar.pointee.bit_rate = 7_500_000
        XCTAssertEqual(rate(), 7_500_000)
        let session = try RemuxSession(config: config)
        defer { session.stop() }
        session.inputBitrates = .init(input, videoIn: 0, config: config)
        XCTAssertTrue(session.masterPlaylist().contains("AVERAGE-BANDWIDTH=7500000"))
    }

    func testPrimaryEncoderUsesResolvedVideoRateWhileAdmissionUsesTheWholeInput() throws {
        let url = try hdrFixture("smpte2084", size: "320x180")
        var ctx: UnsafeMutablePointer<AVFormatContext>?
        defer { avformat_close_input(&ctx) }
        XCTAssertGreaterThanOrEqual(avformat_open_input(&ctx, url.path, nil, nil), 0)
        let input = try XCTUnwrap(ctx)
        XCTAssertGreaterThanOrEqual(avformat_find_stream_info(input, nil), 0)
        let stream = try XCTUnwrap(input.pointee.streams[0])
        stream.pointee.codecpar.pointee.bit_rate = 0
        av_dict_set(&stream.pointee.metadata, "BPS", "16000000", 0)
        input.pointee.bit_rate = 20_000_000
        var config = makeConfig(durationSeconds: 12, bandwidth: 4_000_000)
        config.sourceBandwidth = 5_000_000
        let session = try RemuxSession(config: config)
        defer { session.stop() }
        let rates = RemuxSession.InputBitrates(input, videoIn: 0, config: config)
        let encoder = try XCTUnwrap(VideoTranscoder(inputStream: stream, videoRate: rates.video))
        XCTAssertEqual(encoder.encoderParameters?.pointee.bit_rate, 16_000_000)
        session.stateLock.lock()
        XCTAssertEqual(session.sourceBandwidth, 5_000_000)
        session.inputBitrates = rates
        XCTAssertEqual(session.sourceBandwidth, 20_000_000)
        session.stateLock.unlock()
        XCTAssertTrue(session.masterPlaylist().contains("AVERAGE-BANDWIDTH=16000000"))
    }

    func testPrimaryProResKeepsNegotiatedLevelOnResume() throws {
        guard DeviceDecode.main10ForEncoder else { throw XCTSkip("HEVC Main 10 unavailable") }
        let url = try fixture("primary-prores-43815844-32s.mkv", [
            "-f", "lavfi", "-i", "color=size=1280x720:rate=24:duration=32", "-pix_fmt", "yuv422p10le",
            "-c:v", "prores_ks", "-profile:v", "3", "-metadata:s:v:0", "BPS=43815844"
        ])
        let session = try RemuxSession(config: makeConfig(durationSeconds: 32, inputUrl: url.path, width: 1280, height: 720,
                                                         frameRate: 24, readAheadSegments: 1, startOffsetSeconds: 25))
        defer { session.stop() }
        session.start()
        XCTAssertNotNil(session.segmentURL(4))
        session.stateLock.lock()
        let (selected, restarts, sourceRate) = (session.primarySelection, session.seekRestarts, session.inputBitrates?.video)
        session.stateLock.unlock()
        let selection = try XCTUnwrap(selected)
        XCTAssertGreaterThan(restarts, 0)
        XCTAssertEqual(sourceRate, 43_815_844)
        XCTAssertGreaterThan(selection.target, 0)
        XCTAssertLessThanOrEqual(selection.target, 43_815_844)
        XCTAssertNil(session.sdrSelection)
        let header = try Data(contentsOf: XCTUnwrap(session.initSegmentURL()))
        let actual = try XCTUnwrap(VideoCodecDeclaration.configuration(in: header))
        XCTAssertEqual(actual, selection.configuration)
        XCTAssertEqual(actual.validateLevel(for: .hevcMain10), .accepted(actual))
        let master = session.masterPlaylist()
        XCTAssertTrue(master.contains(actual.codecs), master)
        XCTAssertTrue(master.contains("AVERAGE-BANDWIDTH=\(selection.target)"), master)
    }

    func testH264FallbackMatchesTheMasterAndLeavesTheHdrCopyIntact() throws {
        let url = try hdrFixture("smpte2084", size: "320x180")
        let session = try RemuxSession(config: makeConfig(durationSeconds: 1, inputUrl: url.path, videoRange: "PQ",
                                                         codecs: "hvc1.2.4.L60.B0", width: 320, height: 180, frameRate: 24))
        defer { session.stop() }
        session.start()
        let original = try Data(contentsOf: XCTUnwrap(session.initSegmentURL()))
        let hdr = try XCTUnwrap(VideoCodecDeclaration.fromInit(original))
        XCTAssertTrue(hdr.hasPrefix("hvc1."))
        let wanted = VideoTranscoder.SDRSettings(width: 320, height: 180, frameRate: 24, sourceVideoRate: 500_000)
        let fallback = try XCTUnwrap(FragmentBuffer(input: original).withInput { input in
            session.resolvedSdr(wanted, input: input, videoIn: 0) { stream in
                stream.pointee.codecpar.pointee.codec_id == AV_CODEC_ID_H264 && DeviceDecode.canDecode(stream: stream)
            }
        })
        XCTAssertEqual(fallback.settings.encoder, .h264)
        XCTAssertTrue(fallback.configuration.codecs.hasPrefix("avc1."))
        XCTAssertNil(FragmentBuffer(input: original).withInput { input in
            session.resolvedSdr(wanted, input: input, videoIn: 0) { _ in false }
        })
        XCTAssertTrue(session.sdrRejections.contains { $0.hasPrefix("hevcMain ") })
        XCTAssertTrue(session.sdrRejections.last?.hasPrefix("h264 ") == true)
        XCTAssertFalse(session.hasFailed)
        XCTAssertFalse(FileManager.default.fileExists(atPath: session.dir.appendingPathComponent("sdr-init.mp4").path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: session.dir.appendingPathComponent("sdr-probe-init.mp4").path))
        session.stateLock.lock()
        session.sdrSelection = fallback
        session.stateLock.unlock()
        let master = session.masterPlaylist()
        XCTAssertTrue(master.contains("CODECS=\"\(hdr)\""), master)
        XCTAssertTrue(master.contains("VIDEO-RANGE=SDR,CODECS=\"\(fallback.configuration.codecs)\",RESOLUTION=320x180"), master)
        let header = try Data(contentsOf: XCTUnwrap(session.sdrFile(nil, request: SegmentRequest())))
        XCTAssertEqual(VideoCodecDeclaration.configuration(in: header), fallback.configuration)
        let fragment = try Data(contentsOf: XCTUnwrap(session.sdrFile(0, request: SegmentRequest())))
        let reading = try XCTUnwrap(CopySegmentIndependenceTests.read(initSegment: header, fragment: fragment, index: 0))
        XCTAssertEqual(reading.decoded, 24)
        XCTAssertEqual(try Data(contentsOf: XCTUnwrap(session.initSegmentURL())), original)
    }

    func testReopenedEncoderCannotReplaceInitWithDifferentCodecs() throws {
        let url = try hdrFixture("smpte2084", size: "320x180")
        var context: UnsafeMutablePointer<AVFormatContext>?
        defer { avformat_close_input(&context) }
        XCTAssertGreaterThanOrEqual(avformat_open_input(&context, url.path, nil, nil), 0)
        let input = try XCTUnwrap(context)
        XCTAssertGreaterThanOrEqual(avformat_find_stream_info(input, nil), 0)
        let session = try RemuxSession(config: makeConfig(durationSeconds: 1))
        defer { session.stop() }
        let video = RemuxSession.Rendition(prefix: "sdr", inputStreams: [0], transcoder: nil)
        defer { video.freeMuxer() }
        let map = session.dir.appendingPathComponent(video.initName)
        let first = RemuxSession.Rendition(prefix: "sdr", inputStreams: [0], transcoder: nil)
        XCTAssertTrue(session.buildMuxer(for: first, input: input))
        first.freeMuxer()
        let previous = try Data(contentsOf: map)
        let config = try XCTUnwrap(VideoCodecDeclaration.configuration(in: previous))
        let different = VideoCodecDeclaration.Configuration(codecs: "avc1.640028", width: config.width, height: config.height,
                                                             isBT709VideoRange: config.isBT709VideoRange)
        var error: String?
        XCTAssertFalse(session.buildMuxer(for: video, input: input, expectedVideo: different, onFailure: { error = $0 }))
        XCTAssertTrue(try XCTUnwrap(error).contains("hvc1."))
        XCTAssertEqual(try Data(contentsOf: map), previous)
    }

    func testMetalRendersIntoAnEncoderSurfaceOfTheSourceSizeAtEitherDepth() throws {
        guard let render = VideoTranscoder.metalRenderer() else { throw XCTSkip("Metal unavailable") }
        for encoder in [VideoTranscoder.EncoderProfile.hevcMain10, .hevcMain, .h264] {
            let format = encoder == .hevcMain10 ? kCVPixelFormatType_420YpCbCr10BiPlanarVideoRange : kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
            let report = try sdrFrames("smpte2084", size: "2048x864", encoder: encoder) {
                { src, dst, space in
                    XCTAssertEqual(CVPixelBufferGetWidth(dst), 2048)
                    XCTAssertEqual(CVPixelBufferGetHeight(dst), 864)
                    XCTAssertEqual(CVPixelBufferGetPixelFormatType(dst), format)
                    return try render(src, dst, space)
                }
            }
            XCTAssertEqual(report, "Metal pq -> bt709")
        }
    }

    func testMetalOverlapsTwoFramesAndDrainsInOrder() throws {
        guard let render = VideoTranscoder.metalRenderer() else { throw XCTSkip("Metal unavailable") }
        var submitted = 0, completed = 0
        let report = try sdrFrames("smpte2084") {
            { src, dst, space in
                let index = submitted
                submitted += 1
                let wait = try render(src, dst, space)
                return {
                    XCTAssertEqual(completed, index)
                    XCTAssertEqual(submitted, min(index + 2, 24))
                    try wait()
                    completed += 1
                }
            }
        }
        XCTAssertEqual(completed, 24)
        XCTAssertEqual(report, "Metal pq -> bt709")
    }

    func testMetalCompletionFailurePreservesBothOutstandingFrames() throws {
        guard let render = VideoTranscoder.metalRenderer() else { throw XCTSkip("Metal unavailable") }
        var submitted = 0, completed = 0
        let report = try sdrFrames("arib-std-b67") {
            { src, dst, space in
                submitted += 1
                let wait = try render(src, dst, space)
                return {
                    try wait()
                    completed += 1
                    if completed == 9 { throw CocoaError(.featureUnsupported) }
                }
            }
        }
        XCTAssertEqual(submitted, 10)
        XCTAssertEqual(completed, 10)
        XCTAssertTrue(report.contains("status 0"), report)
    }

    func testSdrWithoutMetalKeepsEitherDepth() throws {
        for encoder in [VideoTranscoder.EncoderProfile.hevcMain10, .hevcMain, .h264] {
            let report = try sdrFrames("smpte2084", encoder: encoder) { nil }
            XCTAssertTrue(report.contains("status 0"), report)
        }
    }

    func testMetalUsesTheFrameTransferAndFallsBackOnTheFailedFrame() throws {
        guard let render = VideoTranscoder.metalRenderer() else { throw XCTSkip("Metal unavailable") }
        for (transfer, expected) in [("smpte2084", CGColorSpace.itur_2100_PQ), ("arib-std-b67", CGColorSpace.itur_2100_HLG)] {
            var calls = 0
            let report = try sdrFrames(transfer) {
                { src, dst, space in
                    calls += 1
                    XCTAssertEqual(space.name, expected)
                    if calls == 9 { throw CocoaError(.featureUnsupported) }
                    return try render(src, dst, space)
                }
            }
            XCTAssertEqual(calls, 9)
            XCTAssertTrue(report.contains("status 0"), report)
        }
    }

    func testAnInterlacedSourceEncodesTheSpanOfTimeItWasFed() throws {
        let url = try fixture("timeline-mpeg2-interlaced.ts", [
            "-f", "lavfi", "-i", "testsrc2=size=720x480:rate=30000/1001:duration=8",
            "-vf", "tinterlace=interleave_top,setfield=tff",
            "-c:v", "mpeg2video", "-flags", "+ildct+ilme", "-top", "1", "-b:v", "4M", "-g", "15", "-an",
        ])
        let measured = try spans(url, seconds: 5)
        XCTAssertTrue(measured.deinterlaced, "the fixture must take the bwdif path")
        XCTAssertGreaterThan(measured.frames, 60)
        // One frame of slack: bwdif holds a frame of lookahead until the flush.
        XCTAssertEqual(measured.output, measured.input, accuracy: 0.1, "deinterlaced frames must keep the input's timeline")
    }

    func testAProgressiveSourceEncodesTheSpanOfTimeItWasFed() throws {
        let url = try fixture("timeline-mpeg2-progressive.ts", [
            "-f", "lavfi", "-i", "testsrc2=size=720x480:rate=30:duration=8",
            "-c:v", "mpeg2video", "-b:v", "4M", "-g", "15", "-an",
        ])
        let measured = try spans(url, seconds: 5)
        XCTAssertFalse(measured.deinterlaced)
        XCTAssertEqual(measured.output, measured.input, accuracy: 0.1)
    }
}
