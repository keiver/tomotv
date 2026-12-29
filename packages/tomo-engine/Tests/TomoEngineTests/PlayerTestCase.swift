import AVFoundation
import XCTest

@testable import TomoEngine

/// What the players and the loopback server of one test reported, kept until the test ends.
final class PlaybackLog {
    static let shared = PlaybackLog()
    private let lock = NSLock()
    private var lines: [String] = []
    private var started = Date()

    private init() {
        let center = NotificationCenter.default
        center.addObserver(forName: AVPlayerItem.newErrorLogEntryNotification, object: nil, queue: nil) { [unowned self] posted in
            guard let event = (posted.object as? AVPlayerItem)?.errorLog()?.events.last else { return }
            self.note("player error \(event.errorStatusCode) \(event.errorDomain): \(event.errorComment ?? "no comment"), \(event.uri ?? "no URI")")
        }
        center.addObserver(forName: AVPlayerItem.newAccessLogEntryNotification, object: nil, queue: nil) { [unowned self] posted in
            guard let event = (posted.object as? AVPlayerItem)?.accessLog()?.events.last else { return }
            self.note(String(format: "player access %@: indicated %.0f b/s, observed %.0f b/s, %d media requests, %lld bytes, %d stalls, startup %.2fs",
                             event.uri ?? "no URI", event.indicatedBitrate, event.observedBitrate, event.numberOfMediaRequests, event.numberOfBytesTransferred,
                             event.numberOfStalls, event.startupTime))
        }
        center.addObserver(forName: AVPlayerItem.failedToPlayToEndTimeNotification, object: nil, queue: nil) { [unowned self] posted in
            self.note("player failed to play to the end: \(String(describing: posted.userInfo?[AVPlayerItemFailedToPlayToEndTimeErrorKey]))")
        }
        center.addObserver(forName: AVPlayerItem.playbackStalledNotification, object: nil, queue: nil) { [unowned self] _ in
            self.note("player stalled")
        }
    }

    func begin() {
        lock.lock()
        lines = []
        started = Date()
        lock.unlock()
    }

    func note(_ text: String) {
        lock.lock()
        lines.append(String(format: "%8.2fs %@", Date().timeIntervalSince(started), text))
        lock.unlock()
    }

    func write(for test: String) {
        lock.lock()
        let seen = lines
        lock.unlock()
        let body = seen.isEmpty ? "nothing: no request reached the loopback server and no player posted an event" : seen.joined(separator: "\n")
        FileHandle.standardError.write(Data("[PlaybackLog] \(test) failed. Its players and its loopback server reported:\n\(body)\n".utf8))
    }

    static func describe(_ response: LocalHTTPResponse) -> String {
        switch response {
        case .data(let body, _): return "200, \(body.count) bytes"
        case .file(let url, _): return "200, file \(url.lastPathComponent)"
        case .streamed: return "200, streamed"
        case .segment: return "200, segment"
        case .pendingLiveSubtitle: return "held for a live subtitle"
        case .notFound: return "404"
        case .gone: return "410"
        case .temporarilyUnavailable: return "503"
        case .badRequest: return "400"
        }
    }
}

/// A test that plays through AVPlayer. A failure prints what its players and its loopback server reported.
class PlayerTestCase: XCTestCase {
    override func setUp() {
        super.setUp()
        PlaybackLog.shared.begin()
    }

    override func tearDown() {
        if (testRun?.totalFailureCount ?? 0) > 0 { PlaybackLog.shared.write(for: name) }
        super.tearDown()
    }
}
