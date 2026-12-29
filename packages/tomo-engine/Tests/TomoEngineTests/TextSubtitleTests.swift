import XCTest

import Libavcodec
import Libavformat

@testable import TomoEngine

/// Text subtitles decoded on device. ASS, SSA, SubRip and mov_text all reach
/// FFmpeg as ASS dialogue, so one converter serves every text format.
final class TextSubtitleTests: XCTestCase {

    /// H.264 plus ASS (eng), SSA v4.00 (spa) and SubRip (fra). See Tests/Fixtures/README.md.
    private var matroska: URL {
        URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Fixtures/text-subtitles.mkv")
    }

    private var mp4: URL {
        URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("Fixtures/text-subtitles.mp4")
    }

    // MARK: - Decoding out of a container

    /// Opens the fixture and harvests one subtitle stream the way the read loop does.
    private func cues(of url: URL, streamIndex: Int32) throws -> [TextSubtitleCue] {
        var input: UnsafeMutablePointer<AVFormatContext>? = nil
        XCTAssertGreaterThanOrEqual(avformat_open_input(&input, url.path, nil, nil), 0, "open \(url.lastPathComponent)")
        defer { avformat_close_input(&input) }
        XCTAssertGreaterThanOrEqual(avformat_find_stream_info(input, nil), 0)
        guard let input, let stream = input.pointee.streams[Int(streamIndex)] else {
            XCTFail("no stream \(streamIndex)")
            return []
        }
        guard let decoder = TextSubtitleDecoder(stream: stream) else {
            XCTFail("no decoder for stream \(streamIndex)")
            return []
        }

        var packet = av_packet_alloc()
        defer { av_packet_free(&packet) }
        while av_read_frame(input, packet) >= 0 {
            if packet?.pointee.stream_index == streamIndex, let packet { decoder.handle(packet: packet) }
            av_packet_unref(packet)
        }
        decoder.finish()
        return decoder.cues(from: 0, to: 1000)
    }

    func testMatroskaCarriesAssAndSsaOnTheSameCodec() throws {
        var input: UnsafeMutablePointer<AVFormatContext>? = nil
        XCTAssertGreaterThanOrEqual(avformat_open_input(&input, matroska.path, nil, nil), 0)
        defer { avformat_close_input(&input) }
        XCTAssertGreaterThanOrEqual(avformat_find_stream_info(input, nil), 0)
        guard let input else { return XCTFail("no input") }

        XCTAssertEqual(input.pointee.streams[1]?.pointee.codecpar.pointee.codec_id, AV_CODEC_ID_ASS)
        XCTAssertEqual(input.pointee.streams[2]?.pointee.codecpar.pointee.codec_id, AV_CODEC_ID_ASS)
        XCTAssertEqual(input.pointee.streams[3]?.pointee.codecpar.pointee.codec_id, AV_CODEC_ID_SUBRIP)
        // The script header the style table is read from rides in extradata.
        XCTAssertGreaterThan(input.pointee.streams[1]?.pointee.codecpar.pointee.extradata_size ?? 0, 0)
    }

    func testAssTrackDecodesEveryCueWithItsTiming() throws {
        let cues = try cues(of: matroska, streamIndex: 1)
        XCTAssertEqual(cues.count, 10)
        XCTAssertEqual(cues[0].start, 1.0, accuracy: 0.01)
        XCTAssertEqual(cues[0].end, 3.0, accuracy: 0.01)
        XCTAssertEqual(cues[0].text, "Plain line, with a comma.")
        // A comma in the text is not a field separator.
        XCTAssertTrue(cues[0].text.hasSuffix("comma."))
    }

    func testAssInlineOverridesBecomeWebVTTTags() throws {
        let cues = try cues(of: matroska, streamIndex: 1)
        XCTAssertEqual(cues[1].text, "<i>Italic</i> and <b>bold</b> and <u>under</u>")
    }

    func testAssHardLineBreakSurvives() throws {
        let cues = try cues(of: matroska, streamIndex: 1)
        XCTAssertEqual(cues[2].text, "First row\nSecond row")
    }

    /// Positioning, colour and size have no WebVTT to go to, same as the
    /// server's conversion; the style's Bold survives.
    func testAssSignKeepsTextAndStyleButLosesPositioning() throws {
        let cues = try cues(of: matroska, streamIndex: 1)
        XCTAssertEqual(cues[3].text, "<b>SHOP SIGN</b>")
    }

    func testAssStyleItalicWrapsTheWholeLine() throws {
        let cues = try cues(of: matroska, streamIndex: 1)
        XCTAssertEqual(cues[4].text, "<i>Whole line from the style</i>")
    }

    /// {\p1} switches the payload to drawing commands. libavcodec's own encoder
    /// prints those coordinates as dialogue; we do not.
    func testAssDrawingCommandsAreDropped() throws {
        let cues = try cues(of: matroska, streamIndex: 1)
        XCTAssertEqual(cues[5].text, "after the drawing")
    }

    func testAssKaraokeCollapsesToItsWords() throws {
        let cues = try cues(of: matroska, streamIndex: 1)
        XCTAssertEqual(cues[6].text, "Karaoke")
    }

    /// Escaped, unlike the server's conversion: a bare "<" opens a tag and a
    /// literal "-->" would end the cue mid-line.
    func testMarkupCharactersAreEscaped() throws {
        let cues = try cues(of: matroska, streamIndex: 1)
        XCTAssertEqual(cues[7].text, "5 &lt; 7 &amp; 8 &gt; 6")
    }

    func testOverlappingCuesBothSurvive() throws {
        let cues = try cues(of: matroska, streamIndex: 1)
        XCTAssertEqual(cues[8].text, "Overlap A")
        XCTAssertEqual(cues[9].text, "<i>Overlap B</i>")
        XCTAssertLessThan(cues[9].start, cues[8].end)
    }

    // MARK: - SSA

    func testSsaV4TrackDecodes() throws {
        let cues = try cues(of: matroska, streamIndex: 2)
        XCTAssertEqual(cues.count, 3)
        XCTAssertEqual(cues[0].text, "SSA v4 plain")
        XCTAssertEqual(cues[0].start, 2.0, accuracy: 0.01)
        XCTAssertEqual(cues[1].text, "SSA <i>italic</i> line\nwrapped")
    }

    /// SSA's [V4 Styles] columns differ from ASS's, so the table is read off
    /// each file's own Format line.
    func testSsaStyleFlagsApply() throws {
        let cues = try cues(of: matroska, streamIndex: 2)
        XCTAssertEqual(cues[2].text, "<b><i>SSA styled bold italic</i></b>")
    }

    // MARK: - SubRip and mov_text

    func testSubRipDecodes() throws {
        let cues = try cues(of: matroska, streamIndex: 3)
        XCTAssertEqual(cues.count, 2)
        XCTAssertEqual(cues[0].text, "<i>SubRip italic</i>\nsecond row")
        XCTAssertEqual(cues[0].start, 1.5, accuracy: 0.01)
        XCTAssertEqual(cues[1].text, "SubRip plain")
    }

    func testMovTextDecodes() throws {
        let cues = try cues(of: mp4, streamIndex: 1)
        XCTAssertEqual(cues.count, 2)
        XCTAssertEqual(cues[0].text, "<i>SubRip italic</i>\nsecond row")
        XCTAssertEqual(cues[1].text, "SubRip plain")
    }

    // MARK: - Harvest behaviour

    func testRereadingAStreamRecordsEachCueOnce() throws {
        var input: UnsafeMutablePointer<AVFormatContext>? = nil
        XCTAssertGreaterThanOrEqual(avformat_open_input(&input, matroska.path, nil, nil), 0)
        defer { avformat_close_input(&input) }
        XCTAssertGreaterThanOrEqual(avformat_find_stream_info(input, nil), 0)
        guard let input, let stream = input.pointee.streams[3], let decoder = TextSubtitleDecoder(stream: stream) else {
            return XCTFail("no subrip decoder")
        }

        var packet = av_packet_alloc()
        defer { av_packet_free(&packet) }
        for pass in 0 ..< 2 {
            if pass > 0 {
                XCTAssertGreaterThanOrEqual(av_seek_frame(input, -1, 0, AVSEEK_FLAG_BACKWARD), 0)
                decoder.flush()
            }
            while av_read_frame(input, packet) >= 0 {
                if packet?.pointee.stream_index == 3, let packet { decoder.handle(packet: packet) }
                av_packet_unref(packet)
            }
        }
        XCTAssertEqual(decoder.count, 2)
    }

    /// HLS wants a straddling cue in both segments.
    func testCueWindowTakesEveryOverlappingCue() throws {
        let cues = try cues(of: matroska, streamIndex: 1)
        XCTAssertEqual(cues.count, 10)

        var input: UnsafeMutablePointer<AVFormatContext>? = nil
        XCTAssertGreaterThanOrEqual(avformat_open_input(&input, matroska.path, nil, nil), 0)
        defer { avformat_close_input(&input) }
        XCTAssertGreaterThanOrEqual(avformat_find_stream_info(input, nil), 0)
        guard let input, let stream = input.pointee.streams[1], let decoder = TextSubtitleDecoder(stream: stream) else {
            return XCTFail("no ass decoder")
        }
        var packet = av_packet_alloc()
        defer { av_packet_free(&packet) }
        while av_read_frame(input, packet) >= 0 {
            if packet?.pointee.stream_index == 1, let packet { decoder.handle(packet: packet) }
            av_packet_unref(packet)
        }

        // The 25.0-28.0 cue straddles a boundary at 27s.
        XCTAssertTrue(decoder.cues(from: 24, to: 27).contains { $0.text == "Overlap A" })
        XCTAssertTrue(decoder.cues(from: 27, to: 30).contains { $0.text == "Overlap A" })
        XCTAssertFalse(decoder.cues(from: 0, to: 6).contains { $0.text == "Overlap A" })
    }

    // MARK: - Playlist and segments

    private func engineSub(_ index: Int) -> RemuxSubtitle {
        RemuxSubtitle(
            index: index, name: "Track \(index)", language: "eng", vttUrl: "", localVtt: "",
            isDefault: true, isForced: false, isImage: false, isEngineText: true)
    }

    /// One full-length segment is fetched at load, when nothing past the opening
    /// seconds is demuxed yet.
    func testEngineTextPlaylistIsCutOnTheSessionGrid() throws {
        let session = try RemuxSession(config: makeConfig(durationSeconds: 30, subtitles: [engineSub(2)]))
        defer { session.stop() }
        let playlist = try XCTUnwrap(session.subtitlePlaylist(streamIndex: 2))

        XCTAssertEqual(playlist.components(separatedBy: "sub2-").count - 1, 5)
        XCTAssertTrue(playlist.contains("sub2-0.vtt"))
        XCTAssertTrue(playlist.contains("sub2-4.vtt"))
        XCTAssertTrue(playlist.contains("#EXT-X-ENDLIST"))
        // Apple authoring req 8.2: one TARGETDURATION across the session.
        XCTAssertTrue(playlist.contains("#EXT-X-TARGETDURATION:\(session.sessionTargetDuration())"))
    }

    /// A sidecar is one body the engine serves, fetched from the server once, so its cues can move with a time offset.
    func testSidecarTrackIsServedByTheEngineAsOneBody() throws {
        let sidecar = RemuxSubtitle(
            index: 3, name: "Track 3", language: "eng", vttUrl: "http://server/3.vtt", localVtt: "",
            isDefault: false, isForced: false, isImage: false, isEngineText: false)
        let session = try RemuxSession(config: makeConfig(durationSeconds: 30, subtitles: [sidecar]))
        defer { session.stop() }
        let playlist = try XCTUnwrap(session.subtitlePlaylist(streamIndex: 3))

        XCTAssertTrue(playlist.contains("sub3.vtt"))
        XCTAssertFalse(playlist.contains("http://server/3.vtt"))
        XCTAssertFalse(playlist.contains("sub3-0.vtt"))
    }

    /// An offset set while the session runs reaches the next segment served, no new session needed.
    func testATimeOffsetSetWhileTheSessionRunsMovesTheNextSegment() throws {
        let session = try coveredSession()
        defer { session.stop() }
        XCTAssertTrue(try XCTUnwrap(session.subtitleSegment(streamIndex: 2, segment: 0)).contains("00:00:02.000 --> 00:00:04.000\nSSA v4 plain"))

        session.setSubtitleTimeOffset(streamIndex: 2, offsetMs: 1500)
        XCTAssertEqual(session.timeOffsetMs(for: 2), 1500)
        XCTAssertTrue(try XCTUnwrap(session.subtitleSegment(streamIndex: 2, segment: 0)).contains("00:00:03.500 --> 00:00:05.500\nSSA v4 plain"))

        session.setSubtitleTimeOffset(streamIndex: 2, offsetMs: 0)
        XCTAssertTrue(try XCTUnwrap(session.subtitleSegment(streamIndex: 2, segment: 0)).contains("00:00:02.000 --> 00:00:04.000\nSSA v4 plain"))
    }

    func testADeviceCopyIsServedShiftedByItsTimeOffset() throws {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("shift-\(UUID().uuidString).vtt")
        try "WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nHello\n".write(to: file, atomically: true, encoding: .utf8)
        defer { try? FileManager.default.removeItem(at: file) }
        var copy = RemuxSubtitle(
            index: 100000, name: "Kept", language: "eng", vttUrl: "", localVtt: file.absoluteString,
            isDefault: false, isForced: false, isImage: false, isEngineText: false)
        copy.timeOffsetMs = -500
        let session = try RemuxSession(config: makeConfig(durationSeconds: 30, subtitles: [copy]))
        defer { session.stop() }
        let body = try XCTUnwrap(session.localSubtitleBody(streamIndex: 100000))

        XCTAssertEqual(String(decoding: body, as: UTF8.self), "WEBVTT\n\n00:00:00.500 --> 00:00:02.500\nHello\n")
    }

    /// Jellyfin 10.11 writes an .ass sidecar's dialogue into its WebVTT with the override blocks still in (issue 111).
    func testASidecarBodyWithAssOverrideBlocksIsServedWithThemRendered() throws {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("ass-\(UUID().uuidString).vtt")
        try "WEBVTT\n\n00:00:01.000 --> 00:00:04.000 region:subtitle line:90%\n{\\fad(120,120)}Some line\n\n00:00:05.000 --> 00:00:06.000 region:subtitle line:90%\n{\\i1}Thought{\\i0} aloud\n".write(to: file, atomically: true, encoding: .utf8)
        defer { try? FileManager.default.removeItem(at: file) }
        let copy = RemuxSubtitle(
            index: 100001, name: "Kept", language: "eng", vttUrl: "", localVtt: file.absoluteString,
            isDefault: false, isForced: false, isImage: false, isEngineText: false)
        let session = try RemuxSession(config: makeConfig(durationSeconds: 30, subtitles: [copy]))
        defer { session.stop() }
        let body = try XCTUnwrap(session.localSubtitleBody(streamIndex: 100001))

        XCTAssertEqual(String(decoding: body, as: UTF8.self),
                       "WEBVTT\n\n00:00:01.000 --> 00:00:04.000 region:subtitle line:90%\nSome line\n\n00:00:05.000 --> 00:00:06.000 region:subtitle line:90%\n<i>Thought</i> aloud\n")
    }

    /// The SSA track's first cue runs 2.0 to 4.0 s; delayed 1.5 s it is written 3.5 to 5.5 s in the first segment.
    func testAnEngineTextSegmentMovesItsCuesByTheOffset() throws {
        let session = try coveredSession()
        defer { session.stop() }
        let plain = try XCTUnwrap(session.subtitleSegment(streamIndex: 2, segment: 0))
        XCTAssertTrue(plain.contains("00:00:02.000 --> 00:00:04.000\nSSA v4 plain"))

        var delayed = engineSub(2)
        delayed.timeOffsetMs = 1500
        let shifted = try RemuxSession(config: makeConfig(durationSeconds: 30, subtitles: [delayed]))
        defer { shifted.stop() }
        shifted.textSubtitles[2] = try decodedTrack()
        shifted.subtitleDecodersBuilt = true
        shifted.sessionAnchorSeconds = 0
        shifted.readSpanFrom = 0
        shifted.readSpanUpTo = 18
        let body = try XCTUnwrap(shifted.subtitleSegment(streamIndex: 2, segment: 0))
        XCTAssertTrue(body.contains("00:00:03.500 --> 00:00:05.500\nSSA v4 plain"))
        XCTAssertFalse(body.contains("00:00:02.000 --> 00:00:04.000"))
    }

    /// Identity-mapped: the engine's timeline starts at zero, where Jellyfin's
    /// MPEGTS:900000 displaced every cue by 10s.
    func testSegmentBodyIsIdentityMappedWebVTT() throws {
        let session = try coveredSession()
        defer { session.stop() }
        let body = try XCTUnwrap(session.subtitleSegment(streamIndex: 2, segment: 0))

        XCTAssertTrue(body.hasPrefix("WEBVTT\n"))
        XCTAssertTrue(body.contains("X-TIMESTAMP-MAP=MPEGTS:0,LOCAL:00:00:00.000"))
        XCTAssertTrue(body.contains(" --> "))
    }

    /// A covered window without lines carries one empty cue spanning exactly that window.
    func testAWindowWithoutCuesCarriesAnUnseenOne() throws {
        let session = try coveredSession()
        defer { session.stop() }
        var empty = 0
        for segment in 0..<session.segmentCount {
            let start = session.segmentStartSeconds(segment)
            let end = start + session.segmentDurationSeconds(segment)
            guard end <= 18 else { break }
            let body = try XCTUnwrap(session.subtitleSegment(streamIndex: 2, segment: segment))
            XCTAssertTrue(body.contains(" --> "), "segment \(segment)")
            if body.contains("<c></c>") {
                empty += 1
                XCTAssertEqual(body.components(separatedBy: " --> ").count, 2, "the unseen cue stands alone")
                XCTAssertTrue(body.hasSuffix("\n" + webVTTTimestamp(start) + " --> " + webVTTTimestamp(end) + "\n<c></c>\n"), "segment \(segment)")
            }
        }
        XCTAssertGreaterThan(empty, 0, "the fixture has no window without cues")
    }

    func testSegmentOutsideTheGridIsRefused() throws {
        let session = try RemuxSession(config: makeConfig(durationSeconds: 30, subtitles: [engineSub(2)]))
        defer { session.stop() }
        XCTAssertNil(session.subtitleSegment(streamIndex: 2, segment: 5))
        XCTAssertNil(session.subtitleSegment(streamIndex: 2, segment: -1))
        XCTAssertNil(session.subtitleSegment(streamIndex: 9, segment: 0))
    }

    // MARK: - A subtitle list swapped in while the session runs

    private func keptCopy(at file: URL, index: Int = 100000) -> RemuxSubtitle {
        RemuxSubtitle(
            index: index, name: "Kept", language: "eng", vttUrl: "", localVtt: file.absoluteString,
            isDefault: false, isForced: false, isImage: false, isEngineText: false)
    }

    func testASubtitleSwapServesTheNewCopyUnderAFreshMaster() throws {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("swap-\(UUID().uuidString).vtt")
        try "WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nHello\n".write(to: file, atomically: true, encoding: .utf8)
        defer { try? FileManager.default.removeItem(at: file) }
        let session = try RemuxSession(config: makeConfig(durationSeconds: 30))
        defer { session.stop() }
        XCTAssertFalse(session.masterPlaylist().contains("SUBTITLES=\"subs\""))

        let name = try XCTUnwrap(session.updateSubtitles([keptCopy(at: file)], resumeAt: 94.2))
        XCTAssertEqual(name, "master1.m3u8")

        guard case .data(let body, _) = session.route(name) else { return XCTFail("the fresh master name did not route") }
        let master = String(decoding: body, as: UTF8.self)
        XCTAssertTrue(master.contains("NAME=\"Kept\""))
        XCTAssertTrue(master.contains("URI=\"sub100000.m3u8\""))
        XCTAssertTrue(master.contains("SUBTITLES=\"subs\""))
        XCTAssertEqual(session.masterPlaylist(), master, "the plain master answers the same list")
        XCTAssertTrue(session.mediaPlaylist().contains("#EXT-X-START:TIME-OFFSET=94.200"))

        guard case .data(let vtt, _) = session.route("sub100000.vtt") else { return XCTFail("the copy did not route") }
        XCTAssertTrue(String(decoding: vtt, as: UTF8.self).contains("Hello"))

        XCTAssertEqual(session.updateSubtitles([keptCopy(at: file)], resumeAt: 95.9), "master2.m3u8")
    }

    func testASwapDropsAnEngineTextTrackTheSessionDoesNotServe() throws {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("swap-\(UUID().uuidString).vtt")
        try "WEBVTT\n".write(to: file, atomically: true, encoding: .utf8)
        defer { try? FileManager.default.removeItem(at: file) }
        let session = try RemuxSession(config: makeConfig(durationSeconds: 30, subtitles: [engineSub(2)]))
        defer { session.stop() }

        XCTAssertNotNil(session.updateSubtitles([engineSub(2), engineSub(4), keptCopy(at: file)], resumeAt: 0))
        XCTAssertEqual(session.sessionSubtitles().map(\.index), [2, 100000])
    }

    func testASwapIsRefusedOnALiveSession() throws {
        let session = try RemuxSession(config: makeConfig(durationSeconds: 0, isLive: true))
        defer { session.stop() }
        XCTAssertNil(session.updateSubtitles([], resumeAt: 10))
    }

    func testWebVTTTimestampFormat() {
        XCTAssertEqual(webVTTTimestamp(0), "00:00:00.000")
        XCTAssertEqual(webVTTTimestamp(1.5), "00:00:01.500")
        XCTAssertEqual(webVTTTimestamp(61.25), "00:01:01.250")
        XCTAssertEqual(webVTTTimestamp(3661.007), "01:01:01.007")
        XCTAssertEqual(webVTTTimestamp(-2), "00:00:00.000")
        XCTAssertEqual(webVTTTimestamp(59.9996), "00:01:00.000")
        XCTAssertEqual(webVTTTimestamp(3599.9996), "01:00:00.000")
    }

    /// A session whose decoder holds the fixture's cues and whose read covers the first 18s.
    private func coveredSession() throws -> RemuxSession {
        let session = try RemuxSession(config: makeConfig(durationSeconds: 30, subtitles: [engineSub(2)]))
        session.textSubtitles[2] = try decodedTrack()
        session.subtitleDecodersBuilt = true
        session.sessionAnchorSeconds = 0
        session.readSpanFrom = 0
        session.readSpanUpTo = 18
        return session
    }

    private func decodedTrack() throws -> TextSubtitleDecoder {
        var input: UnsafeMutablePointer<AVFormatContext>?
        XCTAssertGreaterThanOrEqual(avformat_open_input(&input, matroska.path, nil, nil), 0)
        defer { avformat_close_input(&input) }
        XCTAssertGreaterThanOrEqual(avformat_find_stream_info(input, nil), 0)
        let context = try XCTUnwrap(input)
        let stream = try XCTUnwrap(context.pointee.streams[2])
        let decoder = try XCTUnwrap(TextSubtitleDecoder(stream: stream))
        var packet = av_packet_alloc()
        defer { av_packet_free(&packet) }
        while av_read_frame(context, packet) >= 0 {
            if packet?.pointee.stream_index == 2, let packet { decoder.handle(packet: packet) }
            av_packet_unref(packet)
        }
        return decoder
    }

    /// A window the read covered keeps its cues whatever the source is doing now.
    func testACoveredWindowAnswersCuesWithTheSourceLetGo() throws {
        let session = try coveredSession()
        defer { session.stop() }
        session.sourceState = .dormant
        let body = try XCTUnwrap(session.subtitleSegment(streamIndex: 2, segment: 0))
        XCTAssertTrue(body.contains(" --> "))
    }

    // MARK: - The source is let go or held: no read is heading for the window

    /// A window ahead of the read with the source let go used to wait the full 25s and then fail;
    /// the player gives a subtitle segment 6s before it drops the item.
    func testAWindowAheadOfAReleasedSourceIsAnsweredWithoutCuesAtOnce() throws {
        let session = try coveredSession()
        defer { session.stop() }
        session.readSpanUpTo = 6
        session.sourceState = .dormant
        let asked = Date()
        let body = try XCTUnwrap(session.subtitleSegment(streamIndex: 2, segment: 2))
        XCTAssertLessThan(Date().timeIntervalSince(asked), 1)
        XCTAssertTrue(body.hasPrefix("WEBVTT\n"))
        XCTAssertFalse(body.contains(" --> "))
        XCTAssertTrue(try XCTUnwrap(session.subtitleSegment(streamIndex: 2, segment: 0)).contains(" --> "), "the covered window keeps its cues")
    }

    func testAWindowWithNoDecoderAndTheSourceLetGoIsAnsweredWithoutCues() throws {
        let session = try RemuxSession(config: makeConfig(durationSeconds: 30, subtitles: [engineSub(2)]))
        defer { session.stop() }
        session.subtitleDecodersBuilt = false
        session.sourceState = .dormant
        let asked = Date()
        let body = try XCTUnwrap(session.subtitleSegment(streamIndex: 2, segment: 0))
        XCTAssertLessThan(Date().timeIntervalSince(asked), 1)
        XCTAssertFalse(body.contains(" --> "))
    }

    func testAWindowAheadOfAProducerHeldUnderARungIsAnsweredWithoutCues() throws {
        let session = try coveredSession()
        defer { session.stop() }
        session.readSpanUpTo = 6
        session.producerHeld = true
        let asked = Date()
        let body = try XCTUnwrap(session.subtitleSegment(streamIndex: 2, segment: 2))
        XCTAssertLessThan(Date().timeIntervalSince(asked), 1)
        XCTAssertFalse(body.contains(" --> "))
    }

    /// Once the copy is coming back the read will reach the window: the request waits for it.
    func testAWindowWaitsForTheReadOnceTheCopyIsComingBack() throws {
        let session = try coveredSession()
        defer { session.stop() }
        session.readSpanFrom = nil
        session.readSpanUpTo = 0
        session.sourceState = .warming
        DispatchQueue.global().asyncAfter(deadline: .now() + 1.2) {
            session.stateLock.lock()
            session.readSpanFrom = 0
            session.readSpanUpTo = 6
            session.stateLock.unlock()
        }
        let body = try XCTUnwrap(session.subtitleSegment(streamIndex: 2, segment: 0))
        XCTAssertTrue(body.contains(" --> "), "a window the read came back for lost its cues:\n\(body)")
    }

    private func imageSub(_ index: Int) -> RemuxSubtitle {
        RemuxSubtitle(
            index: index, name: "PGS \(index)", language: "eng", vttUrl: "", localVtt: "",
            isDefault: false, isForced: false, isImage: true, isEngineText: false)
    }

    func testServerImageReadersStartPerTrackAndOnce() throws {
        let tracks = [3, 4].map { index -> RemuxSubtitle in
            var track = imageSub(index)
            track.serverSupUrl = "http://127.0.0.1:9/\(index).sup"
            return track
        }
        let session = try RemuxSession(config: makeConfig(durationSeconds: 30, subtitles: tracks))
        defer { session.stop() }
        session.startServerImageSubtitles(only: 3)
        XCTAssertEqual(session.serverImageSubtitleTracks, [3])
        session.startServerImageSubtitles()
        session.startServerImageSubtitles()
        XCTAssertEqual(session.serverImageSubtitleTracks, [3, 4])
    }

    func testASourceRetryStartsServerImageReadersOnlyUnderAListedLadder() throws {
        var track = imageSub(3)
        track.serverSupUrl = "http://127.0.0.1:9/3.sup"
        let alone = try RemuxSession(config: makeConfig(durationSeconds: 30, subtitles: [track]))
        defer { alone.stop() }
        alone.retrySource(because: "read_frame: test")
        XCTAssertTrue(alone.serverImageSubtitleTracks.isEmpty, "the copy recovers on its own; nothing asks the server")

        let laddered = try RemuxSession(config: makeConfig(durationSeconds: 30, subtitles: [track]))
        defer { laddered.stop() }
        laddered.ladderListed = true
        laddered.retrySource(because: "read_frame: test")
        XCTAssertEqual(laddered.serverImageSubtitleTracks, [3])
    }

    func testUncoveredWindowIsNotPublishedAsAnEmptySuccessfulSubtitle() throws {
        let session = try RemuxSession(config: makeConfig(durationSeconds: 30, subtitles: [engineSub(2)]))
        defer { session.stop() }
        session.textSubtitles[2] = try decodedTrack()
        session.sessionAnchorSeconds = 0
        session.readSpanFrom = 12
        session.readSpanUpTo = 30
        session.cancelled = true
        XCTAssertNil(session.subtitleSegment(streamIndex: 2, segment: 0))
    }

    /// A session resumed at 12s whose player has moved on, with nothing read before the resume point.
    private func resumedSession() throws -> RemuxSession {
        let session = try RemuxSession(config: makeConfig(durationSeconds: 30, subtitles: [engineSub(2)]))
        session.textSubtitles[2] = try decodedTrack()
        session.subtitleDecodersBuilt = true
        session.sessionAnchorSeconds = 0
        session.readSpanFrom = 12
        session.readSpanUpTo = 30
        session.lastRequestedSegment = 4
        session.firstMediaRequestSeen = true
        return session
    }

    /// AVPlayer asks two segments behind the playhead when the rendition changes (probed), which
    /// after a resume is a window the read never passed. Mac log: the request hung and playback stalled.
    func testWindowBehindAResumedReadIsAnsweredWithoutCues() throws {
        let session = try resumedSession()
        defer { session.stop() }
        let asked = Date()
        let body = try XCTUnwrap(session.subtitleSegment(streamIndex: 2, segment: 0))
        XCTAssertLessThan(Date().timeIntervalSince(asked), 3, "the player gives a subtitle segment 6s")
        XCTAssertTrue(body.hasPrefix("WEBVTT\n"))
        XCTAssertFalse(body.contains(" --> "))
    }

    /// A seek back asks for the picture and the cues together: the cues wait for the read the picture starts.
    func testWindowBehindTheReadWaitsForAMediaRequestReachingBack() throws {
        let session = try resumedSession()
        defer { session.stop() }
        session.activeWaiters[0] = 1
        DispatchQueue.global().asyncAfter(deadline: .now() + 1.2) {
            session.stateLock.lock()
            session.archiveReadSpanLocked()
            session.readSpanFrom = 0
            session.readSpanUpTo = 6
            session.activeWaiters[0] = nil
            session.stateLock.unlock()
        }
        let body = try XCTUnwrap(session.subtitleSegment(streamIndex: 2, segment: 0))
        XCTAssertTrue(body.contains(" --> "), "a window the read came back for lost its cues:\n\(body)")
    }

    func testWindowAheadOfAReadThatHasNotStartedIsNeverAnsweredEmpty() throws {
        let session = try resumedSession()
        defer { session.stop() }
        session.readSpanFrom = nil
        session.readSpanUpTo = 0
        DispatchQueue.global().asyncAfter(deadline: .now() + 1.2) {
            session.stateLock.lock()
            session.cancelled = true
            session.stateLock.unlock()
        }
        XCTAssertNil(session.subtitleSegment(streamIndex: 2, segment: 0))
    }

    /// A track picked mid-session: its decoder opened at a restart from 12s, after a first read already passed 0 to 30s.
    private func pickedSession() throws -> RemuxSession {
        let session = try resumedSession()
        session.readSpans = [(from: 0, upTo: 30)]
        session.subtitleSpanFloor[2] = 1
        session.readSpanFrom = 12
        session.readSpanUpTo = 12
        return session
    }

    func testAPickedTrackCountsOnlyTheReadsMadeWithItsDecoderOpen() throws {
        let session = try pickedSession()
        defer { session.stop() }
        session.stateLock.lock()
        defer { session.stateLock.unlock() }
        XCTAssertTrue(session.readCoversLocked(from: 18, to: 24), "the first read passed the window")
        XCTAssertFalse(session.readCoversLocked(from: 18, to: 24, streamIndex: 2), "the picked track's decoder was not open for that read")
        session.readSpanUpTo = 24
        XCTAssertTrue(session.readCoversLocked(from: 18, to: 24, streamIndex: 2))
        XCTAssertNil(session.readSpanLocked(containing: 6, streamIndex: 2), "the aligner gets no cues from before the decoder opened")
    }

    /// Device log: windows a first read had passed were answered at once, with no cues, right after a pick.
    func testAPickedTracksWindowWaitsForTheReadMadeWithItsDecoderOpen() throws {
        let session = try pickedSession()
        defer { session.stop() }
        DispatchQueue.global().asyncAfter(deadline: .now() + 1.2) {
            session.stateLock.lock()
            session.readSpanUpTo = 30
            session.stateLock.unlock()
        }
        let asked = Date()
        XCTAssertNotNil(session.subtitleSegment(streamIndex: 2, segment: 3))
        XCTAssertGreaterThan(Date().timeIntervalSince(asked), 1, "the window was answered before the picked track's read reached it")
    }

    func testAWindowBehindAPickedTracksRestartIsAnsweredWithoutCuesAtOnce() throws {
        let session = try pickedSession()
        defer { session.stop() }
        session.readSpanUpTo = 30
        let asked = Date()
        let body = try XCTUnwrap(session.subtitleSegment(streamIndex: 2, segment: 0))
        XCTAssertLessThan(Date().timeIntervalSince(asked), 3, "the player gives a subtitle segment 6s")
        XCTAssertFalse(body.contains(" --> "), "the picked track's decoder never read this window:\n\(body)")
    }

    func testAWindowAtThePlayheadThatAPickedTrackNeverReadIsReadAgainAndAnsweredWithCues() throws {
        let session = try pickedSession()
        defer { session.stop() }
        session.readSpanUpTo = 30
        session.lastRequestedSegment = 0
        var queued: Int?
        DispatchQueue.global().asyncAfter(deadline: .now() + 1.2) {
            session.stateLock.lock()
            queued = session.activationSeekSegment
            session.activationSeekSegment = nil
            session.archiveReadSpanLocked()
            session.readSpanFrom = 0
            session.readSpanUpTo = 6
            session.stateLock.unlock()
        }
        let body = try XCTUnwrap(session.subtitleSegment(streamIndex: 2, segment: 0))
        XCTAssertEqual(queued, 0, "no restart was queued at the window")
        XCTAssertTrue(body.contains(" --> "), "the window was answered without the picked track's cues:\n\(body)")
    }

    func testAWindowBehindThePlayheadQueuesNoRestartForAPickedTrack() throws {
        let session = try pickedSession()
        defer { session.stop() }
        session.readSpanUpTo = 30
        _ = session.subtitleSegment(streamIndex: 2, segment: 0)
        XCTAssertNil(session.activationSeekSegment)
    }

    /// The first request of a pick arrives before its decoder exists, and the restart lands past the window.
    func testAWindowAskedBeforeThePickedDecoderOpensIsAnsweredWithoutCuesOnceTheRestartPassesIt() throws {
        let session = try resumedSession()
        defer { session.stop() }
        let decoder = try XCTUnwrap(session.textSubtitles[2])
        session.textSubtitles[2] = nil
        session.readSpanFrom = 0
        session.readSpanUpTo = 30
        DispatchQueue.global().asyncAfter(deadline: .now() + 1) {
            session.stateLock.lock()
            session.textSubtitles[2] = decoder
            session.archiveReadSpanLocked()
            session.subtitleSpanFloor[2] = session.readSpans.count
            session.activationSeekSegment = nil
            session.readSpanFrom = 24
            session.readSpanUpTo = 30
            session.stateLock.unlock()
        }
        let asked = Date()
        let body = try XCTUnwrap(session.subtitleSegment(streamIndex: 2, segment: 0))
        XCTAssertLessThan(Date().timeIntervalSince(asked), 5, "the player gives a subtitle segment 6s")
        XCTAssertFalse(body.contains(" --> "), "the picked track's decoder never read this window:\n\(body)")
    }

    func testCoverageRequiresTheWholeWindowAndCanJoinAdjacentReadSpans() throws {
        let session = try RemuxSession(config: makeConfig(durationSeconds: 30))
        defer { session.stop() }
        session.readSpans = [(from: 0, upTo: 6), (from: 9, upTo: 18)]
        XCTAssertFalse(session.readCoversLocked(from: 6, to: 12))
        XCTAssertFalse(session.readCoversLocked(from: 7, to: 7))
        session.readSpanFrom = 6
        session.readSpanUpTo = 9
        XCTAssertTrue(session.readCoversLocked(from: 6, to: 12))
        XCTAssertTrue(session.readCoversLocked(from: 0, to: 18))
    }

    func testArchivedReadSpanDoesNotJoinTheUnreadGapAfterSourceReopensAtZero() throws {
        let session = try RemuxSession(config: makeConfig(durationSeconds: 120))
        defer { session.stop() }
        session.stateLock.lock()
        defer { session.stateLock.unlock() }
        session.readSpanFrom = 60
        session.readSpanUpTo = 90
        session.archiveReadSpanLocked()
        XCTAssertNil(session.readSpanFrom)
        XCTAssertEqual(session.readSpanUpTo, 0)
        session.readSpanFrom = min(session.readSpanFrom ?? 0, 0)
        session.readSpanUpTo = max(session.readSpanUpTo, 6)
        XCTAssertTrue(session.readCoversLocked(from: 0, to: 6))
        XCTAssertTrue(session.readCoversLocked(from: 60, to: 90))
        XCTAssertFalse(session.readCoversLocked(from: 6, to: 60))
        XCTAssertFalse(session.readCoversLocked(from: 0, to: 90))
    }

    func testImageSupplierUsesCoverageRatherThanLocalDecoderExistence() {
        XCTAssertTrue(RemuxSession.prefersServerImageSubtitles(localAvailable: true, localCoversWindow: false,
                                                              localCoversStart: false, serverComplete: false,
                                                              serverReadUpTo: 24, windowStart: 18))
        XCTAssertFalse(RemuxSession.prefersServerImageSubtitles(localAvailable: true, localCoversWindow: true,
                                                               localCoversStart: true, serverComplete: false,
                                                               serverReadUpTo: 12, windowStart: 18))
        XCTAssertTrue(RemuxSession.prefersServerImageSubtitles(localAvailable: true, localCoversWindow: true,
                                                              localCoversStart: true, serverComplete: true,
                                                              serverReadUpTo: 30, windowStart: 18))
        XCTAssertFalse(RemuxSession.prefersServerImageSubtitles(localAvailable: true, localCoversWindow: false,
                                                               localCoversStart: true, localReadUpTo: 4, serverComplete: false,
                                                               serverReadUpTo: 0, windowStart: 0))
        XCTAssertTrue(RemuxSession.prefersServerImageSubtitles(localAvailable: true, localCoversWindow: false,
                                                              localCoversStart: true, localReadUpTo: 4, serverComplete: false,
                                                              serverReadUpTo: 5, windowStart: 0))
    }

    func testImageRetryDelayStaysBoundedBeyondFourAttempts() {
        XCTAssertEqual(RemuxSession.serverImageRetryDelay(attempt: 1), 2)
        XCTAssertEqual(RemuxSession.serverImageRetryDelay(attempt: 5), 10)
        XCTAssertEqual(RemuxSession.serverImageRetryDelay(attempt: 1000), 30)
    }

    private func imageDecoder(session: RemuxSession, prefix: String) throws -> ImageSubtitleDecoder {
        let source = matroska.deletingLastPathComponent().appendingPathComponent("pgs-track.sup")
        var input: UnsafeMutablePointer<AVFormatContext>?
        XCTAssertGreaterThanOrEqual(avformat_open_input(&input, source.path, av_find_input_format("sup"), nil), 0)
        defer { avformat_close_input(&input) }
        let context = try XCTUnwrap(input)
        let stream = try XCTUnwrap(context.pointee.streams[0])
        return try XCTUnwrap(ImageSubtitleDecoder(stream: stream, fallbackWidth: 1920, fallbackHeight: 1080,
                                                 dir: session.dir, reportedIndex: 3, namePrefix: prefix, changes: session.imageSubtitleChanges))
    }

    private func events(of manifest: Data?) throws -> [[String: Any]] {
        let data = try XCTUnwrap(manifest)
        let payload = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        return try XCTUnwrap(payload["events"] as? [[String: Any]])
    }

    /// The fixture fed through the decoder the way the read loop feeds it, stopped as soon as a
    /// display set is on screen: the read then stops with that set still showing.
    private func imageDecoderStoppedMidSet(session: RemuxSession, prefix: String) throws -> ImageSubtitleDecoder {
        let decoder = try imageDecoder(session: session, prefix: prefix)
        try feedImageSet(decoder)
        return decoder
    }

    private func feedImageSet(_ decoder: ImageSubtitleDecoder) throws {
        let source = matroska.deletingLastPathComponent().appendingPathComponent("pgs-track.sup")
        var input: UnsafeMutablePointer<AVFormatContext>?
        XCTAssertGreaterThanOrEqual(avformat_open_input(&input, source.path, av_find_input_format("sup"), nil), 0)
        defer { avformat_close_input(&input) }
        let context = try XCTUnwrap(input)
        var packet = av_packet_alloc()
        defer { av_packet_free(&packet) }
        while av_read_frame(context, packet) >= 0 {
            if let packet { decoder.handle(packet: packet) }
            av_packet_unref(packet)
            let showing = try events(of: decoder.manifestJSON(demuxedUpTo: 0)).last
            if let images = showing?["images"] as? [Any], !images.isEmpty { break }
        }
    }

    func testImageManifestVersionsFollowChangesAndDecoderReplacement() throws {
        let session = try RemuxSession(config: makeConfig(durationSeconds: 0, isLive: true))
        defer { session.stop() }
        let decoder = try imageDecoder(session: session, prefix: "versions")
        func version(_ source: ImageSubtitleDecoder, read: Double = 10) throws -> (id: String, revision: Int) {
            let data = try XCTUnwrap(source.manifestJSON(demuxedUpTo: read))
            let manifest = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
            return (try XCTUnwrap(manifest["decoderId"] as? String), try XCTUnwrap(manifest["revision"] as? Int))
        }
        let initial = try version(decoder)
        let replacement = try imageDecoder(session: session, prefix: "replacement")
        XCTAssertNotEqual(try version(replacement).id, initial.id)
        decoder.beginLiveGeneration()
        decoder.openLiveGeneration(offset: 0, firstFrame: 5)
        decoder.recordLiveDisplay(ImageSubtitleEvent(time: 3, images: []))
        let first = try version(decoder)
        XCTAssertEqual(first.id, initial.id)
        XCTAssertGreaterThan(first.revision, initial.revision)
        decoder.recordLiveDisplay(ImageSubtitleEvent(time: 2, images: []))
        XCTAssertEqual(try version(decoder, read: 11).revision, first.revision)
        let page = ImageSubtitleImage(x: 0, y: 0, width: 492, height: 250, file: "v.png")
        decoder.recordLiveDisplay(ImageSubtitleEvent(time: 4, images: [page]))
        let visible = try version(decoder)
        XCTAssertGreaterThan(visible.revision, first.revision)
        decoder.recordLiveDisplay(ImageSubtitleEvent(time: 4, images: []))
        XCTAssertGreaterThan(try version(decoder).revision, visible.revision)
        decoder.recordLiveDisplay(ImageSubtitleEvent(time: 8, images: []))
        let beforePrune = try version(decoder)
        decoder.prune(before: 9)
        let pruned = try version(decoder)
        XCTAssertGreaterThan(pruned.revision, beforePrune.revision)
        decoder.beginLiveGeneration(at: 8)
        let cut = try version(decoder)
        XCTAssertGreaterThan(cut.revision, pruned.revision)
        decoder.finish(at: 10)
        let finished = try version(decoder)
        XCTAssertGreaterThan(finished.revision, cut.revision)
        decoder.flush(demuxedUpTo: 10)
        XCTAssertGreaterThan(try version(decoder).revision, finished.revision)
    }

    func testImageSubtitleChangesCoalesceOnlyForObservedTracks() throws {
        let session = try RemuxSession(config: makeConfig(durationSeconds: 0, isLive: true))
        defer { session.stop() }
        let decoder = try imageDecoder(session: session, prefix: "observed")
        decoder.beginLiveGeneration()
        decoder.openLiveGeneration(offset: 0, firstFrame: 0)
        let changes = session.imageSubtitleChanges
        let registered = expectation(description: "registered")
        let edited = expectation(description: "manifest changed")
        let extra = expectation(description: "no duplicate or unselected event")
        extra.isInverted = true
        var count = 0
        changes.emit = { index in
            XCTAssertEqual(index, 3)
            count += 1
            if count == 1 { registered.fulfill() }
            else if count == 2 { edited.fulfill() }
            else { extra.fulfill() }
        }
        changes.watch(3, observing: true)
        wait(for: [registered], timeout: 2)
        changes.changed(7)
        for n in 1...10 { decoder.recordLiveDisplay(ImageSubtitleEvent(time: Double(n), images: [])) }
        wait(for: [edited], timeout: 2)
        decoder.recordLiveDisplay(ImageSubtitleEvent(time: 11, images: []))
        changes.watch(3, observing: false)
        wait(for: [extra], timeout: 0.2)
    }

    func testLiveImageDecoderKeepsPacketsReceivedBeforeTheVideoAnchor() throws {
        let session = try RemuxSession(config: makeConfig(durationSeconds: 0, isLive: true))
        defer { session.stop() }
        let reference = try imageDecoderStoppedMidSet(session: session, prefix: "reference")
        let initial = try XCTUnwrap(events(of: reference.manifestJSON(demuxedUpTo: 0)).last?["time"] as? Double)
        let decoder = try imageDecoder(session: session, prefix: "opening")
        decoder.beginLiveGeneration()
        try feedImageSet(decoder)
        XCTAssertTrue(try events(of: decoder.manifestJSON(demuxedUpTo: 0)).isEmpty)
        decoder.openLiveGeneration(offset: initial, firstFrame: 0.001)
        let page = try XCTUnwrap(events(of: decoder.manifestJSON(demuxedUpTo: 1)).first)
        XCTAssertEqual(page["time"] as? Double, 0.001)
        let file = try XCTUnwrap((page["images"] as? [[String: Any]])?.first?["file"] as? String)
        decoder.recordLiveDisplay(ImageSubtitleEvent(time: initial - 1, images: []))
        let retained = try XCTUnwrap(events(of: decoder.manifestJSON(demuxedUpTo: 1)).first)
        XCTAssertEqual((retained["images"] as? [[String: Any]])?.first?["file"] as? String, file)
        XCTAssertTrue(FileManager.default.fileExists(atPath: session.dir.appendingPathComponent(file).path))
        decoder.recordLiveDisplay(ImageSubtitleEvent(time: initial, images: []))
        XCTAssertNotNil(session.subtitleImageURL(file), "the previous manifest can still request its PNG")
        let removed = expectation(description: "superseded PNG removed")
        DispatchQueue.global().asyncAfter(deadline: .now() + 6.5) {
            XCTAssertNil(session.subtitleImageURL(file))
            removed.fulfill()
        }
        wait(for: [removed], timeout: 9)
    }

    func testLiveImageOpeningUsesSourceOrderAcrossTheKeyframe() throws {
        let session = try RemuxSession(config: makeConfig(durationSeconds: 0, isLive: true))
        defer { session.stop() }
        let decoder = try imageDecoder(session: session, prefix: "order")
        func page(_ time: Double, _ file: String, expires: Double? = nil) -> ImageSubtitleEvent {
            let image = ImageSubtitleImage(x: 0, y: 0, width: 492, height: 250, file: file)
            return ImageSubtitleEvent(time: time, images: [image], expires: expires)
        }
        func files() throws -> [String] {
            try events(of: decoder.manifestJSON(demuxedUpTo: 20)).map {
                let images = try XCTUnwrap($0["images"] as? [[String: Any]])
                return images.first?["file"] as? String ?? "clear"
            }
        }
        decoder.beginLiveGeneration()
        decoder.recordLiveDisplay(page(105, "first.png"))
        decoder.recordLiveDisplay(page(112, "future.png"))
        decoder.openLiveGeneration(offset: 100, firstFrame: 10)
        decoder.recordLiveDisplay(page(104, "older.png"))
        XCTAssertEqual(try files(), ["first.png", "future.png"])
        decoder.recordLiveDisplay(page(107, "expired.png", expires: 110))
        decoder.recordLiveDisplay(page(106, "stale.png"))
        XCTAssertEqual(try files(), ["clear", "future.png"])
        decoder.recordLiveDisplay(page(109, "newer.png"))
        decoder.recordLiveDisplay(page(109, "corrected.png"))
        decoder.recordLiveDisplay(page(111, "between.png"))
        XCTAssertEqual(try files(), ["corrected.png", "between.png", "future.png"])

        // A clock reset must allow smaller source timestamps to win at the new cut.
        decoder.beginLiveGeneration(at: 12)
        decoder.recordLiveDisplay(ImageSubtitleEvent(time: 1, images: []))
        decoder.recordLiveDisplay(ImageSubtitleEvent(time: 3, images: []))
        decoder.recordLiveDisplay(page(2, "between-clears.png"))
        decoder.openLiveGeneration(offset: -8, firstFrame: 12)
        XCTAssertEqual(try files(), ["corrected.png", "between.png", "clear"])
        decoder.recordLiveDisplay(page(3.5, "next.png"))
        decoder.recordLiveDisplay(ImageSubtitleEvent(time: 3, images: []))
        XCTAssertEqual(try files(), ["corrected.png", "between.png", "next.png"])
    }

    func testLiveImagePrerollPublishesOnlyThePageActiveAtTheFirstFrame() throws {
        let session = try RemuxSession(config: makeConfig(durationSeconds: 0, isLive: true))
        defer { session.stop() }
        let decoder = try imageDecoder(session: session, prefix: "preroll")
        func snapshot() throws -> [[String: Any]] { try events(of: decoder.manifestJSON(demuxedUpTo: 20)) }
        let image = ImageSubtitleImage(x: 0, y: 10, width: 492, height: 240, file: "page.png")
        decoder.beginLiveGeneration()
        decoder.recordLiveDisplay(ImageSubtitleEvent(time: 100, images: [image], expires: 120))
        XCTAssertTrue(try snapshot().isEmpty)
        decoder.openLiveGeneration(offset: 101, firstFrame: 0.08)
        XCTAssertEqual(try snapshot().compactMap { $0["time"] as? Double }, [0.08, 19])

        decoder.beginLiveGeneration(at: 8)
        decoder.recordLiveDisplay(ImageSubtitleEvent(time: 2, images: []))
        decoder.recordLiveDisplay(ImageSubtitleEvent(time: 3, images: [image], expires: 6))
        decoder.recordLiveDisplay(ImageSubtitleEvent(time: 5, images: [image], expires: 7))
        XCTAssertEqual(try snapshot().compactMap { $0["time"] as? Double }, [0.08, 8])
        decoder.openLiveGeneration(offset: -4, firstFrame: 8)
        let visible = try snapshot()
        XCTAssertEqual(visible.compactMap { $0["time"] as? Double }, [0.08, 8, 9, 11])
        XCTAssertEqual((visible[1]["images"] as? [Any])?.count, 1)
        XCTAssertEqual((visible.last?["images"] as? [Any])?.count, 0)
    }

    func testLiveImagePrerollDoesNotResurrectAnExpiredOrClearedPage() throws {
        let session = try RemuxSession(config: makeConfig(durationSeconds: 0, isLive: true))
        defer { session.stop() }
        let decoder = try imageDecoder(session: session, prefix: "clear")
        let image = ImageSubtitleImage(x: 0, y: 10, width: 492, height: 240, file: "clear.png")
        for explicitClear in [true, false] {
            decoder.beginLiveGeneration(at: 4)
            decoder.recordLiveDisplay(ImageSubtitleEvent(time: 10, images: [image], expires: explicitClear ? nil : 12))
            if explicitClear { decoder.recordLiveDisplay(ImageSubtitleEvent(time: 11, images: [])) }
            decoder.openLiveGeneration(offset: 8, firstFrame: 4)
            let published = try events(of: decoder.manifestJSON(demuxedUpTo: 5))
            XCTAssertTrue(published.allSatisfy { ($0["images"] as? [Any])?.isEmpty == true })
        }
    }

    private func manifestEvents(_ session: RemuxSession, streamIndex: Int) throws -> [[String: Any]] {
        try events(of: session.subtitleCueManifest(streamIndex: streamIndex))
    }

    /// The set on screen when the read stops feeding the decoder ends at the read head, instead of
    /// staying up for as long as the source is held or let go.
    func testLeavingTheSourceClosesTheShowingImageSetAtTheReadPoint() throws {
        let subtitle = RemuxSubtitle(index: 3, name: "English", language: "eng", vttUrl: "", localVtt: "",
                                     isDefault: false, isForced: false, isImage: true, isEngineText: false)
        let session = try RemuxSession(config: makeConfig(durationSeconds: 90, subtitles: [subtitle]))
        defer { session.stop() }
        session.imageSubtitles[3] = try imageDecoderStoppedMidSet(session: session, prefix: "local")
        let before = try manifestEvents(session, streamIndex: 3)
        let showing = try XCTUnwrap(before.last)
        XCTAssertFalse(try XCTUnwrap(showing["images"] as? [Any]).isEmpty, "the read stopped with a set still showing")
        let readHead = try XCTUnwrap(showing["time"] as? Double) + 4
        session.readSpanUpTo = readHead

        session.closeImageSubtitlesAtReadPoint()

        let after = try manifestEvents(session, streamIndex: 3)
        XCTAssertEqual(after.count, before.count + 1)
        let closing = try XCTUnwrap(after.last)
        XCTAssertEqual(closing["time"] as? Double, readHead)
        XCTAssertTrue(try XCTUnwrap(closing["images"] as? [Any]).isEmpty)

        session.closeImageSubtitlesAtReadPoint()
        XCTAssertEqual(try manifestEvents(session, streamIndex: 3).count, after.count, "a second close adds nothing")
    }

    func testImageManifestKeepsServerCoverageUntilLocalWindowCatchesUp() throws {
        let subtitle = RemuxSubtitle(index: 3, name: "English", language: "eng", vttUrl: "", localVtt: "",
                                     isDefault: false, isForced: false, isImage: true, isEngineText: false)
        let session = try RemuxSession(config: makeConfig(durationSeconds: 90, subtitles: [subtitle]))
        defer { session.stop() }
        session.imageSubtitles[3] = try imageDecoder(session: session, prefix: "local")
        session.serverImageSubtitles[3] = try imageDecoder(session: session, prefix: "server")
        session.serverImageReadUpTo[3] = 24
        session.sessionAnchorSeconds = 0
        session.lastRequestedSegment = 3
        session.firstMediaRequestSeen = true
        session.readSpanFrom = 60
        session.readSpanUpTo = 90
        session.demuxedUpTo = 90
        session.sourceState = .warming
        let warmingData = try XCTUnwrap(session.subtitleCueManifest(streamIndex: 3))
        let warming = try XCTUnwrap(JSONSerialization.jsonObject(with: warmingData) as? [String: Any])
        XCTAssertEqual(warming["demuxedUpTo"] as? Double, 24)
        XCTAssertEqual(warming["complete"] as? Bool, false)

        session.readSpanFrom = 0
        session.readSpanUpTo = 30
        session.demuxedUpTo = 30
        session.sourceState = .ready
        let readyData = try XCTUnwrap(session.subtitleCueManifest(streamIndex: 3))
        let ready = try XCTUnwrap(JSONSerialization.jsonObject(with: readyData) as? [String: Any])
        XCTAssertEqual(ready["demuxedUpTo"] as? Double, 30)
    }

    func testUnsupportedServerImageTrackReportsFailureWithoutDiscardingCachedCoverage() throws {
        let subtitle = RemuxSubtitle(index: 3, name: "English", language: "eng", vttUrl: "", localVtt: "",
                                     isDefault: false, isForced: false, isImage: true, isEngineText: false)
        let session = try RemuxSession(config: makeConfig(durationSeconds: 30, subtitles: [subtitle]))
        defer { session.stop() }
        let decoder = try imageDecoder(session: session, prefix: "server")
        session.serverImageSubtitles[3] = decoder
        session.serverImageReadUpTo[3] = 12
        var failures: [[String: Any]] = []
        session.onFailed = { failures.append($0) }
        session.reportUnavailableServerImageSubtitle(subtitle, reason: "unsupported codec")
        session.reportUnavailableServerImageSubtitle(subtitle, reason: "unsupported codec")
        XCTAssertTrue(session.hasFailed)
        XCTAssertEqual(failures.count, 1)
        XCTAssertEqual(failures[0]["streamIndex"] as? Int, 3)
        XCTAssertTrue((failures[0]["message"] as? String)?.contains("unsupported codec") == true)
        XCTAssertTrue(session.serverImageSubtitles[3] === decoder)
        XCTAssertEqual(session.serverImageReadUpTo[3], 12)
    }
}

/// The same decoder against the real ASS and SSA the playback suite plays (T99, T100).
/// Those samples are fetched, never rehosted, so nothing here is a committed fixture.
final class RealTextSubtitleSampleTests: XCTestCase {
    private func fixture(_ title: String) throws -> URL {
        let dir = ProcessInfo.processInfo.environment["TOMO_FIXTURE_DIR"]
            ?? NSHomeDirectory() + "/Movies/development-videos"
        let url = URL(fileURLWithPath: dir).appendingPathComponent("\(title).mkv")
        guard FileManager.default.fileExists(atPath: url.path) else {
            throw XCTSkip("\(title) not built; run npm run make:test-media")
        }
        return url
    }

    private func cues(_ url: URL, nth: Int = 0) throws -> [TextSubtitleCue] {
        var input: UnsafeMutablePointer<AVFormatContext>? = nil
        XCTAssertGreaterThanOrEqual(avformat_open_input(&input, url.path, nil, nil), 0)
        defer { avformat_close_input(&input) }
        XCTAssertGreaterThanOrEqual(avformat_find_stream_info(input, nil), 0)
        guard let input else { return [] }

        var decoder: TextSubtitleDecoder? = nil
        var index: Int32 = -1
        var seen = 0
        for i in 0 ..< Int32(input.pointee.nb_streams) {
            guard let stream = input.pointee.streams[Int(i)],
                  stream.pointee.codecpar.pointee.codec_type == AVMEDIA_TYPE_SUBTITLE else { continue }
            if seen < nth {
                seen += 1
                continue
            }
            decoder = TextSubtitleDecoder(stream: stream)
            index = i
            break
        }
        guard let decoder else {
            XCTFail("no text subtitle stream in \(url.lastPathComponent)")
            return []
        }

        var packet = av_packet_alloc()
        defer { av_packet_free(&packet) }
        while av_read_frame(input, packet) >= 0 {
            if packet?.pointee.stream_index == index, let packet { decoder.handle(packet: packet) }
            av_packet_unref(packet)
        }
        return decoder.cues(from: 0, to: 100_000)
    }

    /// Its one cue is three override blocks of animation (\fade, \t, \frz, \fscx)
    /// wrapped around two words, and the font it names rides as an attachment.
    func testTypesetAssSampleKeepsItsWords() throws {
        let cues = try cues(try fixture("T99 REMUX H264 ASS real"))
        XCTAssertEqual(cues.count, 1)
        XCTAssertEqual(cues[0].text, "<b>Soft-Rotor</b>")
        XCTAssertEqual(cues[0].start, 0, accuracy: 0.01)
    }

    /// Every line of this script is styled "*Default". Matching the star as part
    /// of the name found no style at all and lost the file's bold and italic.
    func testSsaSampleResolvesStarredStyleNames() throws {
        // The Aegisub sample rides as the second subtitle track; the first is the
        // generated script the device is judged against.
        let cues = try cues(try fixture("T100 REMUX H264 SSA real"), nth: 1)
        XCTAssertEqual(cues.count, 11)
        XCTAssertEqual(cues[0].start, 2.42, accuracy: 0.01)
        // Bold off the *Default style, and the font and colour overrides gone.
        XCTAssertEqual(cues[0].text, "<b>All Japan Boys Soccer Tournament Opens!</b>")
        // Bold is the *Default style's, on every line the 60s bed covers.
        XCTAssertTrue(cues.allSatisfy { $0.text.hasPrefix("<b>") }, "a line lost its style")
        XCTAssertFalse(cues.contains { $0.text.contains("{") }, "an override block reached the cue text")
    }
}

/// Script headers straight off a converter, where the shape of the file itself
/// is the trap rather than any one tag.
final class AssHeaderTests: XCTestCase {
    private let ssaHeader = [
        "[Script Info]",
        "ScriptType: v4.00",
        "",
        "[V4 Styles]",
        "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, TertiaryColour, BackColour, Bold, Italic, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, AlphaLevel, Encoding",
        "Style: Default,Verdana,28,16777215,65535,0,0,-1,0,1,2,0,2,30,30,28,0,0",
        "",
        "[Events]",
        "Format: Marked, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    ]

    /// Swift reads CRLF as ONE Character, so splitting a CRLF script on "\n"
    /// hands back the whole header as a single line and the style table comes
    /// out empty. Aegisub writes CRLF, which is most of the ASS in the world.
    func testCrlfHeaderStillYieldsStyles() {
        let dialogue = "0,0,*Default,,0000,0000 ,0000,,Hello"
        XCTAssertEqual(AssToWebVTT(header: ssaHeader.joined(separator: "\n")).cueText(dialogue), "<b>Hello</b>")
        XCTAssertEqual(AssToWebVTT(header: ssaHeader.joined(separator: "\r\n")).cueText(dialogue), "<b>Hello</b>")
    }

    /// SSA writes a leading star for a style it did not resolve; it is not part
    /// of the name, and matching it literally lost every styled line in the
    /// Alien Nine sample.
    func testStarredStyleNameResolves() {
        let converter = AssToWebVTT(header: ssaHeader.joined(separator: "\r\n"))
        XCTAssertEqual(converter.cueText("0,0,*Default,,0,0,0,,Hello"), "<b>Hello</b>")
        XCTAssertEqual(converter.cueText("0,0,Default,,0,0,0,,Hello"), "<b>Hello</b>")
        XCTAssertEqual(converter.cueText("0,0,Missing,,0,0,0,,Hello"), "Hello")
    }

    /// A tag with no argument reverts to the style rather than switching on: the
    /// digits are what carry the value, and dropping the tag lost the revert.
    func testBareTagRevertsToTheStyle() {
        let converter = AssToWebVTT(header: ssaHeader.joined(separator: "\r\n"))
        // Default is bold in this header, so {\\b} after {\\b0} puts it back.
        XCTAssertEqual(converter.cueText("0,0,Default,,0,0,0,,{\\b0}plain{\\b}bold again"), "plain<b>bold again</b>")
        XCTAssertEqual(converter.cueText("0,0,Default,,0,0,0,,{\\i}italic from the style"), "<b>italic from the style</b>")
    }

    /// \\r goes back to the dialogue's style, \\rName to the one it names.
    func testNamedResetTakesThatStyle() {
        let header = ssaHeader.flatMap { line in
            line == "" ? ["Style: Whisper,Arial,28,16777215,65535,0,0,0,-1,1,2,0,2,30,30,28,0,0", line] : [line]
        }
        let converter = AssToWebVTT(header: header.joined(separator: "\r\n"))
        // Default is bold here, so the reset puts bold back and drops the italic.
        XCTAssertEqual(converter.cueText("0,0,Default,,0,0,0,,{\\i1}both{\\r}back to bold"), "<b><i>both</i></b><b>back to bold</b>")
        XCTAssertEqual(converter.cueText("0,0,Default,,0,0,0,,start{\\rWhisper}whispered"), "<b>start</b><i>whispered</i>")
    }

    /// An animation block is not a drawing block: \\t carries \\frz and \\fscx, and
    /// reading either as \\p would have swallowed the words after it.
    func testAnimationOverridesLeaveTheTextAlone() {
        let converter = AssToWebVTT(header: ssaHeader.joined(separator: "\r\n"))
        let dialogue = "0,0,Default,,0,0,0,,{\\fade(0,255,255,0,9500,9500,10000)}{\\t(0,9500,10,\\frz5000\\fscx1\\fscy1)}Soft-Rotor"
        XCTAssertEqual(converter.cueText(dialogue), "<b>Soft-Rotor</b>")
    }
}

/// The bytes AVPlayer actually receives: a real session over the T100 fixture,
/// asked for the same WebVTT segments the Apple TV fetches.
final class ServedSubtitleSegmentTests: XCTestCase {
    private func fixture() throws -> URL {
        let dir = ProcessInfo.processInfo.environment["TOMO_FIXTURE_DIR"] ?? NSHomeDirectory() + "/Movies/development-videos"
        let url = URL(fileURLWithPath: dir).appendingPathComponent("T100 REMUX H264 SSA real.mkv")
        guard FileManager.default.fileExists(atPath: url.path) else {
            throw XCTSkip("T100 not built; run npm run make:test-media -- --only T100")
        }
        return url
    }

    func testSegmentZeroCarriesItsCueInOutputTime() throws {
        let url = try fixture()
        let session = try RemuxSession(
            config: makeConfig(
                durationSeconds: 60.6,
                inputUrl: url.path,
                subtitles: [
                    RemuxSubtitle(
                        index: 2, name: "English", language: "eng", vttUrl: "", localVtt: "",
                        isDefault: true, isForced: false, isImage: false, isEngineText: true)
                ],
                codecs: "avc1.64001f,mp4a.40.2",
                width: 1280, height: 720, frameRate: 24
            ))
        defer { session.stop() }
        session.start()

        let body = try XCTUnwrap(session.subtitleSegment(streamIndex: 2, segment: 0))
        XCTAssertTrue(body.hasPrefix("WEBVTT\n"), "not a WebVTT segment")
        XCTAssertTrue(body.contains("X-TIMESTAMP-MAP=MPEGTS:0,LOCAL:00:00:00.000"))
        // The cue names its own second, which is what makes the picture judgeable.
        XCTAssertTrue(body.contains("00:00:02.000 --> 00:00:03.000"), "cue timing missing from:\n\(body)")
        XCTAssertTrue(body.contains("0:02 plain line"), "cue text missing from:\n\(body)")
    }

    /// The window 10.4-20.8s holds the 12 s line and the karaoke line; a segment that served early would be empty.
    func testMidFileSegmentCarriesItsCues() throws {
        let url = try fixture()
        let session = try RemuxSession(
            config: makeConfig(
                durationSeconds: 60.6,
                inputUrl: url.path,
                subtitles: [
                    RemuxSubtitle(
                        index: 2, name: "English", language: "eng", vttUrl: "", localVtt: "",
                        isDefault: true, isForced: false, isImage: false, isEngineText: true)
                ],
                codecs: "avc1.64001f,mp4a.40.2",
                width: 1280, height: 720, frameRate: 24
            ))
        defer { session.stop() }
        session.start()

        // T100's keyframes are 10.417 s apart, so 12 s falls in segment 1 (10.417-20.833 s).
        let body = try XCTUnwrap(session.subtitleSegment(streamIndex: 2, segment: 1))
        XCTAssertEqual(session.segmentStartSeconds(1), 10.417, accuracy: 0.01)
        XCTAssertTrue(body.contains("00:00:12.000 --> 00:00:13.000"), "12s cue missing from:\n\(body)")
        XCTAssertTrue(body.contains("karaoke reads as one word"), "karaoke line missing from:\n\(body)")
        XCTAssertFalse(body.contains("{"), "an override block reached the cue text:\n\(body)")
    }
}

/// The shape that lost the track on an Apple TV: the player takes the playlist
/// and asks for every segment of a short item at once, milliseconds after the
/// session opened.
final class SubtitleStartupRaceTests: XCTestCase {
    func testEverySegmentAskedForAtOnceCarriesItsCues() throws {
        let dir = ProcessInfo.processInfo.environment["TOMO_FIXTURE_DIR"] ?? NSHomeDirectory() + "/Movies/development-videos"
        let url = URL(fileURLWithPath: dir).appendingPathComponent("T100 REMUX H264 SSA real.mkv")
        guard FileManager.default.fileExists(atPath: url.path) else {
            throw XCTSkip("T100 not built; run npm run make:test-media -- --only T100")
        }

        let session = try RemuxSession(
            config: makeConfig(
                durationSeconds: 60,
                inputUrl: url.path,
                subtitles: [
                    RemuxSubtitle(
                        index: 2, name: "English", language: "eng", vttUrl: "", localVtt: "",
                        isDefault: true, isForced: false, isImage: false, isEngineText: true)
                ],
                codecs: "avc1.64001f,mp4a.40.2",
                width: 1280, height: 720, frameRate: 24
            ))
        defer { session.stop() }
        session.start()

        // No pause: the playlist and its segments are asked for immediately, in
        // parallel, which is what the HTTP server does with them.
        let playlist = try XCTUnwrap(session.subtitlePlaylist(streamIndex: 2))
        let count = playlist.components(separatedBy: ".vtt").count - 1
        // One segment per keyframe: T100 has six, 10.417 s apart.
        XCTAssertEqual(count, 6)

        // A player pulls both tracks, and it is the video demand that drives the
        // producer: asking for cues alone leaves the read head where it started.
        let bodies = (0 ..< count).map { n -> String? in
            _ = session.segmentURL(n)
            return session.subtitleSegment(streamIndex: 2, segment: n)
        }
        let cues = bodies.compactMap { $0 }.map { $0.components(separatedBy: " --> ").count - 1 }.reduce(0, +)
        XCTAssertEqual(bodies.count, count)
        // Every second slot of the fixture carries a line, so an empty answer
        // anywhere means the track was lost the way it was on the device.
        XCTAssertGreaterThan(cues, 20, "segments came back without cues: \(bodies.map { ($0 ?? "").count })")
    }
}
