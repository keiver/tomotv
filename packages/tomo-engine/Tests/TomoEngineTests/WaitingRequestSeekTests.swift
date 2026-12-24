import Foundation
import XCTest

@testable import TomoEngine

/// Several requests wait at once: which of them may restart the pipeline at its own segment.
final class WaitingRequestSeekTests: XCTestCase {
    private var asked: [SegmentRequest] = []

    override func tearDown() {
        asked.forEach { $0.abandon() }
        asked = []
        super.tearDown()
    }

    /// A session with its tracks built and no pipeline running: `restarts` takes its place.
    private func session(tracks: [String] = [""], producing: Int) throws -> RemuxSession {
        let session = try RemuxSession(config: makeConfig(durationSeconds: 240, readAheadSegments: 20))
        session.sourceState = .ready
        session.sourceReady = true
        session.renditions = tracks.map { RemuxSession.Rendition(prefix: $0, inputStreams: [], transcoder: nil) }
        session.producingSegment = producing
        return session
    }

    /// Asks for a segment as the server does and returns once the request waits on it.
    private func ask(_ session: RemuxSession, _ n: Int, track: String = "") {
        let request = SegmentRequest()
        asked.append(request)
        DispatchQueue.global().async {
            guard case .segment(_, _, _, let provider) = session.segmentResponse(n, prefix: track) else { return }
            _ = provider(request)
        }
        let end = Date().addingTimeInterval(2)
        while Date() < end {
            session.stateLock.lock()
            let waiting = session.activeWaiters[n] != nil
            session.stateLock.unlock()
            if waiting { return }
            usleep(10_000)
        }
        XCTFail("the request for segment \(n) never waited")
    }

    /// Takes each queued seek as the pipeline does, a restart at its segment, and lists them.
    private func restarts(_ session: RemuxSession, for seconds: Double) -> [Int] {
        var taken: [Int] = []
        let end = Date().addingTimeInterval(seconds)
        while Date() < end {
            session.stateLock.lock()
            if let seek = session.pendingSeekSegment {
                session.pendingSeekSegment = nil
                if seek != session.producingSegment {
                    session.producingSegment = seek
                    taken.append(seek)
                }
            }
            session.stateLock.unlock()
            usleep(20_000)
        }
        return taken
    }

    private func finish(_ session: RemuxSession, _ n: Int, track: String = "") {
        session.stateLock.lock()
        session.renditions.first { $0.prefix == track }?.completed.insert(n)
        session.producingSegment = n + 1
        session.stateLock.unlock()
    }

    func testOpenAudioFragmentWaitsButAnEarlierMissingFragmentSeeks() throws {
        let session = try session(tracks: ["", "a0"], producing: 3)
        defer { session.stop() }
        session.stateLock.lock()
        defer { session.stateLock.unlock() }
        session.renditions[0].completed = [1, 2]
        session.renditions[1].audioSegment = 2
        XCTAssertFalse(session.seekForStrandedLocked(2, prefix: "a0", producing: 3))
        XCTAssertNil(session.activationSeekSegment)
        XCTAssertTrue(session.seekForStrandedLocked(1, prefix: "a0", producing: 3))
        XCTAssertEqual(session.activationSeekSegment, 1)
    }

    func testAJumpWhileTheTracksEarlierRequestWaitsRestartsOnce() throws {
        let session = try session(producing: 8)
        defer { session.stop() }
        ask(session, 8)
        ask(session, 11)
        XCTAssertEqual(restarts(session, for: 3.6), [11], "the request left from before the jump restarted the pipeline again")
    }

    func testAJumpBackWhileTheTracksLaterRequestWaitsRestartsOnce() throws {
        let session = try session(producing: 15)
        defer { session.stop() }
        ask(session, 15)
        ask(session, 11)
        XCTAssertEqual(restarts(session, for: 3.6), [11])
    }

    func testARequestAheadOfAnotherTracksWaitsUntilThatOneIsServed() throws {
        let session = try session(tracks: ["", "a1"], producing: 8)
        defer { session.stop() }
        ask(session, 8)
        ask(session, 12, track: "a1")
        XCTAssertEqual(restarts(session, for: 3.6), [], "the audio request took the producer from the video request below it")
        finish(session, 8)
        XCTAssertEqual(restarts(session, for: 1), [12], "with nothing lower waiting, the request ahead of the producer is a seek")
    }

    func testALowerRequestOfAnotherTrackRestartsOnceAndIsNotRestartedOver() throws {
        let session = try session(tracks: ["", "a1"], producing: 12)
        defer { session.stop() }
        ask(session, 12, track: "a1")
        ask(session, 8)
        XCTAssertEqual(restarts(session, for: 3.6), [8])
    }

    func testAWaitingRequestFarFromThePlayheadHoldsNoJumpBack() throws {
        let session = try session(tracks: ["", "a1"], producing: 3)
        defer { session.stop() }
        ask(session, 3, track: "a1")
        ask(session, 30)
        XCTAssertEqual(restarts(session, for: 1), [30])
    }

    func testARequestStandsWithinTheSeekStepOfItsTracksNewestRequest() throws {
        let session = try session(producing: 0)
        defer { session.stop() }
        session.stateLock.lock()
        defer { session.stateLock.unlock() }
        XCTAssertTrue(session.requestStandsLocked(9, prefix: ""), "a track nobody has asked yet")
        session.newestRequest[""] = 11
        XCTAssertTrue(session.requestStandsLocked(9, prefix: ""))
        XCTAssertTrue(session.requestStandsLocked(13, prefix: ""))
        XCTAssertFalse(session.requestStandsLocked(8, prefix: ""))
        XCTAssertFalse(session.requestStandsLocked(14, prefix: ""))
        XCTAssertTrue(session.requestStandsLocked(8, prefix: "a1"), "another track's requests replace nothing here")
    }

    func testOnlyTheLowestStandingRequestWaitingNearThePlayheadMaySeek() throws {
        let session = try session(tracks: ["", "a1"], producing: 0)
        defer { session.stop() }
        session.stateLock.lock()
        defer { session.stateLock.unlock() }
        session.lastRequestedSegment = 12
        session.newestRequest = ["": 10, "a1": 12]
        session.trackWaiters = ["": [10: 1], "a1": [12: 2]]
        XCTAssertTrue(session.maySeekLocked(10, prefix: ""))
        XCTAssertFalse(session.maySeekLocked(12, prefix: "a1"), "the video request waits below it")
        XCTAssertTrue(session.maySeekLocked(10, prefix: "a1"), "a request level with the lowest")

        session.newestRequest[""] = 40
        XCTAssertTrue(session.maySeekLocked(12, prefix: "a1"), "the video track left its request at 10 for segment 40")
        XCTAssertFalse(session.maySeekLocked(10, prefix: ""))

        session.newestRequest = ["": 10, "a1": 12]
        session.lastRequestedSegment = 31
        XCTAssertTrue(session.maySeekLocked(12, prefix: "a1"), "the request below is outside the read-ahead depth of the playhead")
    }
}
