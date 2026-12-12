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

    func testASegmentWithNoDateTagIsDatedFromTheLastTagAndTheDurationsAfterIt() throws {
        let text = """
        #EXTM3U
        #EXT-X-TARGETDURATION:6
        #EXT-X-MEDIA-SEQUENCE:100
        #EXTINF:5.000,
        seg100.ts
        #EXT-X-PROGRAM-DATE-TIME:2026-12-09T16:00:00.000Z
        #EXTINF:5.000,
        seg101.ts
        #EXTINF:4.992,
        seg102.ts
        #EXTINF:5.013,
        seg103.ts
        #EXT-X-DISCONTINUITY
        #EXT-X-PROGRAM-DATE-TIME:2026-12-09T16:10:00.000Z
        #EXTINF:5.000,
        seg104.ts
        """
        let segments = LiveMediaPlaylist.parse(text, base: base).segments
        XCTAssertNil(segments[0].programDate) // before the playlist's first date tag
        let tagged = try XCTUnwrap(segments[1].programDate)
        XCTAssertEqual(try XCTUnwrap(segments[2].programDate).timeIntervalSince(tagged), 5, accuracy: 0.001)
        XCTAssertEqual(try XCTUnwrap(segments[3].programDate).timeIntervalSince(tagged), 9.992, accuracy: 0.001)
        XCTAssertEqual(try XCTUnwrap(segments[4].programDate).timeIntervalSince(tagged), 600, accuracy: 0.001) // its own tag, not the carried date
    }

    /// One read of a window: segment names in order, "|" for a discontinuity tag.
    private func read(first: Int, counter: Int? = nil, _ entries: [String]) -> LiveMediaPlaylist {
        var lines = ["#EXTM3U", "#EXT-X-TARGETDURATION:2", "#EXT-X-MEDIA-SEQUENCE:\(first)"]
        if let counter { lines.append("#EXT-X-DISCONTINUITY-SEQUENCE:\(counter)") }
        for entry in entries { lines += entry == "|" ? ["#EXT-X-DISCONTINUITY"] : ["#EXTINF:2.0,", "\(entry).ts"] }
        return LiveMediaPlaylist.parse(lines.joined(separator: "\n"), base: base)
    }

    func testASegmentKeepsItsDiscontinuityNumberWhenItsTagLeavesTheWindowUncounted() {
        let before = read(first: 10, ["show10", "|", "ad11", "ad12"])
        let after = read(first: 11, ["ad11", "ad12", "ad13"]).continuing(before)
        XCTAssertEqual(after.segments.map(\.discontinuitySequence), [1, 1, 1])
        let later = read(first: 11, ["ad11", "ad12", "ad13", "|", "show14"]).continuing(after)
        XCTAssertEqual(later.segments.map(\.discontinuitySequence), [1, 1, 1, 2])
    }

    func testAReadThatCountsItsTagsKeepsItsNumbers() {
        let before = read(first: 10, counter: 7, ["show10", "|", "ad11", "ad12"])
        let after = read(first: 11, counter: 8, ["ad11", "ad12", "|", "show13"]).continuing(before)
        XCTAssertEqual(after.segments.map(\.discontinuitySequence), [8, 8, 9])
    }

    func testASegmentTheOriginGaveAnotherNumberIsKnownByItsAddress() {
        let before = read(first: 164, counter: 1, ["ad1", "ad2", "ad3", "|", "show1", "show2"])
        let after = read(first: 165, ["|", "show1", "show2", "show3"]).continuing(before)
        XCTAssertEqual(after.segments.map(\.discontinuitySequence), [2, 2, 2])
    }

    func testASegmentTheOriginGaveAnotherAddressIsKnownByItsNumber() {
        let before = read(first: 10, counter: 3, ["show10-a", "|", "ad11-a"])
        let after = read(first: 11, ["ad11-b", "ad12-b"]).continuing(before)
        XCTAssertEqual(after.segments.map(\.discontinuitySequence), [4, 4])
    }

    func testAReadThatSharesNoSegmentOpensANewDiscontinuityNumber() {
        let before = read(first: 10, counter: 4, ["show10", "show11"])
        let after = read(first: 90, ["show90", "|", "ad91"]).continuing(before)
        XCTAssertEqual(after.segments.map(\.discontinuitySequence), [5, 6])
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

    func testTheMasterSaysWhetherTheVideoPlaylistCarriesAudio() {
        let variant = "#EXT-X-STREAM-INF:BANDWIDTH=900000,AUDIO=\"audio\"\nhttps://host.example/v.m3u8\n"
        let withUri = "#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"audio\",NAME=\"English\",URI=\"https://host.example/a.m3u8\"\n"
        let withoutUri = "#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"audio\",NAME=\"Main\"\n"
        XCTAssertFalse(RemuxSession.loopbackMaster("#EXTM3U\n" + withUri + withUri + variant).videoCarriesAudio)
        XCTAssertTrue(RemuxSession.loopbackMaster("#EXTM3U\n" + withoutUri + withUri + variant).videoCarriesAudio)
        XCTAssertTrue(RemuxSession.loopbackMaster("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=900000\nhttps://host.example/v.m3u8\n").videoCarriesAudio)
    }
}
