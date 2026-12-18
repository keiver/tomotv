import Libavcodec
import Libavutil
import XCTest
@testable import TomoEngine

final class HdrFlattenTests: XCTestCase {
    func testPqAndHlgHevcAreFlattenedOnlyWhenTheSessionAsksFor() {
        for transfer in [AVCOL_TRC_SMPTE2084, AVCOL_TRC_ARIB_STD_B67] {
            XCTAssertTrue(VideoTranscoder.flattensHdr(transfer: transfer, codec: AV_CODEC_ID_AV1, enabled: true))
            XCTAssertTrue(VideoTranscoder.flattensHdr(transfer: transfer, codec: AV_CODEC_ID_HEVC, enabled: true))
            XCTAssertFalse(VideoTranscoder.flattensHdr(transfer: transfer, codec: AV_CODEC_ID_HEVC, enabled: false))
        }
    }

    func testSdrAndUnsupportedSourcesAreNeverFlattened() {
        XCTAssertFalse(VideoTranscoder.flattensHdr(transfer: AVCOL_TRC_BT709, codec: AV_CODEC_ID_HEVC, enabled: true))
        XCTAssertFalse(VideoTranscoder.flattensHdr(transfer: AVCOL_TRC_UNSPECIFIED, codec: AV_CODEC_ID_HEVC, enabled: true))
        XCTAssertFalse(VideoTranscoder.flattensHdr(transfer: AVCOL_TRC_SMPTE2084, codec: AV_CODEC_ID_H264, enabled: true))
    }
}
