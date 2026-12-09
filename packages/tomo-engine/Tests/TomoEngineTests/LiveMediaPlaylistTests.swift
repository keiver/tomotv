import Foundation
import XCTest
@testable import TomoEngine

/// The media-playlist parse and the discontinuity offset: segments carry their discontinuity
/// sequence, date, key and media sequence; the offset re-stamps each discontinuity onto one
/// continuous timeline and keeps the video and audio playlists aligned on PROGRAM-DATE-TIME.
final class LiveMediaPlaylistTests: XCTestCase {
    private let base = URL(string: "https://x.example/live/media.m3u8")!

    func testParsesSegmentsWithDiscontinuityDateKeyAndSequence() {
        let text = """
        #EXTM3U
        #EXT-X-TARGETDURATION:6
        #EXT-X-MEDIA-SEQUENCE:100
        #EXT-X-DISCONTINUITY-SEQUENCE:5
        #EXT-X-KEY:METHOD=AES-128,URI="key.bin",IV=0x00000000000000000000000000000001
        #EXT-X-PROGRAM-DATE-TIME:2026-12-09T16:00:00.000Z
        #EXTINF:6.0,
        seg100.ts
        #EXT-X-DISCONTINUITY
        #EXT-X-PROGRAM-DATE-TIME:2026-12-09T16:00:06.000Z
        #EXTINF:6.0,
        seg101.ts
        """
        let playlist = LiveMediaPlaylist.parse(text, base: base)
        XCTAssertEqual(playlist.targetDuration, 6)
        XCTAssertEqual(playlist.segments.count, 2)

        let first = playlist.segments[0]
        XCTAssertEqual(first.url, "https://x.example/live/seg100.ts")
        XCTAssertEqual(first.discontinuitySequence, 5)
        XCTAssertEqual(first.mediaSequence, 100)
        XCTAssertEqual(first.key?.method, "AES-128")
        XCTAssertEqual(first.key?.uri, "https://x.example/live/key.bin") // the key URI resolves against the playlist
        XCTAssertEqual(first.key?.iv, "0x00000000000000000000000000000001")
        XCTAssertNotNil(first.programDate)

        let second = playlist.segments[1]
        XCTAssertEqual(second.url, "https://x.example/live/seg101.ts")
        XCTAssertEqual(second.discontinuitySequence, 6) // one EXT-X-DISCONTINUITY after the base
        XCTAssertEqual(second.mediaSequence, 101)
        XCTAssertEqual(second.key?.method, "AES-128") // the key carries forward
        XCTAssertEqual(second.programDate!.timeIntervalSince(first.programDate!), 6, accuracy: 0.001)
    }

    func testContinuityNormalisesTheFirstSegmentAndContinuesAcrossADiscontinuity() {
        let c = LiveContinuity()
        let t0 = Date(timeIntervalSince1970: 1_000)
        c.setAnchorIfNeeded(t0)
        let d0 = c.offset(playlist: "v", discontinuity: 100, firstPts: 90_000, lastPts: 630_000, programDate: t0)
        XCTAssertEqual(d0, -90_000) // the first segment starts the output timeline at 0
        let d1 = c.offset(playlist: "v", discontinuity: 101, firstPts: 10_000, lastPts: 550_000, programDate: t0.addingTimeInterval(6))
        XCTAssertEqual(10_000 + d1, 540_000) // the reset segment lands where the previous one ended (6 s)
    }

    func testVideoAndAudioAlignOnTheSameDate() {
        let c = LiveContinuity()
        let t0 = Date(timeIntervalSince1970: 1_000)
        c.setAnchorIfNeeded(t0)
        let video = c.offset(playlist: "v", discontinuity: 100, firstPts: 90_000, lastPts: 630_000, programDate: t0)
        let audio = c.offset(playlist: "a", discontinuity: 100, firstPts: 47_000, lastPts: 587_000, programDate: t0)
        XCTAssertEqual(90_000 + video, 0)
        XCTAssertEqual(47_000 + audio, 0) // same date, so both start together regardless of raw PTS base
    }

    func testOffsetIsMemoisedPerDiscontinuity() {
        let c = LiveContinuity()
        let t0 = Date(timeIntervalSince1970: 1_000)
        c.setAnchorIfNeeded(t0)
        let first = c.offset(playlist: "v", discontinuity: 100, firstPts: 90_000, lastPts: 360_000, programDate: t0)
        let again = c.offset(playlist: "v", discontinuity: 100, firstPts: 360_000, lastPts: 630_000, programDate: nil)
        XCTAssertEqual(first, again) // the second segment of the discontinuity keeps the offset
    }

    func testWithoutDatesADiscontinuityContinuesFromThePrevious() {
        let c = LiveContinuity()
        _ = c.offset(playlist: "v", discontinuity: 0, firstPts: 1_000, lastPts: 5_000, programDate: nil)
        let d1 = c.offset(playlist: "v", discontinuity: 1, firstPts: 200, lastPts: 4_200, programDate: nil)
        XCTAssertEqual(200 + d1, 5_000) // continues where the previous discontinuity ended
    }

    func testLoopbackMasterPointsRenditionsAtTheFeed() {
        let master = """
        #EXTM3U
        #EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="English",URI="https://pluto.example/audio.m3u8"
        #EXT-X-STREAM-INF:BANDWIDTH=2000000,AUDIO="a"
        https://pluto.example/video.m3u8

        """
        let rewritten = RemuxSession.loopbackMaster(master)
        XCTAssertTrue(rewritten.playlist.contains("URI=\"la0.m3u8\""))
        XCTAssertTrue(rewritten.playlist.contains("\nlv.m3u8"))
        XCTAssertFalse(rewritten.playlist.contains("pluto.example"))
        XCTAssertEqual(rewritten.audio.map(\.id), ["la0"]) // the master's la0 and the feed's la0 are the same rendition
        XCTAssertEqual(rewritten.audio.first?.url.absoluteString, "https://pluto.example/audio.m3u8")
    }
}
