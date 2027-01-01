import XCTest

@testable import TomoEngine

/// A subtitle track read from somewhere else while the engine is not reading the file.
final class ServerCarriedSubtitleTests: XCTestCase {
    private var server: RecordingDirectoryServer!
    private var dir: URL!

    override func setUpWithError() throws {
        let fixtures = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("Fixtures")
        server = try RecordingDirectoryServer(root: fixtures)
        dir = FileManager.default.temporaryDirectory.appendingPathComponent("server-track-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    }

    override func tearDown() {
        server.stop()
        try? FileManager.default.removeItem(at: dir)
    }

    private func track(_ file: String, image: Bool = false, selected: Bool = false) -> RemuxSubtitle {
        var sub = RemuxSubtitle(index: 7, name: "English", language: "eng", vttUrl: "", localVtt: "",
                                isDefault: false, isForced: false, isImage: image, isEngineText: !image)
        sub.serverTrackUrl = "\(server.base)/\(file)?start={startTicks}&session={playSessionId}"
        sub.isSelected = selected
        return sub
    }

    private func session(_ sub: RemuxSubtitle, startAt: Double = 0, duration: Double = 30) throws -> RemuxSession {
        var config = makeConfig(durationSeconds: duration, subtitles: [sub], startOffsetSeconds: startAt)
        config.serverVideoOnly = true
        let session = try RemuxSession(config: config)
        session.gridResolved = true
        return session
    }

    private func wait(_ seconds: Double = 5, until condition: () -> Bool) -> Bool {
        let end = Date().addingTimeInterval(seconds)
        while Date() < end {
            if condition() { return true }
            usleep(20000)
        }
        return condition()
    }

    private func starts() -> [String] {
        server.requests.map { request in
            request.query.components(separatedBy: "&").first { $0.hasPrefix("start=") }.map { String($0.dropFirst(6)) } ?? ""
        }
    }

    func testATextTrackOfAServerVideoSessionServesItsCues() throws {
        let session = try session(track("text-subtitles.mkv"))
        defer { session.stop() }
        XCTAssertTrue(try XCTUnwrap(session.subtitlePlaylist(streamIndex: 7)).contains("sub7-0.vtt"))
        let body = try XCTUnwrap(session.subtitleSegment(streamIndex: 7, segment: 0))
        XCTAssertTrue(body.contains("Plain line, with a comma."), body)
        XCTAssertTrue(body.contains("00:00:01.000 --> 00:00:03.000"), body)
        XCTAssertTrue(try XCTUnwrap(session.subtitleSegment(streamIndex: 7, segment: 4)).contains("Overlap A"))
        XCTAssertEqual(server.requests.count, 1)
    }

    func testAnImageTrackOfAServerVideoSessionListsItsPictures() throws {
        let session = try session(track("pgs-track.mkv", image: true))
        defer { session.stop() }
        var images: [[String: Any]] = []
        XCTAssertTrue(wait {
            guard let data = session.subtitleCueManifest(streamIndex: 7),
                  let manifest = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let events = manifest["events"] as? [[String: Any]], events.count >= 2 else { return false }
            images = events.flatMap { $0["images"] as? [[String: Any]] ?? [] }
            return true
        })
        let file = try XCTUnwrap(images.first?["file"] as? String)
        XCTAssertNotNil(session.subtitleImageURL(file))
    }

    func testTheViewersTrackIsReadFromTheResumePointBeforeThePlayerAsks() throws {
        let session = try session(track("text-subtitles.mkv", selected: true), startAt: 20)
        defer { session.stop() }
        session.requestSubtitleActivation(track("text-subtitles.mkv", selected: true))
        XCTAssertTrue(wait { server.requests.count == 1 })
        XCTAssertEqual(starts(), ["60000000"])
    }

    func testEachReadIsItsOwnServerJob() {
        let first = RemuxSession.serverTrackUrl("http://s/v?t={startTicks}&p={playSessionId}", from: 12.5)
        let second = RemuxSession.serverTrackUrl("http://s/v?t={startTicks}&p={playSessionId}", from: 12.5)
        XCTAssertTrue(first.hasPrefix("http://s/v?t=125000000&p="))
        XCTAssertFalse(first.contains("{"))
        XCTAssertNotEqual(first, second)
    }

    /// A window left behind by a seek still waits; it must not pull the read back from the new one.
    func testAWindowLeftBehindBySeekNeverMovesTheRead() throws {
        server.latency = 3
        let sub = track("text-subtitles.mkv")
        let session = try session(sub, duration: 6000)
        defer { session.stop() }
        DispatchQueue.global().async { _ = session.subtitleSegment(streamIndex: 7, segment: 20) }
        XCTAssertTrue(wait { server.requests.count == 1 })
        DispatchQueue.global().async { _ = session.subtitleSegment(streamIndex: 7, segment: 500) }
        XCTAssertTrue(wait { server.requests.count == 2 })
        usleep(800_000)
        XCTAssertEqual(starts(), ["1080000000", "29880000000"])
    }

    func testAWindowTheRunningReadIsHeadingForOpensNoOther() throws {
        server.latency = 2
        let sub = track("text-subtitles.mkv")
        let session = try session(sub, duration: 6000)
        defer { session.stop() }
        for segment in [10, 11, 12, 8] { session.requestSubtitleActivation(sub, at: segment, from: Double(segment) * 6) }
        XCTAssertTrue(wait { server.requests.count >= 1 })
        usleep(300_000)
        XCTAssertEqual(starts(), ["480000000"])
    }

    private func fileSession(_ sub: RemuxSubtitle, state: RemuxSession.SourceState) throws -> RemuxSession {
        let session = try RemuxSession(config: makeConfig(durationSeconds: 30, subtitles: [sub]))
        session.gridResolved = true
        session.sourceState = state
        return session
    }

    func testATrackOfAFileLetGoUnderARungIsServedFromTheServer() throws {
        let session = try fileSession(track("text-subtitles.mkv"), state: .dormant)
        defer { session.stop() }
        let body = try XCTUnwrap(session.subtitleSegment(streamIndex: 7, segment: 0))
        XCTAssertTrue(body.contains("Plain line, with a comma."), body)
    }

    func testATrackTheEngineAlreadyReadAsksTheServerForNothing() throws {
        let sub = track("text-subtitles.mkv")
        let session = try fileSession(sub, state: .dormant)
        defer { session.stop() }
        let read = TextSubtitleDecoder(liveStreamIndex: 7)
        read.add(TextSubtitleCue(start: 1, end: 2, text: "From the file"))
        session.textSubtitles[7] = read
        session.sessionAnchorSeconds = 0
        session.readSpanFrom = 0
        session.readSpanUpTo = 12
        XCTAssertTrue(try XCTUnwrap(session.subtitleSegment(streamIndex: 7, segment: 0)).contains("From the file"))
        XCTAssertTrue(server.requests.isEmpty)
    }

    func testATrackOfAFileBeingReadAsksTheServerForNothing() throws {
        let sub = track("text-subtitles.mkv")
        let session = try fileSession(sub, state: .ready)
        defer { session.stop() }
        session.requestSubtitleActivation(sub)
        usleep(200_000)
        XCTAssertTrue(server.requests.isEmpty)
    }

    func testAFileBesideTheVideoIsCarriedWhileTheVideoIsRead() throws {
        var sub = track("text-subtitles.mkv")
        sub.isExternal = true
        let session = try fileSession(sub, state: .ready)
        defer { session.stop() }
        session.subtitleDecodersBuilt = true
        XCTAssertNotNil(session.subtitlePlaylist(streamIndex: 7))
        let body = try XCTUnwrap(session.subtitleSegment(streamIndex: 7, segment: 0))
        XCTAssertTrue(body.contains("Plain line, with a comma."), body)
    }

    func testAnOriginalFileIsReadAtTheTracksOwnPosition() throws {
        var sub = track("text-subtitles.mkv")
        sub.serverTrackUrl = "\(server.base)/text-subtitles.mkv"
        sub.source = SourcePosition(ordinal: 2, count: 3, codec: "subrip")
        let session = try session(sub)
        defer { session.stop() }
        let served = (0 ..< 5).compactMap { session.subtitleSegment(streamIndex: 7, segment: $0) }.joined()
        XCTAssertFalse(served.contains("Plain line, with a comma."))
        XCTAssertGreaterThan(served.components(separatedBy: " --> ").count, 1)
    }

    /// The first page is at 5.09 s on the stream's clock, which starts at 1.4 s.
    func testAnMpegTsStreamCountsFromItsFirstPicture() throws {
        let session = try session(track("teletext-carried.mpegts", image: true), duration: 6)
        defer { session.stop() }
        var first: Double?
        XCTAssertTrue(wait {
            guard let data = session.subtitleCueManifest(streamIndex: 7),
                  let manifest = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let events = manifest["events"] as? [[String: Any]] else { return false }
            first = events.first { !(($0["images"] as? [Any]) ?? []).isEmpty }?["time"] as? Double
            return first != nil
        })
        XCTAssertEqual(try XCTUnwrap(first), 3.69, accuracy: 0.05)
    }

    func testARefusedStreamIsOpenedAgain() throws {
        server.refusals["/text-subtitles.mkv"] = 1
        let session = try session(track("text-subtitles.mkv"))
        defer { session.stop() }
        let body = try XCTUnwrap(session.subtitleSegment(streamIndex: 7, segment: 0))
        XCTAssertTrue(body.contains("Plain line, with a comma."), body)
        XCTAssertEqual(server.requests.count, 2)
    }

    /// AVPlayer gives the item up when a subtitle window stays unanswered for 6 s.
    func testAWindowTheServerNeverSendsIsAnsweredInTime() throws {
        server.goSilent()
        let session = try session(track("text-subtitles.mkv"))
        defer { session.stop() }
        let asked = Date()
        let body = try XCTUnwrap(session.subtitleSegment(streamIndex: 7, segment: 0))
        XCTAssertLessThan(Date().timeIntervalSince(asked), 6)
        XCTAssertFalse(body.contains("Plain line"))
    }

    func testStoppingTheSessionEndsTheRead() throws {
        server.latency = 30
        let session = try session(track("text-subtitles.mkv"), duration: 6000)
        session.requestSubtitleActivation(track("text-subtitles.mkv"))
        XCTAssertTrue(wait { server.requests.count == 1 })
        session.stop()
        XCTAssertTrue(wait {
            session.stateLock.lock()
            defer { session.stateLock.unlock() }
            return session.serverSubtitleReads[7]?.hasThread == false
        })
    }
}
