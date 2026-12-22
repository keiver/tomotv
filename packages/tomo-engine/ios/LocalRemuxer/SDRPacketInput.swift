import Foundation
import Libavcodec
import Libavutil

/// One allowance for all queued fragments of this rendition. The primary
/// reader never waits for the converter to free space.
final class SDRPacketBudget {
    private let lock = NSLock()
    private let limit: Int
    private var used = 0
    private var peak = 0

    init(limit: Int = 150 * 1024 * 1024) {
        self.limit = limit
    }

    func reserve(_ size: Int) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard size <= limit - used else { return false }
        used += size
        peak = max(peak, used)
        return true
    }

    func release(_ size: Int) {
        lock.lock()
        used -= size
        lock.unlock()
    }

    var peakBytes: Int {
        lock.lock()
        defer { lock.unlock() }
        return peak
    }
}

/// A contiguous prefix of an independent HEVC fragment. Only the primary
/// writer can commit the fragment, including any suffix left on disk.
final class SDRPacketInput {
    struct Spill {
        let reason: String
        let firstPTS: Int64
        let firstSize: Int32
        let offset: Int
    }

    struct Completion {
        let count: Int
        let spill: Spill?
    }

    let index: Int
    let budget: SDRPacketBudget
    private let condition = NSCondition()
    private typealias Entry = (packet: UnsafeMutablePointer<AVPacket>, size: Int)
    // Reverse each batch once so dequeue never shifts the remaining packets.
    private var incoming = [Entry]()
    private var outgoing = [Entry]()
    private var firstPTS: Int64?
    private var ended = false
    private var cancellation: String?
    private var count = 0
    private var spill: Spill?

    init(index: Int, budget: SDRPacketBudget) {
        self.index = index
        self.budget = budget
    }

    deinit { discard() }

    private func discard() {
        var released = 0
        while let (packet, size) = outgoing.popLast() ?? incoming.popLast() {
            var owned: UnsafeMutablePointer<AVPacket>? = packet
            av_packet_free(&owned)
            released += size
        }
        if released > 0 { budget.release(released) }
    }

    var stoppedReason: String? {
        condition.lock()
        defer { condition.unlock() }
        return cancellation ?? (ended ? "closed" : nil)
    }

    var isCancelled: Bool {
        condition.lock()
        defer { condition.unlock() }
        return cancellation != nil
    }

    /// Account for the references and allocations retained by av_packet_clone.
    /// A packet without a buffer is copied into a new padded buffer.
    static func charge(_ p: AVPacket) -> Int {
        let padding = SWIFT_AV_INPUT_BUFFER_PADDING_SIZE
        var size = MemoryLayout<Entry>.stride + MemoryLayout<AVPacket>.stride + MemoryLayout<AVBufferRef>.stride
        size += max(Int(p.size), p.buf?.pointee.size ?? (Int(p.size) + padding))
        if let opaque = p.opaque_ref {
            size += MemoryLayout<AVBufferRef>.stride + opaque.pointee.size
        }
        for i in 0..<Int(p.side_data_elems) {
            size += MemoryLayout<AVPacketSideData>.stride + p.side_data[i].size + padding
        }
        return size
    }

    @discardableResult
    func append(_ packet: UnsafeMutablePointer<AVPacket>) -> Bool {
        condition.lock()
        defer { condition.unlock() }
        guard cancellation == nil, !ended else { return false }
        let p = packet.pointee
        // A leading picture from an earlier GOP needs the contiguous file decoder.
        guard p.size > 0, p.pts != Int64.min, p.pts >= (firstPTS ?? p.pts) else {
            cancellation = p.size <= 0 ? "empty" : (p.pts == Int64.min ? "missingPTS" : "leadingPicture")
            discard()
            condition.broadcast()
            return false
        }
        if firstPTS == nil { firstPTS = p.pts }
        defer { count += 1 }
        // Once a gap opens, keep validating the suffix but never queue across it.
        guard spill == nil else { return true }
        let size = Self.charge(p)
        guard budget.reserve(size) else {
            spill = Spill(reason: "bytes", firstPTS: p.pts, firstSize: p.size, offset: count)
            return true
        }
        guard let copy = av_packet_clone(packet) else {
            budget.release(size)
            spill = Spill(reason: "clone", firstPTS: p.pts, firstSize: p.size, offset: count)
            return true
        }
        incoming.append((copy, size))
        condition.signal()
        return true
    }

    func close(committed: Bool) {
        condition.lock()
        ended = true
        if !committed {
            if cancellation == nil { cancellation = "cancelled" }
            discard()
        }
        condition.broadcast()
        condition.unlock()
    }

    func consume(_ process: (UnsafeMutablePointer<AVPacket>) throws -> Void) rethrows -> Completion? {
        while true {
            condition.lock()
            while incoming.isEmpty && outgoing.isEmpty && !ended && cancellation == nil { condition.wait() }
            if outgoing.isEmpty {
                swap(&incoming, &outgoing)
                outgoing.reverse()
            }
            guard let (packet, size) = outgoing.popLast() else {
                let result = cancellation == nil ? Completion(count: count, spill: spill) : nil
                condition.unlock()
                return result
            }
            condition.unlock()
            var owned: UnsafeMutablePointer<AVPacket>? = packet
            defer {
                av_packet_free(&owned)
                budget.release(size)
            }
            try process(packet)
        }
    }
}
