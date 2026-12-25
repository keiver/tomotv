import Foundation
import Libavcodec
import Libavformat
import Libavutil

/// One serial producer per derived video track. Only the session drives the source
/// reader. Lookahead can consume completed local fragments but cannot initiate a seek.
final class VideoRenditionPipeline {
    typealias Rendition = RemuxSession.Rendition
    typealias Factory = (UnsafeMutablePointer<AVFormatContext>) -> Rendition?

    private let condition = NSCondition()
    private let directory: URL
    private let prefix: String
    private let header: Data
    private let factory: Factory
    private let source: (Int) -> URL?
    private let recordSize: (Int, Int) -> Void
    // Audio can advance the reader beyond the HTTP video cursor. Bound
    // retained inputs independently of the distance from that cursor.
    static let lookahead = 2
    private let ahead = VideoRenditionPipeline.lookahead
    private let idleSeconds: TimeInterval
    private var running = false
    private var stopped = false
    private var generation = 0
    private var pending = Set<Int>()
    private var position: Int?
    private var submitted: Int?
    private var readAhead = false
    private var needsHeader = false
    private let packetBudget = SDRPacketBudget()
    private var inputs = [SDRPacketInput]()
    private var consuming: SDRPacketInput?
    private var readerWaiting = false
    #if SWIFT_PACKAGE
    var workerRunning: Bool {
        condition.lock()
        defer { condition.unlock() }
        return running
    }
    var beforePacketConversion: ((Int) -> Void)?
    #endif
    private let writer = DispatchQueue(label: "tv.tomo.sdr.write", qos: .userInitiated)
    private var writing: Int?
    private let retained: (Int) -> Bool

    init(directory: URL, prefix: String, header: Data, source: @escaping (Int) -> URL?,
         idleSeconds: TimeInterval = 15, retained: ((Int) -> Bool)? = nil, recordSize: @escaping (Int, Int) -> Void = { _, _ in }, factory: @escaping Factory) {
        self.idleSeconds = idleSeconds
        self.recordSize = recordSize
        self.directory = directory
        self.prefix = prefix
        self.header = header
        self.source = source
        self.retained = retained ?? { source($0) != nil }
        self.factory = factory
    }

    // The demuxer may need the beginning of the next GOP to finish
    // delayed audio. Charge that prefix to the same shared packet budget.
    func beginPackets(_ index: Int, trailingAudio: Bool = false, mayWait: () -> Bool = { false }) -> SDRPacketInput? {
        condition.lock()
        defer { condition.unlock() }
        guard readAhead, let position, index > position, inputs.allSatisfy({ $0.index < index }) else { return nil }
        let limit = trailingAudio ? ahead + 1 : ahead
        guard waitForSlotLocked(limit: limit, mayWait: mayWait),
              index > (self.position ?? index), inputs.allSatisfy({ $0.index < index }) else { return nil }
        let input = SDRPacketInput(index: index, budget: packetBudget)
        inputs.append(input)
        startLocked()
        condition.broadcast()
        return input
    }

    // A held reader may leave only the first packet queued past idle expiry.
    func committedInput() {
        condition.lock()
        defer { condition.unlock() }
        guard !stopped, !inputs.isEmpty else { return }
        startLocked()
        condition.broadcast()
    }

    func finishAudioBoundary(mayWait: () -> Bool) {
        condition.lock()
        defer { condition.unlock() }
        _ = waitForSlotLocked(limit: ahead + 1, mayWait: mayWait)
    }

    private func waitForSlotLocked(limit: Int, mayWait: () -> Bool) -> Bool {
        let ticket = generation
        defer { readerWaiting = false }
        while !stopped, readAhead, ticket == generation, inputs.count >= limit, mayWait() {
            if !readerWaiting {
                readerWaiting = true
                condition.broadcast()
            }
            condition.wait(until: Date().addingTimeInterval(0.1))
        }
        return !stopped && ticket == generation && readAhead && inputs.count < limit
    }

    private func discardInputsLocked() {
        for input in inputs { input.close(committed: false) }
        inputs.removeAll()
    }

    func stop() {
        condition.lock()
        stopped = true
        discardInputsLocked()
        condition.broadcast()
        condition.unlock()
    }

    // Select the new generation before the reader crosses its first boundary.
    // The source and paired audio can take several seconds to become available.
    func select(_ index: Int) -> Int {
        condition.lock()
        defer { condition.unlock() }
        if !stopped { selectLocked(index) }
        condition.broadcast()
        return generation
    }

    private func selectLocked(_ index: Int) {
        readAhead = true
        if let position, abs(position - index) > ahead || pending.contains(where: { abs($0 - index) > ahead }) {
            EngineLog.rendition(directory, "seek from=\(position) to=\(index) discardGeneration=\(generation)")
            discardInputsLocked()
            generation += 1
            pending.removeAll()
            submitted = nil
            self.position = nil
        }
        position = max(index, position ?? index)
    }

    /// Cancellation releases just this waiter. A distant request supersedes an old
    /// window, including any partially encoded frame still held by VideoToolbox.
    func file(_ index: Int?, expectedGeneration: Int? = nil, abandoned: () -> Bool) -> URL? {
        let started = DispatchTime.now()
        let url = directory.appendingPathComponent(index.map { "\(prefix)-seg\($0).m4s" } ?? "\(prefix)-init.mp4")
        condition.lock()
        defer { condition.unlock() }
        guard !stopped, !abandoned(), expectedGeneration == nil || expectedGeneration == generation else { return nil }
        let ready = (index == nil || index != writing) && FileManager.default.fileExists(atPath: url.path)
        let shared = index.map(pending.contains) ?? needsHeader
        let name = url.lastPathComponent
        if let index {
            selectLocked(index)
            if ready { submitted = index }
            inputs.removeAll { input in
                guard input.index < index, !pending.contains(input.index) else { return false }
                input.close(committed: false)
                return true
            }
            if !ready {
                // Service earlier file requests before speculative work.
                if writing != index, let consuming, consuming.index > index,
                   consuming.stoppedReason == nil, !pending.contains(consuming.index) {
                    consuming.close(committed: false)
                }
                pending.insert(index)
            }
        } else if !ready { needsHeader = true }
        condition.broadcast()
        if ready {
            EngineLog.rendition(directory, "\(name) cache hit")
            return url
        }
        EngineLog.rendition(directory, "\(name) \(shared ? "joined" : "queued") generation=\(generation)")
        let ticket = generation
        startLocked()
        let deadline = Date().addingTimeInterval(RemuxSession.segmentRecoveryLimit)
        while !stopped, !abandoned(), Date() < deadline, index == nil || ticket == generation {
            if !(index.map(pending.contains) ?? needsHeader) {
                let exists = FileManager.default.fileExists(atPath: url.path)
                EngineLog.rendition(directory, "\(name) waitMs=\(EngineLog.elapsedMs(started)) ready=\(exists)")
                return exists ? url : nil
            }
            condition.wait(until: Date().addingTimeInterval(0.1))
        }
        let reason = stopped ? "stopped" : (ticket != generation ? "superseded" : (abandoned() ? "cancelled" : "deadline"))
        EngineLog.rendition(directory, "\(name) waitMs=\(EngineLog.elapsedMs(started)) \(reason)")
        return nil
    }

    // A primary request can overlap SDR demand. Pause speculation only.
    // Queued packets remain reusable until a seek, idle expiry or stop.
    func suspendReadAhead(at index: Int) {
        condition.lock()
        defer { condition.unlock() }
        if let position, index >= position { readAhead = false }
    }

    private func current(_ ticket: Int) -> Bool {
        condition.lock()
        defer { condition.unlock() }
        return !stopped && generation == ticket
    }

    private func startLocked() {
        if !running {
            running = true
            let thread = Thread { [weak self] in self?.work() }
            thread.name = "tv.tomo.rendition.\(prefix)"
            thread.qualityOfService = .userInitiated
            thread.start()
        }
    }

    private func openRun(_ ticket: Int) throws -> Run {
        guard current(ticket) else { throw Failure.cancelled }
        let opening = DispatchTime.now()
        guard let rendition = FragmentBuffer(input: header).withInput(factory) else { throw Failure.open }
        EngineLog.rendition(directory, "\(prefix) converter opened generation=\(ticket) openMs=\(EngineLog.elapsedMs(opening))")
        return Run(rendition: rendition, directory: directory)
    }

    // One outstanding immutable fragment. A waiter remains pending until the
    // atomic rename and accounting finish, even if the codec advances meanwhile.
    private func enqueue(_ index: Int, body: Data, started: DispatchTime, ticket: Int) {
        condition.lock()
        defer { condition.unlock() }
        while writing != nil && !stopped && ticket == generation { condition.wait() }
        guard !stopped, ticket == generation else { return }
        submitted = index
        writing = index
        writer.async { [self] in
            let url = directory.appendingPathComponent("\(prefix)-seg\(index).m4s")
            let start = DispatchTime.now()
            let bytes = body.count + RemuxSession.stypBox.count
            var success = false
            do {
                try RemuxSession.writeSegment(body, lead: RemuxSession.stypBox, to: url)
                success = retained(index)
            } catch {
                EngineLog.rendition(directory, "\(url.lastPathComponent) write failed: \(error)")
            }
            condition.lock()
            if !success || stopped || generation != ticket {
                try? FileManager.default.removeItem(at: url)
            } else {
                recordSize(index, bytes)
                EngineLog.rendition(directory, "\(url.lastPathComponent) published wallMs=\(EngineLog.elapsedMs(started)) writeMs=\(EngineLog.elapsedMs(start)) bytes=\(bytes)")
            }
            if ticket == generation { pending.remove(index) }
            writing = nil
            condition.broadcast()
            condition.unlock()
        }
    }

    private func work() {
        var run: Run?
        var ticket = 0
        condition.lock()
        defer {
            running = false
            condition.unlock()
        }
        while !stopped {
            if ticket != generation {
                run = nil
                ticket = generation
            }
            let demand = pending.filter { $0 != writing }.min()
            // Resolve a discontinuity before selecting the input. Otherwise
            // the previous file run hides the queued prefix for the new demand.
            var next = run?.next
            if let demand, let cursor = next, demand < (run?.output ?? cursor) || demand > cursor {
                next = nil
            }
            // Follow submitted output in order. A full queue can include
            // only the first packet of the last GOP. Skip a gap only when
            // both GOPs have closed and the reader needs a slot to proceed.
            let speculative = readerWaiting ? inputs.first?.index : submitted.map { $0 + 1 }
            let wanted = demand ?? (readAhead ? speculative : nil)
            // Never pin a speculative converter waiting for the reader to resume.
            let input = next == nil ? inputs.first(where: {
                $0.index == wanted && (demand != nil || $0.stoppedReason != nil)
            }) : nil
            let packetsNext = inputs.contains { $0.index == next }
            let canAdvance = readAhead && (packetsNext || (next.map { $0 <= (position ?? -1) + ahead } ?? false))
            if input == nil && demand == nil && !needsHeader && !canAdvance {
                // Release idle hardware while retaining the session's on-disk window.
                if run == nil && inputs.isEmpty && writing == nil { return }
                if !condition.wait(until: Date().addingTimeInterval(idleSeconds)), pending.isEmpty && !needsHeader {
                    return
                }
                continue
            }
            consuming = input
            condition.unlock()
            do {
                // Release the old codec outside the reader's lock.
                if next == nil && run?.next != nil { run = nil }
                if run == nil {
                    run = try openRun(ticket)
                    condition.lock()
                    needsHeader = false
                    condition.broadcast()
                    condition.unlock()
                }
                guard current(ticket) else { throw Failure.cancelled }
                if let producer = run, let n = producer.next ?? demand ?? input?.index {
                    let publish: Publication = { [self, ticket] index, body, started in
                        enqueue(index, body: body, started: started, ticket: ticket)
                    }
                    let cached = directory.appendingPathComponent(producer.rendition.segmentName(n))
                    if FileManager.default.fileExists(atPath: cached.path) {
                        if producer.next != nil { try producer.finish(publish: publish) }
                        condition.lock()
                        if ticket == generation && writing != n { pending.remove(n) }
                        condition.broadcast()
                        condition.unlock()
                        run = nil
                    } else if let input {
                        EngineLog.rendition(directory, "\(prefix)-seg\(n) packet conversion started")
                        #if SWIFT_PACKAGE
                        beforePacketConversion?(input.index)
                        #endif
                        try producer.feed(input, header: header, source: source, publish: publish)
                        run = nil
                    } else if packetsNext, producer.next == n {
                        try producer.finish(publish: publish)
                        run = nil
                    } else if let url = source(n) {
                        condition.lock()
                        inputs.removeAll { input in
                            guard input.index == n else { return false }
                            input.close(committed: false)
                            return true
                        }
                        condition.unlock()
                        let start = DispatchTime.now()
                        EngineLog.rendition(directory, "\(prefix)-seg\(n) converting generation=\(ticket) demand=\(demand.map(String.init) ?? "readAhead")")
                        defer { EngineLog.rendition(directory, "\(prefix)-seg\(n) feedMs=\(EngineLog.elapsedMs(start)) generation=\(ticket)") }
                        try producer.feed(n, header: header, url: url, active: { self.current(ticket) }, publish: publish)
                    } else if producer.next != nil {
                        // A gap ends this contiguous run. Deliver delayed frames now,
                        // without waiting for the origin to supply another fragment.
                        EngineLog.rendition(directory, "\(prefix) drain nextSourceMissing=\(n)")
                        try producer.finish(publish: publish)
                        // A drained codec cannot accept more packets.
                        run = nil
                    } else { throw Failure.source }
                }
            } catch {
                run = nil
                condition.lock()
                if let input {
                    // Keep any pending request. The next pass uses the complete file.
                    EngineLog.rendition(directory, "\(prefix)-seg\(input.index) packet input discarded: \(error)")
                } else if !stopped && ticket == generation {
                    let file = (demand ?? next).map { "\(prefix)-seg\($0).m4s" } ?? "\(prefix)-init.mp4"
                    NSLog("[LocalRemuxer] Failed to produce %@: %@", file, String(describing: error))
                    if let demand { pending.remove(demand) }
                    needsHeader = false
                    condition.broadcast()
                }
                condition.unlock()
            }
            condition.lock()
            if let input {
                consuming = nil
                inputs.removeAll { $0 === input }
                input.close(committed: false)
                condition.broadcast()
            }
        }
    }

    private enum Failure: Error { case open, source, cancelled, decode, encode, keyframe, mux, empty }

    /// Read in decode order. B-frame presentation timestamps can run backwards,
    /// so skip by packet ordinal and verify the join before feeding the same decoder.
    static func readPackets(header: Data, url: URL, continuation: SDRPacketInput.Completion? = nil,
                            active: () -> Bool, process: (UnsafeMutablePointer<AVPacket>, Bool, AVRational) throws -> Void) throws {
        let media = try Data(contentsOf: url, options: .mappedIfSafe)
        let read = try FragmentBuffer(input: header, media: media).withInput { input -> Int? in
            guard input.pointee.nb_streams == 1, let stream = input.pointee.streams[0], let packet = av_packet_alloc() else { throw Failure.source }
            var freeing: UnsafeMutablePointer<AVPacket>? = packet
            defer { av_packet_free(&freeing) }
            var index = 0
            while true {
                guard active() else { throw Failure.cancelled }
                let status = av_read_frame(input, packet)
                if status == -541_478_725 { return index } // AVERROR_EOF
                guard status >= 0 else { throw Failure.decode }
                defer { av_packet_unref(packet); index += 1 }
                if index == 0 && packet.pointee.pts == Int64.min { throw Failure.source }
                if let spill = continuation?.spill {
                    if index < spill.offset { continue }
                    if index == spill.offset {
                        guard packet.pointee.pts == spill.firstPTS, packet.pointee.size == spill.firstSize else { throw Failure.source }
                    }
                }
                try process(packet, index == 0, stream.pointee.time_base)
            }
        }
        guard let read, read > 0 else { throw Failure.empty }
        if let continuation, read != continuation.count { throw Failure.source }
    }

    /// The decoder may emit the tail of N while consuming N+1. Split on the
    /// encoded clock, at the first picture of each source fragment.
    private typealias Publication = (Int, Data, DispatchTime) -> Void

    private final class Run {
        let rendition: Rendition
        let directory: URL
        var next: Int?
        var output: Int?
        private var boundary: Double?
        private var hasFrames = false
        private var started = [Int: DispatchTime]()

        init(rendition: Rendition, directory: URL) {
            self.rendition = rendition
            self.directory = directory
        }

        deinit { rendition.freeMuxer() }

        private var encodedCount = 0

        func feed(_ input: SDRPacketInput, header: Data, source: (Int) -> URL?, publish: Publication) throws {
            output = input.index
            started[input.index] = .now()
            guard let result = try input.consume({ try process($0, publish: publish) }) else { throw Failure.cancelled }
            if let spill = result.spill {
                EngineLog.rendition(directory, "\(rendition.prefix)-seg\(input.index) packet spill reason=\(spill.reason) retained=\(spill.offset) total=\(result.count)")
                guard let url = source(input.index) else { throw Failure.source }
                try VideoRenditionPipeline.readPackets(header: header, url: url, continuation: result,
                                                       active: { !input.isCancelled }) { packet, _, _ in
                    try process(packet, publish: publish)
                }
            }
            guard !input.isCancelled else { throw Failure.cancelled }
            try process(nil, publish: publish)
            guard result.count > 0, encodedCount == result.count else { throw Failure.decode }
            guard !input.isCancelled else { throw Failure.cancelled }
            EngineLog.rendition(directory, "\(rendition.prefix)-seg\(input.index) packet input complete packets=\(result.count) peakQueuedBytes=\(input.budget.peakBytes)")
            try cut(publish: publish)
        }

        func feed(_ n: Int, header: Data, url: URL, active: () -> Bool, publish: Publication) throws {
            started[n] = .now()
            try VideoRenditionPipeline.readPackets(header: header, url: url, active: active) { packet, first, timeBase in
                if first {
                    if output == nil { output = n }
                    else {
                        // A full extra fragment with no output is a failed decode.
                        guard boundary == nil else { throw Failure.decode }
                        boundary = Double(packet.pointee.pts) * av_q2d(timeBase)
                    }
                }
                try process(packet, publish: publish)
            }
            next = n + 1
        }

        func finish(publish: Publication) throws {
            try process(nil, publish: publish)
            guard boundary == nil else { throw Failure.empty }
            try cut(publish: publish)
        }

        private func process(_ packet: UnsafeMutablePointer<AVPacket>?, publish: Publication) throws {
            guard let encoder = rendition.videoTranscoder, let ctx = rendition.ctx,
                  let stream = ctx.pointee.streams[0] else { throw Failure.open }
            var failure: Error?
            encoder.process(packet: packet, segmentStartsAt: boundary) { encoded in
                guard failure == nil else { return }
                do {
                    let seconds = Double(encoded.pointee.pts) * av_q2d(encoder.encoderTimeBase)
                    if let boundary, seconds >= boundary {
                        try cut(publish: publish)
                        self.boundary = nil
                    }
                    guard hasFrames || encoded.pointee.flags & SWIFT_AV_PKT_FLAG_KEY != 0 else { throw Failure.keyframe }
                    rendition.prepareVideoPacket(encoded, from: encoder.encoderTimeBase, to: stream.pointee.time_base, index: 0)
                    guard av_write_frame(ctx, encoded) >= 0 else { throw Failure.mux }
                    encodedCount += 1
                    hasFrames = true
                } catch { failure = error }
            }
            if let failure { throw failure }
            if encoder.failed { throw Failure.encode }
        }

        private func cut(publish: Publication) throws {
            guard let n = output, hasFrames, let ctx = rendition.ctx, let io = rendition.avio,
                  av_write_frame(ctx, nil) >= 0 else { throw Failure.mux }
            avio_flush(io)
            var body = rendition.takePending()
            guard RemuxSession.firstFragmentOffset(in: body) != nil else { throw Failure.empty }
            rendition.restoreTimeline(&body)
            publish(n, body, started.removeValue(forKey: n) ?? .now())
            output = n + 1
            hasFrames = false
        }
    }
}
