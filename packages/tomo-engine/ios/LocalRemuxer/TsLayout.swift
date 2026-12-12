//
//  TsLayout.swift
//  TomoTV
//
//  Keeps an MPEG-TS playlist on the packet ids of its first segment. A period packaged with other
//  ids is renumbered onto them, stream by stream (same kind, same place among its kind), behind the
//  first segment's own tables. A segment already on them is left as it came.
//

import Foundation

final class TsLayout {
    enum Kind: Hashable {
        case video
        case audio
        case other(UInt8)
    }

    struct Stream: Equatable {
        let kind: Kind
        let streamType: UInt8
        let pid: Int
        let descriptors: [UInt8]
    }

    struct Program: Equatable {
        let mapPid: Int
        let clockPid: Int
        let streams: [Stream]
    }

    enum Tables {
        case none
        case severalPrograms
        case program(Program, association: [UInt8], map: [UInt8])
    }

    enum Outcome: Equatable {
        case asItCame
        case renumbered([UInt8])
        case cannot
    }

    private static let packetSize = 188
    private static let noPid = 0x1FFF

    private let dropsAudio: Bool
    private let lock = NSLock()
    private var reference: Program?
    private var referenceTables: [(pid: Int, section: [UInt8])] = []
    private var mapping: [Int: Int] = [:]
    private var leavesAsItCame = true
    private var tableCounters: [Int: UInt8] = [:]

    /// `dropsAudio`: a video playlist whose audio comes from audio playlists alone leaves out audio packaged with the video.
    init(dropsAudio: Bool) {
        self.dropsAudio = dropsAudio
    }

    /// `cannot`: the segment lists several programs, none of the first segment's streams, or one in another codec.
    func rewrite(_ bytes: [UInt8]) -> Outcome {
        lock.lock()
        defer { lock.unlock() }
        switch Self.tables(in: bytes) {
        case .none:
            break
        case .severalPrograms:
            return reference == nil ? .asItCame : .cannot
        case .program(let program, let association, let map):
            let kept = dropsAudio ? program.streams.filter { $0.kind != .audio } : program.streams
            if reference == nil {
                guard !kept.isEmpty else { return .asItCame }
                let clockLeftOut = program.streams.contains { $0.pid == program.clockPid } && !kept.contains { $0.pid == program.clockPid }
                let first = Program(mapPid: program.mapPid, clockPid: clockLeftOut ? Self.noPid : program.clockPid, streams: kept)
                reference = first
                referenceTables = [(0, association), (program.mapPid, kept == program.streams ? map : Self.programMap(first, like: map))]
            }
            guard let reference, let mapped = Self.map(kept, onto: reference.streams), !mapped.isEmpty else { return .cannot }
            mapping = mapped
            leavesAsItCame = kept == program.streams && mapped.allSatisfy { $0.key == $0.value }
        }
        guard reference != nil, !leavesAsItCame else { return .asItCame }

        var out: [UInt8] = []
        out.reserveCapacity(bytes.count + 2 * Self.packetSize)
        for table in referenceTables { appendSection(table.section, pid: table.pid, to: &out) }
        var packet = 0
        while packet + Self.packetSize <= bytes.count {
            let base = packet
            packet += Self.packetSize
            guard bytes[base] == 0x47, let target = mapping[Self.pid(bytes, base)] else { continue }
            let start = out.count
            out += bytes[base..<base + Self.packetSize]
            out[start + 1] = (out[start + 1] & 0xE0) | UInt8(target >> 8)
            out[start + 2] = UInt8(target & 0xFF)
        }
        return .renumbered(out)
    }

    /// The one program the segment's tables describe, with the two sections as they came.
    static func tables(in bytes: [UInt8]) -> Tables {
        guard let association = section(on: 0, in: bytes), association.count >= 12, association[0] == 0x00 else { return .none }
        var mapPids: [Int] = []
        var entry = 8
        while entry + 4 <= association.count - 4 {
            if association[entry] != 0 || association[entry + 1] != 0 {
                mapPids.append(Int(association[entry + 2] & 0x1F) << 8 | Int(association[entry + 3]))
            }
            entry += 4
        }
        guard mapPids.count <= 1 else { return .severalPrograms }
        guard let mapPid = mapPids.first, let map = section(on: mapPid, in: bytes), map.count >= 16, map[0] == 0x02 else { return .none }
        let end = map.count - 4
        let clock = Int(map[8] & 0x1F) << 8 | Int(map[9])
        var i = 12 + (Int(map[10] & 0x0F) << 8 | Int(map[11]))
        guard i <= end else { return .none }
        var streams: [Stream] = []
        while i + 5 <= end {
            let streamType = map[i]
            let pid = Int(map[i + 1] & 0x1F) << 8 | Int(map[i + 2])
            let length = Int(map[i + 3] & 0x0F) << 8 | Int(map[i + 4])
            guard i + 5 + length <= end else { break }
            let descriptors = Array(map[(i + 5)..<(i + 5 + length)])
            streams.append(Stream(kind: kind(streamType: streamType, descriptors: descriptors), streamType: streamType, pid: pid, descriptors: descriptors))
            i += 5 + length
        }
        return .program(Program(mapPid: mapPid, clockPid: clock, streams: streams), association: association, map: map)
    }

    private static func kind(streamType: UInt8, descriptors: [UInt8]) -> Kind {
        switch streamType {
        case 0x01, 0x02, 0x10, 0x1B, 0x24, 0x33: return .video
        case 0x03, 0x04, 0x0F, 0x11, 0x81, 0x87: return .audio
        case 0x06:
            // Private data is audio when it carries the AC-3 (0x6A) or E-AC-3 (0x7A) descriptor.
            var i = 0
            while i + 2 <= descriptors.count {
                if descriptors[i] == 0x6A || descriptors[i] == 0x7A { return .audio }
                i += 2 + Int(descriptors[i + 1])
            }
            return .other(streamType)
        default: return .other(streamType)
        }
    }

    /// Each stream's id by the id of the first segment's stream of its kind and place; nil when that one is in another codec.
    private static func map(_ streams: [Stream], onto slots: [Stream]) -> [Int: Int]? {
        var mapped: [Int: Int] = [:]
        var taken: [Kind: Int] = [:]
        for stream in streams {
            let place = taken[stream.kind, default: 0]
            taken[stream.kind] = place + 1
            let ofKind = slots.filter { $0.kind == stream.kind }
            guard place < ofKind.count else { continue }
            guard ofKind[place].streamType == stream.streamType else { return nil }
            mapped[stream.pid] = ofKind[place].pid
        }
        return mapped
    }

    private static func pid(_ bytes: [UInt8], _ base: Int) -> Int {
        Int(bytes[base + 1] & 0x1F) << 8 | Int(bytes[base + 2])
    }

    /// The first whole section carried on `pid`, its CRC included.
    private static func section(on pid: Int, in bytes: [UInt8]) -> [UInt8]? {
        var collected: [UInt8] = []
        var needed = -1
        var packet = 0
        while packet + packetSize <= bytes.count {
            let base = packet
            packet += packetSize
            guard bytes[base] == 0x47, self.pid(bytes, base) == pid else { continue }
            let control = (bytes[base + 3] >> 4) & 0x03
            guard control & 0x01 != 0 else { continue }
            var offset = base + 4
            if control & 0x02 != 0 { offset += 1 + Int(bytes[base + 4]) }
            let end = base + packetSize
            guard offset < end else { continue }
            let starts = bytes[base + 1] & 0x40 != 0
            if needed < 0 {
                guard starts else { continue }
                offset += 1 + Int(bytes[offset])
                guard offset + 3 <= end else { continue }
                needed = 3 + (Int(bytes[offset + 1] & 0x0F) << 8 | Int(bytes[offset + 2]))
            } else if starts {
                offset += 1
            }
            guard offset < end else { continue }
            collected += bytes[offset..<min(end, offset + needed - collected.count)]
            if collected.count >= needed { return collected }
        }
        return nil
    }

    /// `original` listing `program`'s streams alone.
    private static func programMap(_ program: Program, like original: [UInt8]) -> [UInt8] {
        let infoEnd = 12 + (Int(original[10] & 0x0F) << 8 | Int(original[11]))
        var body = Array(original[0..<8])
        body += [0xE0 | UInt8(program.clockPid >> 8), UInt8(program.clockPid & 0xFF)]
        body += original[10..<infoEnd]
        for stream in program.streams {
            body += [stream.streamType, 0xE0 | UInt8(stream.pid >> 8), UInt8(stream.pid & 0xFF),
                     0xF0 | UInt8(stream.descriptors.count >> 8), UInt8(stream.descriptors.count & 0xFF)]
            body += stream.descriptors
        }
        let length = body.count - 3 + 4
        body[1] = (original[1] & 0xF0) | UInt8(length >> 8)
        body[2] = UInt8(length & 0xFF)
        // CRC-32/MPEG-2 over the section.
        var crc: UInt32 = 0xFFFF_FFFF
        for byte in body {
            crc ^= UInt32(byte) << 24
            for _ in 0..<8 { crc = crc & 0x8000_0000 != 0 ? (crc << 1) ^ 0x04C1_1DB7 : crc << 1 }
        }
        return body + [UInt8(crc >> 24), UInt8((crc >> 16) & 0xFF), UInt8((crc >> 8) & 0xFF), UInt8(crc & 0xFF)]
    }

    private func appendSection(_ section: [UInt8], pid: Int, to out: inout [UInt8]) {
        var sent = 0
        while sent < section.count {
            let first = sent == 0
            let counter = ((tableCounters[pid] ?? 15) + 1) & 0x0F
            tableCounters[pid] = counter
            out += [0x47, (first ? 0x40 : 0x00) | UInt8(pid >> 8), UInt8(pid & 0xFF), 0x10 | counter]
            if first { out.append(0x00) }
            let room = Self.packetSize - (first ? 5 : 4)
            let chunk = min(room, section.count - sent)
            out += section[sent..<sent + chunk]
            out += [UInt8](repeating: 0xFF, count: room - chunk)
            sent += chunk
        }
    }
}
