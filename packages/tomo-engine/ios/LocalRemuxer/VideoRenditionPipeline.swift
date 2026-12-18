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
    // Two input fragments past demand bound the work even if the decoder
    // holds the last frames of one fragment until it sees the next.
    private let ahead = 2
    private let idleSeconds: TimeInterval = 15
    private var running = false
    private var stopped = false
    private var generation = 0
    private var pending = Set<Int>()
    private var position: Int?
    private var readAhead = false
    private var needsHeader = false

    init(directory: URL, prefix: String, header: Data, source: @escaping (Int) -> URL?, factory: @escaping Factory) {
        self.directory = directory
        self.prefix = prefix
        self.header = header
        self.source = source
        self.factory = factory
    }

    func stop() {
        condition.lock()
        stopped = true
        condition.broadcast()
        condition.unlock()
    }

    /// Cancellation releases just this waiter. A distant request supersedes an old
    /// window, including any partially encoded frame still held by VideoToolbox.
    func file(_ index: Int?, abandoned: () -> Bool) -> URL? {
        let started = DispatchTime.now()
        let url = directory.appendingPathComponent(index.map { "\(prefix)-seg\($0).m4s" } ?? "\(prefix)-init.mp4")
        condition.lock()
        defer { condition.unlock() }
        guard !stopped, !abandoned() else { return nil }
        let ready = FileManager.default.fileExists(atPath: url.path)
        let shared = index.map(pending.contains) ?? needsHeader
        let name = url.lastPathComponent
        if let index {
            readAhead = true
            if let position, abs(position - index) > ahead || pending.contains(where: { abs($0 - index) > ahead }) {
                EngineLog.rendition(directory, "seek from=\(position) to=\(index) discardGeneration=\(generation)")
                generation += 1
                pending.removeAll()
                self.position = nil
            }
            position = max(index, position ?? index)
            if !ready { pending.insert(index) }
        } else if !ready { needsHeader = true }
        condition.broadcast()
        if ready {
            EngineLog.rendition(directory, "\(name) cache hit")
            return url
        }
        EngineLog.rendition(directory, "\(name) \(shared ? "joined" : "queued") generation=\(generation)")
        let ticket = generation
        if !running {
            running = true
            let thread = Thread { [weak self] in self?.work() }
            thread.name = "tv.tomo.rendition.\(prefix)"
            thread.qualityOfService = .userInitiated
            thread.start()
        }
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

    /// Switching back to the original picture leaves in-flight requests intact.
    func suspendReadAhead() {
        condition.lock()
        readAhead = false
        condition.unlock()
    }

    private func current(_ ticket: Int) -> Bool {
        condition.lock()
        defer { condition.unlock() }
        return !stopped && generation == ticket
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
            let demand = pending.min()
            let next = run?.next
            let canAdvance = readAhead && (next.map { $0 <= (position ?? -1) + ahead } ?? false)
            if demand == nil && !needsHeader && !canAdvance {
                // Release idle hardware while retaining the session's on-disk window.
                if run == nil { return }
                if !condition.wait(until: Date().addingTimeInterval(idleSeconds)), pending.isEmpty && !needsHeader { return }
                continue
            }
            condition.unlock()
            do {
                if let demand, let next, demand < (run?.output ?? next) || demand > next {
                    run = nil
                }
                if run == nil {
                    guard current(ticket) else { throw Failure.cancelled }
                    let opening = DispatchTime.now()
                    guard let rendition = FragmentBuffer(input: header).withInput(factory) else { throw Failure.open }
                    EngineLog.rendition(directory, "\(prefix) converter opened generation=\(ticket) openMs=\(EngineLog.elapsedMs(opening))")
                    run = Run(rendition: rendition, directory: directory)
                    condition.lock()
                    needsHeader = false
                    condition.broadcast()
                    condition.unlock()
                }
                guard current(ticket) else { throw Failure.cancelled }
                if let producer = run, let n = producer.next ?? demand {
                    let publish: (Int) -> Void = { index in
                        // A seek may prune the input while the codec drains.
                        // Never leave an orphan outside the session's disk window.
                        if self.source(index) == nil {
                            let file = self.directory.appendingPathComponent(producer.rendition.segmentName(index))
                            try? FileManager.default.removeItem(at: file)
                        }
                        self.condition.lock()
                        if ticket == self.generation { self.pending.remove(index) }
                        self.condition.broadcast()
                        self.condition.unlock()
                    }
                    let cached = directory.appendingPathComponent(producer.rendition.segmentName(n))
                    if FileManager.default.fileExists(atPath: cached.path) {
                        if producer.next != nil { try producer.finish(publish: publish) }
                        publish(n)
                        run = nil
                    } else if let url = source(n) {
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
                if !stopped && ticket == generation {
                    let file = (demand ?? next).map { "\(prefix)-seg\($0).m4s" } ?? "\(prefix)-init.mp4"
                    NSLog("[LocalRemuxer] Failed to produce %@: %@", file, String(describing: error))
                    if let demand { pending.remove(demand) }
                    needsHeader = false
                    condition.broadcast()
                }
                condition.unlock()
            }
            condition.lock()
        }
    }

    private enum Failure: Error { case open, source, cancelled, decode, encode, keyframe, mux, empty }

    /// The decoder may emit the tail of N while consuming N+1. Split on the
    /// encoded clock, at the first picture of each source fragment.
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

        func feed(_ n: Int, header: Data, url: URL, active: () -> Bool, publish: (Int) -> Void) throws {
            started[n] = .now()
            let media = try Data(contentsOf: url, options: .mappedIfSafe)
            let read = try FragmentBuffer(input: header, media: media).withInput { input -> Bool? in
                guard input.pointee.nb_streams == 1, let stream = input.pointee.streams[0], let packet = av_packet_alloc() else { throw Failure.source }
                var freeing: UnsafeMutablePointer<AVPacket>? = packet
                defer { av_packet_free(&freeing) }
                var first = true
                while true {
                    guard active() else { throw Failure.cancelled }
                    let status = av_read_frame(input, packet)
                    if status == -541_478_725 { break } // AVERROR_EOF
                    guard status >= 0 else { throw Failure.decode }
                    defer { av_packet_unref(packet) }
                    if first {
                        guard packet.pointee.pts != Int64.min else { throw Failure.source }
                        if output == nil { output = n }
                        else {
                            // A full extra fragment with no output is a failed decode.
                            guard boundary == nil else { throw Failure.decode }
                            boundary = Double(packet.pointee.pts) * av_q2d(stream.pointee.time_base)
                        }
                        first = false
                    }
                    try process(packet, publish: publish)
                }
                return !first
            }
            guard read == true else { throw Failure.empty }
            next = n + 1
        }

        func finish(publish: (Int) -> Void) throws {
            try process(nil, publish: publish)
            guard boundary == nil else { throw Failure.empty }
            try cut(publish: publish)
        }

        private func process(_ packet: UnsafeMutablePointer<AVPacket>?, publish: (Int) -> Void) throws {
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
                    hasFrames = true
                } catch { failure = error }
            }
            if let failure { throw failure }
            if encoder.failed { throw Failure.encode }
        }

        private func cut(publish: (Int) -> Void) throws {
            guard let n = output, hasFrames, let ctx = rendition.ctx, let io = rendition.avio,
                  av_write_frame(ctx, nil) >= 0 else { throw Failure.mux }
            avio_flush(io)
            var body = rendition.takePending()
            guard RemuxSession.firstFragmentOffset(in: body) != nil else { throw Failure.empty }
            rendition.restoreTimeline(&body)
            let url = directory.appendingPathComponent(rendition.segmentName(n))
            let writing = DispatchTime.now()
            try RemuxSession.writeSegment(body, lead: RemuxSession.stypBox, to: url)
            if let start = started.removeValue(forKey: n) {
                EngineLog.rendition(directory, "\(url.lastPathComponent) published wallMs=\(EngineLog.elapsedMs(start)) writeMs=\(EngineLog.elapsedMs(writing)) bytes=\(body.count + RemuxSession.stypBox.count)")
            }
            publish(n)
            output = n + 1
            hasFrames = false
        }
    }
}
