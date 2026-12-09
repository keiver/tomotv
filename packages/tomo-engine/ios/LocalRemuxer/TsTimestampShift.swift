//
//  TsTimestampShift.swift
//  TomoTV
//
//  Adds a fixed 90 kHz offset to every PTS, DTS and PCR in an MPEG-TS buffer, so a live
//  playlist whose timestamps restart at an EXT-X-DISCONTINUITY can be re-stamped onto one
//  continuous timeline before FFmpeg demuxes it. The offset is applied modulo 2^33, the native
//  wrap of an MPEG-TS clock. The buffer must be clear (decrypted) TS.
//

import Foundation

enum TsTimestampShift {
    static let packetSize = 188
    static let clockModulus: Int64 = 0x2_0000_0000 // 2^33

    struct Observed {
        let firstPts: Int64?
        let lastPts: Int64?
    }

    /// The first and last presentation timestamps in the buffer, without changing it.
    static func observe(_ bytes: [UInt8]) -> Observed {
        var first: Int64?
        var last: Int64?
        forEachPes(bytes) { _, _, pts, _ in
            if first == nil { first = pts }
            last = pts
        }
        return Observed(firstPts: first, lastPts: last)
    }

    /// Adds `delta` 90 kHz ticks to every PTS, DTS and PCR in place; returns the PTS range seen
    /// before the shift, so the caller can continue the timeline across the next segment.
    @discardableResult
    static func shift(_ bytes: inout [UInt8], by delta: Int64) -> Observed {
        var first: Int64?
        var last: Int64?
        shiftPcr(&bytes, by: delta)
        forEachPes(bytes) { ptsOffset, dtsOffset, pts, dts in
            if first == nil { first = pts }
            last = pts
            let ptsPrefix = bytes[ptsOffset]
            writeStamp(&bytes, at: ptsOffset, prefix: ptsPrefix, value: add(pts, delta))
            if let dtsOffset, let dts {
                let dtsPrefix = bytes[dtsOffset]
                writeStamp(&bytes, at: dtsOffset, prefix: dtsPrefix, value: add(dts, delta))
            }
        }
        return Observed(firstPts: first, lastPts: last)
    }

    private static func add(_ value: Int64, _ delta: Int64) -> Int64 {
        let sum = (value + delta) % clockModulus
        return sum < 0 ? sum + clockModulus : sum
    }

    /// Calls `body` once per PES packet start, with the buffer offsets of its PTS and DTS fields
    /// (DTS nil when absent) and their decoded values. Only video (0xE0..0xEF) and audio
    /// (0xC0..0xDF) PES are visited.
    private static func forEachPes(_ bytes: [UInt8], _ body: (_ ptsOffset: Int, _ dtsOffset: Int?, _ pts: Int64, _ dts: Int64?) -> Void) {
        var packet = 0
        while packet + packetSize <= bytes.count {
            let base = packet
            packet += packetSize
            guard bytes[base] == 0x47 else { continue }
            let payloadStart = bytes[base + 1] & 0x40 != 0 // payload_unit_start_indicator
            let control = (bytes[base + 3] >> 4) & 0x03    // adaptation_field_control
            guard control & 0x01 != 0 else { continue }    // has payload
            var offset = base + 4
            if control & 0x02 != 0 { offset += 1 + Int(bytes[base + 4]) } // skip adaptation field
            guard payloadStart, offset + 19 <= base + packetSize, offset + 2 < bytes.count,
                  bytes[offset] == 0x00, bytes[offset + 1] == 0x00, bytes[offset + 2] == 0x01 else { continue }
            let streamId = bytes[offset + 3]
            guard (0xC0...0xEF).contains(streamId) else { continue } // audio or video PES
            let flags = bytes[offset + 7]
            let ptsDts = (flags >> 6) & 0x03
            guard ptsDts & 0x02 != 0 else { continue } // PTS present
            let ptsOffset = offset + 9
            let pts = readStamp(bytes, at: ptsOffset)
            if ptsDts == 0x03 {
                let dtsOffset = offset + 14
                body(ptsOffset, dtsOffset, pts, readStamp(bytes, at: dtsOffset))
            } else {
                body(ptsOffset, nil, pts, nil)
            }
        }
    }

    /// The 33-bit value in a 5-byte PTS/DTS field.
    private static func readStamp(_ bytes: [UInt8], at o: Int) -> Int64 {
        (Int64(bytes[o]) & 0x0E) << 29 | Int64(bytes[o + 1]) << 22 | (Int64(bytes[o + 2]) & 0xFE) << 14 | Int64(bytes[o + 3]) << 7 | Int64(bytes[o + 4]) >> 1
    }

    /// Writes a 33-bit value into a 5-byte PTS/DTS field, keeping the prefix nibble and marker bits.
    private static func writeStamp(_ bytes: inout [UInt8], at o: Int, prefix: UInt8, value: Int64) {
        bytes[o] = (prefix & 0xF0) | UInt8((value >> 29) & 0x0E) | 0x01
        bytes[o + 1] = UInt8((value >> 22) & 0xFF)
        bytes[o + 2] = UInt8((value >> 14) & 0xFE) | 0x01
        bytes[o + 3] = UInt8((value >> 7) & 0xFF)
        bytes[o + 4] = UInt8((value << 1) & 0xFE) | 0x01
    }

    /// Adds `delta` to the 33-bit base of every PCR carried in an adaptation field; the 9-bit
    /// extension and the reserved bits are left as they are.
    private static func shiftPcr(_ bytes: inout [UInt8], by delta: Int64) {
        var packet = 0
        while packet + packetSize <= bytes.count {
            let base = packet
            packet += packetSize
            guard bytes[base] == 0x47 else { continue }
            let control = (bytes[base + 3] >> 4) & 0x03
            guard control & 0x02 != 0 else { continue }     // adaptation field present
            let length = Int(bytes[base + 4])
            guard length >= 7, base + 5 < bytes.count, bytes[base + 5] & 0x10 != 0 else { continue } // PCR_flag
            let p = base + 6
            guard p + 5 < bytes.count else { continue }
            let pcrBase = Int64(bytes[p]) << 25 | Int64(bytes[p + 1]) << 17 | Int64(bytes[p + 2]) << 9 | Int64(bytes[p + 3]) << 1 | Int64(bytes[p + 4]) >> 7
            let shifted = add(pcrBase, delta)
            bytes[p] = UInt8((shifted >> 25) & 0xFF)
            bytes[p + 1] = UInt8((shifted >> 17) & 0xFF)
            bytes[p + 2] = UInt8((shifted >> 9) & 0xFF)
            bytes[p + 3] = UInt8((shifted >> 1) & 0xFF)
            bytes[p + 4] = (bytes[p + 4] & 0x7F) | UInt8((shifted & 0x01) << 7)
        }
    }
}
