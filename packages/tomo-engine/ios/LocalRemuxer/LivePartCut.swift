import Foundation

/// One LL-HLS part: moof+mdat bytes with absolute tfdt, held until its segment's file lands.
struct LivePart {
    var data: Data?
    let size: Int
    let duration: Double
    let independent: Bool
}

/// Where an LL-HLS part ends. AVPlayer refuses the whole playlist (-12642) when a part runs past PART-TARGET or a
/// non-final part without an independent frame is under 85% of it (draft-pantos-hls-rfc8216bis 4.4.4.9).
extension RemuxSession {
    /// A non-final part is cut only when the next packet is already in hand.
    /// Publish the final part and its segment together, so a playlist reader
    /// can never hint another part of the segment that just ended.
    func publishLivePart(_ fragment: Data?, in rendition: Rendition, segment: Int, start: Double?, closing: Bool) {
        stateLock.lock()
        var parts = rendition.liveParts[segment] ?? []
        if let data = fragment {
            if let start {
                parts.append(LivePart(data: data, size: data.count, duration: max(0.001, rendition.partEndSeconds - start),
                                      independent: rendition.partIndependent))
            } else if let last = parts.popLast() {
                // Packets off the part clock join the previous fragment.
                let joined = (last.data ?? Data()) + data
                parts.append(LivePart(data: joined, size: joined.count, duration: last.duration, independent: last.independent))
            } else {
                parts.append(LivePart(data: data, size: data.count, duration: 0.001, independent: false))
            }
            rendition.liveParts[segment] = parts
            if renditionBitrates[rendition.prefix] == nil, let part = parts.first, start != nil {
                renditionBitrates[rendition.prefix, default: SegmentBitrates()].record(index: segment, bytes: part.size, duration: part.duration)
            }
        }
        if closing && !parts.isEmpty { rendition.writing.insert(segment) }
        stateLock.unlock()
        signalParts()
    }

    /// The input formats whose bytes arrive continuously: a tuner's or provider's MPEG-TS. An HLS or DASH origin arrives in segment bursts.
    static func continuousLiveInput(format: String) -> Bool {
        format == "mpegts"
    }

    /// Whether the open part closes before a packet at `dts` lasting `duration` (seconds, decode order): once writing it would
    /// carry the part past `target`. A part holds at least one packet.
    static func partClosesBefore(dts: Double, duration: Double, partStartDts: Double, target: Double) -> Bool {
        dts > partStartDts && dts + max(0, duration) - partStartDts > target + 0.0005
    }
}
