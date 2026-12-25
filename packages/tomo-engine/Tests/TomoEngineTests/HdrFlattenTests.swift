import Libavcodec
import Libavutil
import XCTest
@testable import TomoEngine

final class HdrFlattenTests: XCTestCase {
    func testRecognizesPqAndHlgOnHevcAndAv1() {
        for transfer in [AVCOL_TRC_SMPTE2084, AVCOL_TRC_ARIB_STD_B67] {
            XCTAssertTrue(VideoTranscoder.matchesSupportedHdrInput(transfer: transfer, codec: AV_CODEC_ID_AV1))
            XCTAssertTrue(VideoTranscoder.matchesSupportedHdrInput(transfer: transfer, codec: AV_CODEC_ID_HEVC))
        }
    }

    func testExcludesSdrUnspecifiedTransferAndH264() {
        XCTAssertFalse(VideoTranscoder.matchesSupportedHdrInput(transfer: AVCOL_TRC_BT709, codec: AV_CODEC_ID_HEVC))
        XCTAssertFalse(VideoTranscoder.matchesSupportedHdrInput(transfer: AVCOL_TRC_UNSPECIFIED, codec: AV_CODEC_ID_HEVC))
        XCTAssertFalse(VideoTranscoder.matchesSupportedHdrInput(transfer: AVCOL_TRC_SMPTE2084, codec: AV_CODEC_ID_H264))
    }

    func testSdrEncoderPreferenceAndFallback() {
        typealias Encoder = VideoTranscoder.EncoderProfile
        let wanted = VideoTranscoder.SDRSettings(width: 3840, height: 2160, frameRate: 24, sourceVideoRate: 31_000_000)
        func check(main10: Bool, accepts: Encoder?, attempts: [Encoder]) {
            var tried = [Encoder]()
            let chosen = wanted.selectingEncoder(main10: main10) { settings in
                tried.append(settings.encoder)
                XCTAssertEqual(settings.width, wanted.width)
                XCTAssertEqual(settings.height, wanted.height)
                XCTAssertEqual(settings.target, wanted.target)
                guard settings.encoder == accepts else { return .rejected }
                let codecs: String
                switch settings.encoder {
                case .hevcMain10: codecs = "hvc1.2.4.L150.B0"
                case .hevcMain: codecs = "hvc1.1.6.L150.B0"
                case .h264: codecs = "avc1.640033"
                }
                return .accepted(.init(codecs: codecs, width: settings.width, height: settings.height, isBT709VideoRange: true))
            }
            XCTAssertEqual(tried, attempts)
            XCTAssertEqual(chosen?.settings.encoder, accepts)
            if accepts == .h264 { XCTAssertEqual(chosen?.configuration.codecs, "avc1.640033") }
        }
        check(main10: true, accepts: .hevcMain10, attempts: [.hevcMain10])
        check(main10: true, accepts: .hevcMain, attempts: [.hevcMain10, .hevcMain])
        check(main10: true, accepts: .h264, attempts: [.hevcMain10, .hevcMain, .h264])
        check(main10: false, accepts: .h264, attempts: [.hevcMain, .h264])
        check(main10: false, accepts: nil, attempts: [.hevcMain, .h264])
    }
}
