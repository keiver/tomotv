import Network
import XCTest

@testable import TomoEngine

/// A loopback server that sends each body at a scripted rate, owed bytes on a 2ms tick.
private final class PacedServer {
    struct Script {
        var bps: Double
        var length: Int
        /// Bytes sent before the body stops arriving, the connection left open.
        var stallAfter: Int? = nil
        /// Seconds before the first byte.
        var firstByteAfter: Double = 0
        /// A range starting at or past this offset is refused with 416, as a server does past a file's end.
        var refuseRangesFrom: Int64? = nil
    }

    private let listener: NWListener
    private let queue = DispatchQueue(label: "paced-server")
    private let lock = NSLock()
    private var script: Script
    private var open: [NWConnection] = []
    private var timers: [DispatchSourceTimer] = []
    private var requestCount = 0
    private var requestedRanges: [Int64?] = []

    var requests: Int {
        lock.lock()
        defer { lock.unlock() }
        return requestCount
    }

    var ranges: [Int64?] {
        lock.lock()
        defer { lock.unlock() }
        return requestedRanges
    }

    var url: URL { URL(string: "http://127.0.0.1:\(listener.port?.rawValue ?? 0)/body")! }

    init(_ script: Script) throws {
        self.script = script
        listener = try NWListener(using: .tcp, on: .any)
        let ready = DispatchSemaphore(value: 0)
        listener.stateUpdateHandler = { if case .ready = $0 { ready.signal() } }
        listener.newConnectionHandler = { [weak self] in self?.serve($0) }
        listener.start(queue: queue)
        _ = ready.wait(timeout: .now() + 5)
    }

    func stop() {
        listener.cancel()
        lock.lock()
        timers.forEach { $0.cancel() }
        open.forEach { $0.cancel() }
        lock.unlock()
    }

    private func serve(_ connection: NWConnection) {
        lock.lock()
        open.append(connection)
        lock.unlock()
        connection.start(queue: queue)
        answer(connection)
    }

    /// One request, then the next on the same connection: a keep-alive client asks again on it.
    private func answer(_ connection: NWConnection) {
        lock.lock()
        let script = script
        lock.unlock()
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { [weak self] data, _, _, _ in
            guard let self, let data else { return }
            self.lock.lock()
            self.requestCount += 1
            self.requestedRanges.append(Self.rangeStart(of: data))
            self.lock.unlock()
            if let limit = script.refuseRangesFrom, Self.rangeStart(of: data) ?? 0 >= limit {
                connection.send(content: Data("HTTP/1.1 416 Range Not Satisfiable\r\nContent-Length: 0\r\n\r\n".utf8), completion: .contentProcessed { _ in })
                self.answer(connection)
                return
            }
            let head = Data("HTTP/1.1 200 OK\r\nContent-Length: \(script.length)\r\nContent-Type: application/octet-stream\r\n\r\n".utf8)
            connection.send(content: head, completion: .contentProcessed { _ in })
            self.queue.asyncAfter(deadline: .now() + script.firstByteAfter) { self.pace(connection, script) }
        }
    }

    /// The start of a request's `Range: bytes=N-` header, nil without one.
    private static func rangeStart(of request: Data) -> Int64? {
        guard let text = String(data: request, encoding: .utf8) else { return nil }
        for line in text.split(separator: "\r\n") where line.lowercased().hasPrefix("range: bytes=") {
            return Int64(line.dropFirst("range: bytes=".count).prefix { $0 != "-" })
        }
        return nil
    }

    private func pace(_ connection: NWConnection, _ script: Script) {
        let started = DispatchTime.now().uptimeNanoseconds
        let limit = min(script.length, script.stallAfter ?? script.length)
        var sent = 0
        let timer = DispatchSource.makeTimerSource(flags: .strict, queue: queue)
        timer.schedule(deadline: .now(), repeating: .milliseconds(2), leeway: .nanoseconds(0))
        timer.setEventHandler { [weak self] in
            let elapsed = Double(DispatchTime.now().uptimeNanoseconds - started) / 1e9
            let owed = min(limit, Int(script.bps * elapsed / 8)) - sent
            if owed > 0 {
                connection.send(content: Data(count: owed), completion: .contentProcessed { _ in })
                sent += owed
            }
            guard sent >= limit else { return }
            timer.cancel()
            if limit == script.length { self?.answer(connection) }
        }
        lock.lock()
        timers.append(timer)
        lock.unlock()
        timer.resume()
    }
}

final class RateProbeTests: XCTestCase {
    private let mbps = 1_000_000.0

    private func probe(_ server: PacedServer, budget: Double = 3, repeats: Bool = false, connections: Int = 1, beside: @escaping () -> Int64 = { 0 },
                       settled: ((RateMeter.Reading) -> Bool)? = nil, settleAfter: Double = 0) -> (RateProbe.Outcome, Double) {
        let started = Date()
        let outcome = RateProbe(request: URLRequest(url: server.url), budget: budget, firstByteWithin: 1, repeats: repeats, connections: connections, beside: beside,
                                settled: settled, settleAfter: settleAfter).run()
        return (outcome, Date().timeIntervalSince(started))
    }

    private func scripted(budget: Double = 3, repeats: Bool = false, connections: Int = 1,
                          settled: ((RateMeter.Reading) -> Bool)? = nil, settleAfter: Double = 0,
                          beside: @escaping (ScriptedRateProbe) -> Int64 = { _ in 0 },
                          deliver: @escaping (ScriptedRateProbe) -> Void) -> (RateProbe.Outcome, [URLRequest]) {
        let source = ScriptedRateProbe()
        var request = URLRequest(url: source.url)
        request.setValue("bytes=0-", forHTTPHeaderField: "Range")
        // The wall-clock timeout guards the harness; measurement time advances only with deliveries.
        let probe = RateProbe(request: request, budget: budget, firstByteWithin: 10,
                              repeats: repeats, connections: connections, beside: { beside(source) },
                              settled: settled, settleAfter: settleAfter, clock: source.clock)
        return (source.run(probe, script: deliver), source.requests)
    }

    /// Thirty acknowledged deliveries span exactly three measured seconds, regardless of host scheduling.
    private func flow(_ source: ScriptedRateProbe, rate: Double = 40_000_000, firstByteAt: Double = 0) {
        guard source.respond(), source.send(1, at: firstByteAt) else { return }
        for step in 1...30 {
            guard source.send(Int(rate / 80), at: firstByteAt + Double(step) / 10) else { return }
        }
    }

    func testAReadingTheCallerAcceptsEndsTheReadEarly() throws {
        let (outcome, _) = scripted(settled: { $0.bps >= 10 * 1_000_000 }, settleAfter: 0.3) { self.flow($0) }
        let reading = try XCTUnwrap(outcome.reading)
        XCTAssertNil(outcome.failure)
        XCTAssertEqual(reading.seconds, 0.3, accuracy: 0.000_001, "the three-second budget is not waited out")
        XCTAssertEqual(reading.bps / mbps, 40, accuracy: 0.000_001)
    }

    func testAReadingTheCallerDoesNotAcceptRunsTheWholeBudget() throws {
        let (outcome, _) = scripted(settled: { $0.bps >= 1_000 * 1_000_000 }, settleAfter: 0.3) { self.flow($0) }
        let reading = try XCTUnwrap(outcome.reading)
        XCTAssertEqual(reading.kind, .full)
        XCTAssertEqual(reading.seconds, 3)
    }

    /// Each task contributes 5 MB over the same second. All deliveries go through the real probe delegate.
    func testSeveralConnectionsReadTheirSumAsTheLink() throws {
        let (outcome, requests) = scripted(budget: 1, connections: 3) { source in
            for connection in 0..<3 { source.respond(connection) }
            guard source.send(1, at: 0),
                  source.send(5_000_000, at: 0.2, connection: 1),
                  source.send(5_000_000, at: 0.4, connection: 2) else { return }
            source.send(5_000_000, at: 1)
        }
        let reading = try XCTUnwrap(outcome.reading)
        XCTAssertNil(outcome.failure)
        XCTAssertEqual(reading.kind, .full)
        XCTAssertEqual(reading.bps / mbps, 120, accuracy: 0.000_001)
        // Only the first two 100ms windows are settled across all three transfers.
        XCTAssertEqual(outcome.samples.count, 2)
        for sample in outcome.samples { XCTAssertEqual(sample / mbps, 40, accuracy: 0.000_001) }
        XCTAssertEqual(requests.count, 3)
        XCTAssertEqual(Set(requests.compactMap { $0.value(forHTTPHeaderField: "Range") }),
                       ["bytes=0-", "bytes=8388608-", "bytes=16777216-"])
    }

    func testAConnectionRefusedPastTheFileEndIsNotTheProbeFailing() throws {
        let (outcome, requests) = scripted(connections: 3) { source in
            source.respond(1, status: 416)
            source.respond(2, status: 416)
            self.flow(source)
        }
        let reading = try XCTUnwrap(outcome.reading)
        XCTAssertNil(outcome.failure, "the first connection answers for the link")
        XCTAssertEqual(reading.kind, .full)
        XCTAssertEqual(reading.bps / mbps, 40, accuracy: 0.000_001)
        XCTAssertEqual(requests.count, 3)
    }

    func testRefusedRangesOverHTTPLeaveThePrimaryConnectionUsable() throws {
        let server = try PacedServer(.init(bps: 40 * mbps, length: 200_000_000, refuseRangesFrom: 1))
        defer { server.stop() }
        let (outcome, _) = probe(server, budget: 1.5, connections: 3)
        XCTAssertNil(outcome.failure)
        XCTAssertEqual(try XCTUnwrap(outcome.reading).kind, .full)
        XCTAssertGreaterThan(try XCTUnwrap(outcome.linkReading).bps, 0)
        XCTAssertEqual(server.requests, 3)
        XCTAssertEqual(Set(server.ranges), [nil, 8_388_608, 16_777_216], "the first request keeps the caller's headers")
    }

    func testAPacedBodyReadsItsRateOverTheWholeBudget() throws {
        for rate in [8.0, 40, 120] {
            let (outcome, _) = scripted { self.flow($0, rate: rate * self.mbps) }
            let reading = try XCTUnwrap(outcome.reading, "\(rate) Mb/s")
            XCTAssertNil(outcome.failure)
            XCTAssertEqual(reading.kind, .full, "\(rate) Mb/s")
            XCTAssertEqual(reading.bps / mbps, rate, accuracy: 0.000_001, "\(rate) Mb/s")
            XCTAssertEqual(reading.seconds, 3, "no flat stretch ends the read before its budget")
        }
    }

    func testAShortTestBodyIsAskedForAgainUntilTheBudget() throws {
        let (outcome, requests) = scripted(repeats: true) { source in
            for body in 0..<8 {
                guard source.respond(attempt: body) else { return }
                if body == 0, !source.send(1, at: 0) { return }
                for chunk in 1...2 {
                    let at = Double(body * 2 + chunk) / 5
                    guard source.send(1_000_000, at: at, attempt: body) else { return }
                }
                source.finish(attempt: body)
            }
        }
        let reading = try XCTUnwrap(outcome.reading)
        XCTAssertEqual(reading.kind, .full)
        XCTAssertEqual(reading.bps / mbps, 40, accuracy: 0.000_001)
        XCTAssertEqual(reading.seconds, 3)
        XCTAssertEqual(requests.count, 8)
    }

    func testAShortBodyWithoutRepeatsReadsShort() throws {
        let (outcome, requests) = scripted { source in
            source.respond()
            guard source.send(1, at: 0), source.send(1_000_000, at: 0.2) else { return }
            source.finish()
        }
        let reading = try XCTUnwrap(outcome.reading)
        XCTAssertEqual(reading.kind, .short)
        XCTAssertGreaterThan(reading.bps, 0)
        XCTAssertEqual(reading.seconds, 0.2)
        XCTAssertNil(outcome.linkReading)
        XCTAssertEqual(requests.count, 1)
    }

    func testTheFirstByteWaitIsNotTheLink() throws {
        let (outcome, _) = scripted { self.flow($0, firstByteAt: 7) }
        let reading = try XCTUnwrap(outcome.reading)
        XCTAssertEqual(reading.kind, .full)
        XCTAssertEqual(reading.bps / mbps, 40, accuracy: 0.000_001)
        XCTAssertEqual(reading.seconds, 3)
    }

    func testARepeatedBodyCountsTheWaitBeforeEachNextOne() throws {
        // 2 MB bodies every 0.24s: the first byte's wait is excluded, subsequent waits count.
        let (outcome, requests) = scripted(repeats: true) { source in
            for body in 0..<14 {
                guard source.respond(attempt: body) else { return }
                if body == 0, !source.send(1, at: 0.2) { return }
                guard source.send(2_000_000, at: Double(body + 1) * 0.24, attempt: body) else { return }
                source.finish(attempt: body)
            }
        }
        let reading = try XCTUnwrap(outcome.reading)
        XCTAssertEqual(requests.count, 14)
        XCTAssertEqual(reading.bps, 28_000_000 * 8 / (3.36 - 0.2), accuracy: 0.001)
    }

    func testAGapInDeliveriesLowersTheMeasuredRate() throws {
        let (outcome, _) = scripted(budget: 1.5) { source in
            source.respond()
            guard source.send(1, at: 0), source.send(1_000_000, at: 0.2) else { return }
            source.send(1_000_000, at: 1.5)
        }
        let reading = try XCTUnwrap(outcome.reading)
        XCTAssertEqual(reading.seconds, 1.5)
        XCTAssertEqual(reading.bps, 2_000_000 * 8 / 1.5, accuracy: 0.001)
    }

    func testOnlyAWindowOfDeliveryFromAnAnsweredRequestIsTheLink() {
        func outcome(_ kind: RateMeter.Kind, _ failure: LinkProbeFailure? = nil) -> RateProbe.Outcome {
            .init(reading: .init(kind: kind, bps: 640_000_000, lowBps: 0, highBps: 0, seconds: kind == .short ? 0.004 : 3), failure: failure)
        }
        XCTAssertNil(outcome(.short).linkReading, "one burst reads the last hop, not the link")
        XCTAssertNil(outcome(.full, .unavailable(404)).linkReading)
        XCTAssertNotNil(outcome(.full).linkReading)
        XCTAssertNotNil(outcome(.full, .transient(0)).linkReading, "a body cut off after a full window still read the link")
    }

    func testACancelledReadEndsAtOnceWithNoReading() throws {
        let server = try PacedServer(.init(bps: 40 * mbps, length: 200_000_000))
        defer { server.stop() }
        let probe = RateProbe(request: URLRequest(url: server.url), budget: 10, firstByteWithin: 1, repeats: true)
        DispatchQueue.global().asyncAfter(deadline: .now() + 1.5) { probe.cancel() }
        let started = Date()
        let outcome = probe.run()
        XCTAssertNil(outcome.reading, "a read that shared the link with playback is no reading of it")
        XCTAssertNil(outcome.linkReading)
        XCTAssertLessThan(Date().timeIntervalSince(started), 2.5, "the ten-second budget is not waited out")
    }

    func testNoFirstByteReadsNothing() throws {
        let server = try PacedServer(.init(bps: 40 * mbps, length: 1_000_000, stallAfter: 0))
        defer { server.stop() }
        let (outcome, elapsed) = probe(server)
        XCTAssertNil(outcome.reading)
        XCTAssertLessThan(elapsed, 2, "the first-byte wait bounds a silent server")
    }

    func testABodyThatStallsEndsAtTheBudget() throws {
        let server = try PacedServer(.init(bps: 40 * mbps, length: 200_000_000, stallAfter: 2_000_000))
        defer { server.stop() }
        let (outcome, elapsed) = probe(server, budget: 1.5)
        let reading = try XCTUnwrap(outcome.reading)
        XCTAssertLessThan(elapsed, 1.5 + 1, "a stalled body sends no chunk to stop on")
        XCTAssertEqual(reading.seconds, 1.5, accuracy: 0.1, "the silence up to the budget is read")
        XCTAssertLessThan(reading.bps / mbps, 16, "2 MB over 1.5s is about 11 Mb/s, not the 40 it arrived at")
    }

    func testBytesCarriedBesideTheProbeAreTheLinkToo() throws {
        let (outcome, _) = scripted(beside: { Int64($0.now * 40_000_000 / 8) }) { self.flow($0) }
        let reading = try XCTUnwrap(outcome.reading)
        XCTAssertEqual(reading.bps / mbps, 80, accuracy: 0.000_001)
    }
}

/// The session's one link estimate: what set it, how sure the probe was, and which readings a probe may drop.
final class LinkEstimateTests: XCTestCase {
    private let mbps = 1_000_000.0

    private func reading(_ bps: Double = 73_000_000, seconds: Double = 1.5) -> RateMeter.Reading {
        .init(kind: seconds < 1 ? .short : .full, bps: bps, lowBps: bps, highBps: bps, seconds: seconds)
    }

    func testTheEngineProbeSetsTheLinkFromItsRead() throws {
        var config = makeConfig(durationSeconds: 18, inputUrl: "https://source.test/video")
        config.httpHeaders = ["X-Source": "origin"]
        let s = try RemuxSession(config: config)
        defer { s.stop() }
        let measured = reading()
        var reports: [[String: Any]] = []
        s.onLink = { reports.append($0) }
        var runs = 0
        s.probeLink(reporting: true) { probe in
            runs += 1
            XCTAssertEqual(probe.request.url?.absoluteString, config.inputUrl)
            XCTAssertEqual(probe.request.value(forHTTPHeaderField: "X-Source"), "origin")
            XCTAssertEqual(probe.request.value(forHTTPHeaderField: "Range"), "bytes=0-")
            XCTAssertEqual(probe.connections, 1)
            XCTAssertNil(probe.settled)
            XCTAssertEqual(s.transfers.probeMark(), 1)
            XCTAssertEqual(probe.beside(), 0)
            s.transfers.note(bytes: 900_000)
            XCTAssertEqual(probe.beside(), 900_000)
            return .init(reading: measured, failure: nil)
        }
        XCTAssertEqual(runs, 1)
        XCTAssertEqual(s.transfers.probeMark(), 2)
        let link = try XCTUnwrap(s.link)
        XCTAssertEqual(link.source, .probe)
        XCTAssertEqual(link.bps, measured.bps)
        XCTAssertEqual(s.linkEwma.seconds, measured.seconds)
        XCTAssertNil(s.sourceProbeFailure)
        XCTAssertEqual(reports.count, 1)
        XCTAssertEqual(reports.first?["bps"] as? Double, measured.bps)
        XCTAssertEqual(reports.first?["source"] as? String, "probe")
    }

    func testTheStartupProbeReadsOnThePipelinesConnections() throws {
        let s = try RemuxSession(config: makeConfig(durationSeconds: 18, bandwidth: 20_000_000))
        defer { s.stop() }
        let measured = reading()
        var runs = 0
        s.probeLink { probe in
            runs += 1
            XCTAssertEqual(probe.connections, 3)
            XCTAssertEqual(probe.connections, ParallelRangeReader.defaultConnections)
            return .init(reading: measured, failure: nil)
        }
        XCTAssertEqual(runs, 1)
        XCTAssertEqual(s.wireLinkBps, measured.bps)
        XCTAssertEqual(s.link?.source, .probe)
        XCTAssertNil(s.sourceProbeFailure)
    }

    func testTheStartupProbeEndsEarlyOnALinkFarAboveTheCopy() throws {
        let s = try RemuxSession(config: makeConfig(durationSeconds: 18, bandwidth: 8_000_000))
        defer { s.stop() }
        let measured = reading(120_000_000, seconds: 0.3)
        s.probeLink { probe in
            XCTAssertEqual(probe.budget, 1.5)
            XCTAssertEqual(probe.settleAfter, 0.3)
            XCTAssertEqual(probe.settled?(self.reading(76_799_999)), false)
            XCTAssertEqual(probe.settled?(self.reading(76_800_000)), true)
            return .init(reading: measured, failure: nil)
        }
        XCTAssertEqual(s.wireLinkBps, measured.bps, "startup accepts the short reading it settled on")
        XCTAssertEqual(s.linkEwma.seconds, measured.seconds)
    }

    func testTheStartupProbeReadsItsWholeBudgetWhenTheLinkIsNotFarAboveTheCopy() throws {
        let s = try RemuxSession(config: makeConfig(durationSeconds: 18, bandwidth: 20_000_000))
        defer { s.stop() }
        let measured = reading(120_000_000)
        s.probeLink { probe in
            XCTAssertEqual(probe.budget, 1.5)
            XCTAssertEqual(probe.settled?(measured), false)
            return .init(reading: measured, failure: nil)
        }
        XCTAssertEqual(s.wireLinkBps, measured.bps)
        XCTAssertEqual(s.linkEwma.seconds, 1.5)
    }

    func testTheStartupProbeUsesTheRemainingMasterBudgetForItsFirstByte() throws {
        let s = try RemuxSession(config: makeConfig(durationSeconds: 18))
        defer { s.stop() }
        let upper = max(3, s.masterBudgetLeft() - 1.5)
        s.probeLink { probe in
            let lower = max(3, s.masterBudgetLeft() - 1.5)
            XCTAssertGreaterThanOrEqual(probe.firstByteWithin, lower)
            XCTAssertLessThanOrEqual(probe.firstByteWithin, upper)
            XCTAssertEqual(probe.request.timeoutInterval, probe.firstByteWithin + 1.5)
            return .init(reading: self.reading(), failure: nil)
        }
        XCTAssertEqual(s.wireLinkBps, 73_000_000)
        XCTAssertNil(s.sourceProbeFailure)
    }

    func testAMidSessionProbeStillGivesUpOnASlowFirstByte() throws {
        let s = try RemuxSession(config: makeConfig(durationSeconds: 18))
        defer { s.stop() }
        s.finishLinkProbe(200_000_000, reporting: false)
        s.probeLink(reporting: true) { probe in
            XCTAssertEqual(probe.firstByteWithin, 3)
            XCTAssertEqual(probe.request.timeoutInterval, 4.5)
            return .init(reading: nil, failure: nil)
        }
        XCTAssertEqual(s.wireLinkBps, 200_000_000)
        XCTAssertEqual(s.sourceProbeFailure, .transient(0))
    }

    func testAMidSessionProbeUnderAWindowLeavesTheLinkStanding() throws {
        let s = try RemuxSession(config: makeConfig(durationSeconds: 18))
        defer { s.stop() }
        s.finishLinkProbe(200_000_000, reporting: false)
        s.lastLinkProbeAt = .distantPast
        let before = Date()
        s.probeLink(reporting: true) { _ in .init(reading: self.reading(40_000_000, seconds: 0.2), failure: nil) }
        XCTAssertEqual(s.wireLinkBps, 200_000_000)
        XCTAssertEqual(s.linkEwma.seconds, 1.5, "a discarded reading adds no weight")
        XCTAssertGreaterThanOrEqual(s.lastLinkProbeAt, before, "the probe clock moves")
    }

    func testAProbeFailureReachesTheSession() throws {
        for failure in [LinkProbeFailure.authentication(401), .unavailable(404), .transient(503)] {
            let s = try RemuxSession(config: makeConfig(durationSeconds: 18))
            defer { s.stop() }
            s.probeLink { _ in .init(reading: nil, failure: failure) }
            XCTAssertEqual(s.sourceProbeFailure, failure)
            XCTAssertNil(s.wireLinkBps)
            XCTAssertTrue(s.linkProbeDone)
            XCTAssertEqual(s.transfers.probeMark(), 2)
        }
    }

    /// The default runner still uses real HTTP, with three distinct ranges and a usable result.
    func testTheStartupProbeOpensThePipelinesRangesOverHTTP() throws {
        let server = try PacedServer(.init(bps: 40 * mbps, length: 200_000_000))
        defer { server.stop() }
        let s = try RemuxSession(config: makeConfig(durationSeconds: 18, inputUrl: server.url.absoluteString, bandwidth: 20_000_000))
        defer { s.stop() }
        s.probeLink()
        XCTAssertEqual(server.requests, 3)
        XCTAssertEqual(Set(server.ranges), [0, 8_388_608, 16_777_216])
        XCTAssertEqual(s.link?.source, .probe)
        XCTAssertGreaterThan(try XCTUnwrap(s.wireLinkBps), 0)
        XCTAssertNil(s.sourceProbeFailure)
    }

    func testEachReadingNamesItsSource() throws {
        let reads = try RemuxSession(config: makeConfig(durationSeconds: 18))
        defer { reads.stop() }
        reads.noteLinkSample(bytes: 600_000, seconds: 1)
        XCTAssertNil(reads.link, "a read never sets a link the probe did not measure")
        reads.finishLinkProbe(8_000_000, reporting: false)
        reads.noteLinkSample(bytes: 600_000, seconds: 1)
        XCTAssertEqual(reads.link?.source, .reads)

        let server = try RemuxSession(config: makeConfig(durationSeconds: 18))
        defer { server.stop() }
        let now = Date()
        server.finishLinkProbe(nil, reporting: false, failure: .unavailable(404))
        server.notePlaylistTransfer(bytes: 30_000, from: now, to: now.addingTimeInterval(0.2))
        XCTAssertEqual(server.link?.source, .playlist)
        server.noteFloorSample(bytes: 600_000, from: now, to: now.addingTimeInterval(1))
        XCTAssertEqual(server.link?.source, .rungs)
    }
}

