import XCTest
@testable import TomoEngine

final class RequestStageTests: XCTestCase {
    func testTheMediaPlaylistAndTheVideoInitAndSegmentsRaiseStages() {
        XCTAssertEqual(RemuxSession.requestStage(for: "media.m3u8"), "media_playlist_served")
        XCTAssertEqual(RemuxSession.requestStage(for: "init.mp4"), "first_media_request")
        XCTAssertEqual(RemuxSession.requestStage(for: "seg12.m4s"), "first_media_request")
    }

    func testMasterAudioIFrameAndSubtitleRequestsRaiseNone() {
        for name in ["master.m3u8", "iframes.m3u8", "if-init.mp4", "kf3.m4s", "a0.m3u8", "a0-init.mp4", "a0-seg5.m4s", "sub2.m3u8"] {
            XCTAssertNil(RemuxSession.requestStage(for: name), name)
        }
    }
}
