import Foundation
import XCTest

@testable import TomoEngine

final class LiveSubtitleRecoveryTests: XCTestCase {
    /// A copied five-second segment can be much longer than the one-second live target.
    /// The follower reads both phrases before the next keyframe closes the video segment.
    func testFirstVttResponseIncludesEveryFetchedPhraseAtTheVideoCut() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        try "#EXTM3U\n#EXT-X-TARGETDURATION:5\n#EXTINF:5,\nsub.vtt\n"
            .write(to: root.appendingPathComponent("sub.m3u8"), atomically: true, encoding: .utf8)
        let text = """
        WEBVTT

        00:01:38.000 --> 00:01:40.250
        Already speaking

        00:01:40.500 --> 00:01:41.700
        First phrase

        00:01:43.400 --> 00:01:45.400
        Second phrase

        """
        try text.write(to: root.appendingPathComponent("sub.vtt"), atomically: true, encoding: .utf8)
        let origin = try RecordingDirectoryServer(root: root)
        defer { origin.stop() }
        let sub = RemuxSubtitle(index: 10000, name: "English", language: "en", vttUrl: "", localVtt: "",
                                isDefault: true, isForced: false, isImage: false, isEngineText: true)
        let session = try RemuxSession(config: makeConfig(durationSeconds: 0, subtitles: [sub], isLive: true, liveSegmentSeconds: 1))
        defer { session.stop() }
        session.liveSubtitleURIs[sub.index] = origin.base + "/sub.m3u8"
        session.textSubtitles[10000] = TextSubtitleDecoder(liveStreamIndex: 10000)
        let video = RemuxSession.Rendition(prefix: "", inputStreams: [], transcoder: nil)
        session.renditions = [video]
        session.sessionAnchorSeconds = 100
        session.recordLiveStartLocked(0, seconds: 0)
        session.followLiveSubtitles([sub], headers: [:])
        XCTAssertTrue(spinMainRunLoop(seconds: 2) {
            session.stateLock.lock()
            defer { session.stateLock.unlock() }
            return session.pendingLiveCues[10000]?.count == 3
        })
        func publish(_ n: Int) {
            session.stateLock.lock()
            defer { session.stateLock.unlock() }
            session.liveDurations[n] = 5
            session.recordLiveStartLocked(n + 1, seconds: Double(5 * (n + 1)))
            video.completed.insert(n)
        }
        func body(_ segment: Int) -> String {
            guard case .data(let data, _) = session.route("sub10000-\(segment).vtt") else {
                XCTFail("missing segment \(segment)")
                return ""
            }
            return String(decoding: data, as: UTF8.self)
        }
        publish(0)
        let first = body(0)
        XCTAssertTrue(first.contains("First phrase"), first)
        XCTAssertTrue(first.contains("Second phrase"), first)
        XCTAssertTrue(first.contains("Already speaking"), first)
        publish(1)
        // The second poll still lists only the first file. Wait for the next request
        // to know the follower has processed that unchanged playlist.
        XCTAssertTrue(spinMainRunLoop(seconds: 7) {
            origin.requests.filter { $0.path == "/sub.m3u8" }.count >= 3
        })
        guard case .pendingLiveSubtitle = session.route("sub10000-1.vtt") else {
            return XCTFail("An unchanged playlist confirmed a window it never listed")
        }
        try "WEBVTT\n\n00:01:45.400 --> 00:01:47.000\nThird phrase\n"
            .write(to: root.appendingPathComponent("next.vtt"), atomically: true, encoding: .utf8)
        try "#EXTM3U\n#EXT-X-TARGETDURATION:5\n#EXTINF:5,\nsub.vtt\n#EXTINF:5,\nnext.vtt\n"
            .write(to: root.appendingPathComponent("sub.m3u8"), atomically: true, encoding: .utf8)
        XCTAssertTrue(spinMainRunLoop(seconds: 4) {
            session.liveSubtitleBody(streamIndex: 10000, segment: 1)?.contains("Third phrase") == true
        })
        let second = body(1)
        XCTAssertTrue(second.contains("Second phrase"))
        XCTAssertTrue(second.contains("Third phrase"))
        XCTAssertEqual(origin.requests.filter { $0.path == "/sub.vtt" }.count, 1)
    }

    func testRoundedPlutoBoundaryCannotPublishThePreviousLineAsTheNextSegment() throws {
        let session = try RemuxSession(config: makeConfig(durationSeconds: 0, isLive: true))
        defer { session.stop() }
        session.textSubtitles[10000] = TextSubtitleDecoder(liveStreamIndex: 10000)
        // MLB video cuts at 49882.200533 s. The two VTT files split the same line at 49882.201 s.
        session.sessionAnchorSeconds = 49867.200533
        session.recordLiveStartLocked(0, seconds: 0)
        session.recordLiveStartLocked(3, seconds: 15)
        session.liveDurations[3] = 5
        session.placeLiveCues([TextSubtitleCue(start: 49880.168, end: 49882.201, text: "Split line")], streamIndex: 10000)
        session.recordLiveStartLocked(4, seconds: 20)
        XCTAssertNil(session.liveSubtitleBody(streamIndex: 10000, segment: 3))
        session.placeLiveCues([
            TextSubtitleCue(start: 49882.201, end: 49882.604, text: "Split line"),
            TextSubtitleCue(start: 49882.604, end: 49884.372, text: "New words"),
            TextSubtitleCue(start: 49884.372, end: 49886.875, text: "More words"),
            TextSubtitleCue(start: 49886.875, end: 49887.201, text: "Last line")
        ], streamIndex: 10000)
        let body = try XCTUnwrap(session.liveSubtitleBody(streamIndex: 10000, segment: 3))
        XCTAssertEqual(body.components(separatedBy: "-->").count - 1, 4, body)
        XCTAssertTrue(body.contains("New words") && body.contains("More words") && body.contains("Last line"))
    }

    func testAPlayerThatDropsAndRepeatsACaptionRequestIsAnsweredWithinOneSharedWait() throws {
        let sub = RemuxSubtitle(index: 10000, name: "English", language: "en", vttUrl: "", localVtt: "",
                                isDefault: true, isForced: false, isImage: false, isEngineText: true)
        let session = try RemuxSession(config: makeConfig(durationSeconds: 0, subtitles: [sub], isLive: true))
        defer { session.stop() }
        session.textSubtitles[10000] = TextSubtitleDecoder(liveStreamIndex: 10000)
        let video = RemuxSession.Rendition(prefix: "", inputStreams: [], transcoder: nil)
        session.renditions = [video]
        video.completed.formUnion([0, 1])
        session.liveSegmentStarts = [0: 0, 1: 0.0333, 2: 5]
        session.liveDurations = [0: 0.0333, 1: 4.9667]
        let server = LocalHTTPServer { session.route(String($0.drop { $0 == "/" })) }
        let base = "http://127.0.0.1:\(try server.start())"
        defer { server.stop() }

        func request(_ name: String, droppedAfter seconds: TimeInterval) throws -> Data? {
            var request = URLRequest(url: try XCTUnwrap(URL(string: "\(base)/\(name)")))
            request.timeoutInterval = seconds
            let answered = expectation(description: name)
            var body: Data?
            URLSession.shared.dataTask(with: request) { data, response, _ in
                if (response as? HTTPURLResponse)?.statusCode == 200 { body = data }
                answered.fulfill()
            }.resume()
            wait(for: [answered], timeout: seconds + 5)
            return body
        }

        XCTAssertNil(try request("sub10000-0.vtt", droppedAfter: 1.25))
        XCTAssertEqual(try request("sub10000-0.vtt", droppedAfter: 1.25), Data(session.emptySubtitleBody().utf8))

        session.liveSubtitleOutages.removeAll()
        let asked = DispatchTime.now()
        guard case .pendingLiveSubtitle(let deadline, _) = session.route("sub10000-1.vtt") else {
            return XCTFail("another segment spent this one's wait")
        }
        XCTAssertEqual(Double(deadline.uptimeNanoseconds) / 1e9, Double(asked.uptimeNanoseconds) / 1e9 + 2, accuracy: 0.1)
        session.pruneSegments(outside: 1...30)
        XCTAssertEqual(Array(session.liveSubtitleFirstAsked.keys), [1])
    }

    func testPendingVideoCutWaitsForAllOfItsSubtitleFilesAndKeepsItsDeadline() throws {
        let sub = RemuxSubtitle(index: 10000, name: "English", language: "en", vttUrl: "", localVtt: "",
                                isDefault: true, isForced: false, isImage: false, isEngineText: true)
        let session = try RemuxSession(config: makeConfig(durationSeconds: 0, subtitles: [sub], isLive: true))
        defer { session.stop() }
        session.textSubtitles[10000] = TextSubtitleDecoder(liveStreamIndex: 10000)
        let video = RemuxSession.Rendition(prefix: "", inputStreams: [], transcoder: nil)
        session.renditions = [video]
        video.completed.formUnion([0, 1, 2])
        session.sessionAnchorSeconds = 0
        session.liveSegmentStarts = [0: 0, 1: 5, 2: 10, 3: 15]
        session.liveDurations = [0: 5, 1: 5, 2: 5]
        let date = Date()
        session.liveSubtitleDates = [0: date, 1: date.addingTimeInterval(5), 2: date.addingTimeInterval(10)]
        session.placeLiveCues([TextSubtitleCue(start: 0.5, end: 2, text: "First")], streamIndex: 10000)
        session.recordLiveSubtitleCoverageLocked(10000, date: date, duration: 2)
        let start = DispatchTime.now()
        guard case .pendingLiveSubtitle(let deadline, let read) = session.route("sub10000-0.vtt") else {
            return XCTFail("partial captions were published")
        }
        session.recordLiveSubtitleCoverageLocked(10000, date: date.addingTimeInterval(4), duration: 1)
        XCTAssertNil(read(false), "a hole in the middle cannot be reported as complete")
        session.placeLiveCues([TextSubtitleCue(start: 2.5, end: 4, text: "Second")], streamIndex: 10000)
        session.recordLiveSubtitleCoverageLocked(10000, date: date.addingTimeInterval(2), duration: 2)
        let body = String(decoding: try XCTUnwrap(read(false)), as: UTF8.self)
        XCTAssertTrue(body.contains("First") && body.contains("Second"))
        XCTAssertEqual(Double(deadline.uptimeNanoseconds - start.uptimeNanoseconds) / 1e9, 2, accuracy: 0.1)

        guard case .pendingLiveSubtitle(_, let missing) = session.route("sub10000-1.vtt") else {
            return XCTFail("the next window has no known coverage")
        }
        session.liveSubtitleLastRead[10000] = .now()
        session.recordLiveSubtitleCoverageLocked(10000, date: date.addingTimeInterval(15), duration: 5)
        XCTAssertNil(missing(false))
        XCTAssertEqual(missing(true), Data(session.emptySubtitleBody().utf8))
        guard case .pendingLiveSubtitle = session.route("sub10000-2.vtt") else {
            return XCTFail("an isolated timeout discarded the next segment")
        }
    }

    func testFirstSubtitlePollStartsAsSoonAsTheVideoClockOpens() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        try "#EXTM3U\n#EXT-X-TARGETDURATION:5\n#EXTINF:5,\nsub.vtt\n"
            .write(to: root.appendingPathComponent("sub.m3u8"), atomically: true, encoding: .utf8)
        try "WEBVTT\n\n00:00:00.100 --> 00:00:01.500\nOpening\n"
            .write(to: root.appendingPathComponent("sub.vtt"), atomically: true, encoding: .utf8)
        let origin = try RecordingDirectoryServer(root: root)
        defer { origin.stop() }
        let sub = RemuxSubtitle(index: 10000, name: "English", language: "en", vttUrl: "", localVtt: "",
                                isDefault: true, isForced: false, isImage: false, isEngineText: true)
        let session = try RemuxSession(config: makeConfig(durationSeconds: 0, audioTracks: [], subtitles: [sub], isLive: true))
        defer { session.stop() }
        session.liveSubtitleURIs[sub.index] = origin.base + "/sub.m3u8"
        session.textSubtitles[10000] = TextSubtitleDecoder(liveStreamIndex: 10000)
        session.followLiveSubtitles([sub], headers: [:])
        Thread.sleep(forTimeInterval: 0.2)
        XCTAssertTrue(origin.requests.isEmpty)
        session.stateLock.lock()
        session.sessionAnchorSeconds = 0
        session.liveSegmentStarts = [0: 0, 1: 5]
        session.liveDurations = [0: 5]
        session.stateLock.unlock()
        XCTAssertTrue(spinMainRunLoop(seconds: 1) {
            session.liveSubtitleBody(streamIndex: sub.index, segment: 0)?.contains("Opening") == true
        })
    }

    func testLiveSubtitleRequestReturnsPromptlyAndRetriesFailedReadsBeforeReportingSilence() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        try "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-PROGRAM-DATE-TIME:2026-12-15T17:17:40Z\n#EXTINF:2,\nsub.vtt\n#EXTINF:2,\nsilent.vtt\n"
            .write(to: root.appendingPathComponent("sub.m3u8"), atomically: true, encoding: .utf8)
        try "not a subtitle".write(to: root.appendingPathComponent("sub.vtt"), atomically: true, encoding: .utf8)
        try "WEBVTT\n\n".write(to: root.appendingPathComponent("silent.vtt"), atomically: true, encoding: .utf8)
        let origin = try RecordingDirectoryServer(root: root)
        defer { origin.stop() }
        origin.refusals = ["/sub.vtt": 1]
        let sub = RemuxSubtitle(index: 10000, name: "English", language: "en", vttUrl: "", localVtt: "",
                                isDefault: true, isForced: false, isImage: false, isEngineText: true)
        let session = try RemuxSession(config: makeConfig(durationSeconds: 0, audioTracks: [], subtitles: [sub], isLive: true, liveSegmentSeconds: 2))
        defer { session.stop() }
        session.sessionAnchorSeconds = 0
        session.liveSubtitleURIs[sub.index] = origin.base + "/sub.m3u8"
        session.textSubtitles[10000] = TextSubtitleDecoder(liveStreamIndex: 10000)
        let video = RemuxSession.Rendition(prefix: "", inputStreams: [], transcoder: nil)
        session.renditions = [video]
        video.completed.formUnion([0, 1])
        session.liveSegmentStarts = [0: 0, 1: 2, 2: 4]
        session.liveDurations = [0: 2, 1: 2]
        let date = try XCTUnwrap(ISO8601DateFormatter().date(from: "2026-12-15T17:17:40Z"))
        session.liveSubtitleDates = [0: date, 1: date.addingTimeInterval(2)]
        let uri = "sub10000-0.vtt"
        func assertPending() {
            let start = Date()
            let response = session.route(uri)
            XCTAssertLessThan(Date().timeIntervalSince(start), 1)
            guard case .pendingLiveSubtitle = response else { return XCTFail("unread captions reported as silence") }
        }
        assertPending()
        // After the retry budget, every segment of the same outage can answer without
        // blocking playback. The follower can still recover the first cue.
        guard case .pendingLiveSubtitle(_, let finish) = session.route(uri) else { return XCTFail("expected pending captions") }
        XCTAssertNil(finish(false))
        XCTAssertEqual(finish(true), Data(session.emptySubtitleBody().utf8))
        for path in [uri, "sub10000-1.vtt"] {
            guard case .data(let data, _) = session.route(path) else { return XCTFail("outage blocked playback") }
            XCTAssertEqual(String(decoding: data, as: UTF8.self), session.emptySubtitleBody())
        }
        session.liveSubtitleOutages.removeAll()
        session.followLiveSubtitles([sub], headers: [:])
        // The first request gets a 503, the second a malformed body. Neither confirms silence.
        for attempt in 2...3 {
            XCTAssertTrue(spinMainRunLoop(seconds: 4) { origin.requests.filter { $0.path == "/sub.vtt" }.count >= attempt })
            assertPending()
            guard case .data(let body, _) = session.route("sub10000-1.vtt") else { return XCTFail("valid silent file was blocked by another file") }
            XCTAssertEqual(body, Data(session.emptySubtitleBody().utf8))
        }
        try "WEBVTT\n\n00:00:00.100 --> 00:00:01.500\nKNOWN-CUE\n\n"
            .write(to: root.appendingPathComponent("sub.vtt"), atomically: true, encoding: .utf8)
        XCTAssertTrue(spinMainRunLoop(seconds: 4) {
            guard case .data = session.route("sub10000-1.vtt"),
                  case .data(let data, _) = session.route(uri) else { return false }
            return String(decoding: data, as: UTF8.self).contains("KNOWN-CUE")
        })
        guard case .data(let data, _) = session.route("sub10000-1.vtt") else { return XCTFail("missing silent segment") }
        XCTAssertTrue(String(decoding: data, as: UTF8.self).hasPrefix("WEBVTT"))
        XCTAssertFalse(String(decoding: data, as: UTF8.self).contains("-->"))
    }

    func testReopenedMasterRenewsTheURLsOfRunningSubtitlePollersWithoutSwappingTracks() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("live-subs-renew-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let playlist = "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:0\n"
        for file in ["video-old", "video-new", "en-old", "en-new", "es-old", "es-new"] {
            try playlist.write(to: root.appendingPathComponent("\(file).m3u8"), atomically: true, encoding: .utf8)
        }
        func writeMaster(_ generation: String, languages: [String]) throws {
            let renditions = languages.map {
                "#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID=\"subs\",NAME=\"\($0)\",LANGUAGE=\"\($0)\",URI=\"\($0)-\(generation).m3u8\""
            }
            let master = (["#EXTM3U"] + renditions + ["#EXT-X-STREAM-INF:BANDWIDTH=900000,SUBTITLES=\"subs\"", "video-\(generation).m3u8", ""]).joined(separator: "\n")
            try master.write(to: root.appendingPathComponent("master.m3u8"), atomically: true, encoding: .utf8)
        }
        try writeMaster("old", languages: ["en", "es"])
        let origin = try RecordingDirectoryServer(root: root)
        defer { origin.stop() }
        let input = "\(origin.base)/master.m3u8"
        let session = try RemuxSession(config: makeConfig(durationSeconds: 0, inputUrl: input, isLive: true))
        session.loopbackBase = "http://127.0.0.1:1/session"
        defer { session.stop() }

        XCTAssertNotNil(session.trimmedLiveSource(input, headers: [:]))
        let tracks = session.liveTextTracks()
        XCTAssertEqual(tracks.map(\.language), ["en", "es"])
        session.stateLock.lock()
        session.sessionAnchorSeconds = 0
        session.stateLock.unlock()
        session.followLiveSubtitles(tracks, headers: [:])
        XCTAssertTrue(spinMainRunLoop(seconds: 5) {
            ["/en-old.m3u8", "/es-old.m3u8"].allSatisfy { path in origin.requests.contains { $0.path == path } }
        }, "the initial subtitle pollers never requested their playlists")

        // Recovery re-reads the same master, now with renewed URLs and reversed rendition order.
        try writeMaster("new", languages: ["es", "en"])
        XCTAssertNotNil(session.trimmedLiveSource(input, headers: [:]))
        session.stateLock.lock()
        let source = session.sourcePlaylist
        let uris = session.liveSubtitleURIs
        session.stateLock.unlock()
        XCTAssertTrue(source?.contains("lv.m3u8") == true) // the feed serves the video rendition under loopback
        _ = session.route("lv.m3u8") // drive the feed to read its renewed video rendition
        XCTAssertTrue(origin.requests.contains { $0.path == "/video-new.m3u8" }, "the feed kept the original video URL after recovery")
        for track in tracks {
            XCTAssertEqual(uris[track.index], "\(origin.base)/\(track.language)-new.m3u8")
        }
        XCTAssertTrue(spinMainRunLoop(seconds: 5) {
            ["/en-new.m3u8", "/es-new.m3u8"].allSatisfy { path in origin.requests.contains { $0.path == path } }
        }, "the running pollers kept using the original subtitle URLs")

        // A temporarily missing rendition must not retain its expired URL or lose its track index.
        let spanish = try XCTUnwrap(tracks.first { $0.language == "es" })
        try writeMaster("new", languages: ["en"])
        XCTAssertNotNil(session.trimmedLiveSource(input, headers: [:]))
        session.stateLock.lock()
        let missingURI = session.liveSubtitleURIs[spanish.index]
        session.stateLock.unlock()
        XCTAssertNil(missingURI)
        try writeMaster("new", languages: ["es", "en"])
        XCTAssertNotNil(session.trimmedLiveSource(input, headers: [:]))
        session.stateLock.lock()
        let restoredURI = session.liveSubtitleURIs[spanish.index]
        session.stateLock.unlock()
        XCTAssertEqual(restoredURI, "\(origin.base)/es-new.m3u8")
        XCTAssertEqual(session.liveTextTracks().map(\.language), ["en", "es"])
    }
}
