import XCTest

@testable import TomoEngine

/// Delivers one chunk at a time through URLSession. The next timestamp is not installed until
/// RateProbe's clock has captured this chunk's timestamp, so queued callbacks cannot race time.
final class ScriptedRateProbe {
    private static let registryLock = NSLock()
    private static var registry: [URL: ScriptedRateProbe] = [:]

    private let condition = NSCondition()
    private let worker = DispatchGroup()
    private var handlers: [Int: [ScriptedRateProtocol]] = [:]
    private var stopped: Set<ObjectIdentifier> = []
    private var closed = false
    private var timestamp = 0.0
    private var received = 0
    private var storedRequests: [URLRequest] = []
    let url = URL(string: "https://rate-probe.test/\(UUID().uuidString)")!

    var requests: [URLRequest] {
        condition.lock()
        defer { condition.unlock() }
        return storedRequests
    }

    var now: Double {
        condition.lock()
        defer { condition.unlock() }
        return timestamp
    }

    func clock() -> Double {
        condition.lock()
        defer { condition.unlock() }
        let at = timestamp
        received += 1
        condition.broadcast()
        return at
    }

    func run(_ probe: RateProbe, script: @escaping (ScriptedRateProbe) -> Void) -> RateProbe.Outcome {
        Self.registryLock.lock()
        Self.registry[url] = self
        Self.registryLock.unlock()
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [ScriptedRateProtocol.self]
        worker.enter()
        DispatchQueue.global().async {
            script(self)
            self.worker.leave()
        }
        let started = ProcessInfo.processInfo.systemUptime
        let outcome = probe.run(configuration: configuration)
        XCTAssertLessThan(ProcessInfo.processInfo.systemUptime - started, probe.firstByteWithin,
                          "scripted delivery must finish the probe before its fallback timeout")
        condition.lock()
        closed = true
        condition.broadcast()
        condition.unlock()
        XCTAssertEqual(worker.wait(timeout: .now() + 10), .success, "delivery script did not stop")
        Self.registryLock.lock()
        Self.registry[url] = nil
        Self.registryLock.unlock()
        return outcome
    }

    @discardableResult
    func respond(_ connection: Int = 0, attempt: Int = 0, status: Int = 200) -> Bool {
        guard let handler = handler(connection, attempt: attempt) else { return false }
        let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1",
                                       headerFields: ["Content-Type": "application/octet-stream"])!
        handler.client?.urlProtocol(handler, didReceive: response, cacheStoragePolicy: .notAllowed)
        return true
    }

    @discardableResult
    func send(_ bytes: Int, at time: Double, connection: Int = 0, attempt: Int = 0) -> Bool {
        guard let handler = handler(connection, attempt: attempt) else { return false }
        condition.lock()
        guard !closed, !stopped.contains(ObjectIdentifier(handler)) else {
            condition.unlock()
            return false
        }
        timestamp = time
        let before = received
        condition.unlock()
        handler.client?.urlProtocol(handler, didLoad: Data(count: bytes))
        condition.lock()
        defer { condition.unlock() }
        let deadline = Date().addingTimeInterval(10)
        while received == before, !closed, !stopped.contains(ObjectIdentifier(handler)) {
            guard condition.wait(until: deadline) else {
                XCTFail("probe did not consume a scripted chunk")
                return false
            }
        }
        return received > before
    }

    func finish(_ connection: Int = 0, attempt: Int = 0) {
        guard let handler = handler(connection, attempt: attempt) else { return }
        handler.client?.urlProtocolDidFinishLoading(handler)
    }

    private func handler(_ connection: Int, attempt: Int) -> ScriptedRateProtocol? {
        condition.lock()
        defer { condition.unlock() }
        let deadline = Date().addingTimeInterval(10)
        while (handlers[connection]?.count ?? 0) <= attempt, !closed {
            guard condition.wait(until: deadline) else {
                XCTFail("probe did not open connection \(connection), attempt \(attempt)")
                return nil
            }
        }
        return closed ? nil : handlers[connection]?[attempt]
    }

    fileprivate static func accept(_ handler: ScriptedRateProtocol) -> ScriptedRateProbe? {
        registryLock.lock()
        let fixture = handler.request.url.flatMap { registry[$0] }
        registryLock.unlock()
        guard let fixture else { return nil }
        let range = handler.request.value(forHTTPHeaderField: "Range") ?? "bytes=0-"
        let offset = Int64(range.dropFirst(6).prefix { $0 != "-" }) ?? -1
        let connection = Int(offset / RateProbe.connectionStride)
        fixture.condition.lock()
        fixture.storedRequests.append(handler.request)
        fixture.handlers[connection, default: []].append(handler)
        fixture.condition.broadcast()
        fixture.condition.unlock()
        return fixture
    }

    fileprivate func stop(_ handler: ScriptedRateProtocol) {
        condition.lock()
        stopped.insert(ObjectIdentifier(handler))
        condition.broadcast()
        condition.unlock()
    }
}

private final class ScriptedRateProtocol: URLProtocol {
    private weak var fixture: ScriptedRateProbe?
    override class func canInit(with request: URLRequest) -> Bool { request.url?.host == "rate-probe.test" }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() { fixture = ScriptedRateProbe.accept(self) }
    override func stopLoading() { fixture?.stop(self) }
}
