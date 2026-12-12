import Libavutil
import XCTest

@testable import TomoEngine

/// A playlist's segments through the layout that keeps them on the packet ids of its first segment.
final class TsLayoutTests: XCTestCase {
    private struct Listed {
        let type: UInt8
        let pid: Int
    }

    private let h264: UInt8 = 0x1B
    private let aac: UInt8 = 0x0F
    private let ac3: UInt8 = 0x81

    func testASegmentOnTheFirstSegmentsIdsIsLeftAsItCame() {
        let layout = TsLayout(dropsAudio: false)
        XCTAssertEqual(layout.rewrite(packet(pid: 0x50, counter: 0, fill: 0x11)), .asItCame) // no tables yet
        let segment = tables(map: 0x20, clock: 0x50, [Listed(type: h264, pid: 0x50), Listed(type: aac, pid: 0x51)]) + packet(pid: 0x50, counter: 1, fill: 0x11)
        XCTAssertEqual(layout.rewrite(segment), .asItCame)
        XCTAssertEqual(layout.rewrite(segment), .asItCame)
    }

    func testASegmentOnOtherIdsIsRenumberedOntoTheFirstSegmentsIds() {
        let layout = TsLayout(dropsAudio: false)
        let first = [Listed(type: h264, pid: 0x50), Listed(type: aac, pid: 0x51)]
        XCTAssertEqual(layout.rewrite(tables(map: 0x20, clock: 0x50, first) + packet(pid: 0x50, counter: 0, fill: 0x11)), .asItCame)

        let other = tables(map: 0x100, clock: 0x102, [Listed(type: aac, pid: 0x101), Listed(type: h264, pid: 0x102)])
            + packet(pid: 0x101, counter: 3, fill: 0xB2) + packet(pid: 0x102, counter: 7, fill: 0xA1) + packet(pid: 0x1FFF, counter: 0, fill: 0xFF)
        let onFirstIds = tables(map: 0x20, clock: 0x50, first) + packet(pid: 0x51, counter: 3, fill: 0xB2) + packet(pid: 0x50, counter: 7, fill: 0xA1)
        XCTAssertEqual(layout.rewrite(other), .renumbered(onFirstIds))
    }

    func testAVideoPlaylistWhoseAudioHasItsOwnPlaylistsLeavesOutAudioPackagedWithTheVideo() {
        let layout = TsLayout(dropsAudio: true)
        let show = [Listed(type: h264, pid: 0x50)]
        XCTAssertEqual(layout.rewrite(tables(map: 0x20, clock: 0x50, show) + packet(pid: 0x50, counter: 0, fill: 0x11)), .asItCame)

        let ad = tables(map: 0x100, clock: 0x102, [Listed(type: aac, pid: 0x101), Listed(type: h264, pid: 0x102)])
            + packet(pid: 0x101, counter: 3, fill: 0xB2) + packet(pid: 0x102, counter: 7, fill: 0xA1)
        XCTAssertEqual(layout.rewrite(ad), .renumbered(tables(map: 0x20, clock: 0x50, show) + packet(pid: 0x50, counter: 7, fill: 0xA1)))
    }

    func testAPlaylistThatOpensOnASegmentWithAudioToLeaveOutListsItsVideoAlone() {
        let layout = TsLayout(dropsAudio: true)
        let ad = tables(map: 0x100, clock: 0x101, [Listed(type: aac, pid: 0x101), Listed(type: h264, pid: 0x102)])
            + packet(pid: 0x101, counter: 3, fill: 0xB2) + packet(pid: 0x102, counter: 7, fill: 0xA1)
        guard case .renumbered(let served) = layout.rewrite(ad) else { return XCTFail("the opening segment was not rewritten") }
        guard case .program(let program, _, let map) = TsLayout.tables(in: served) else { return XCTFail("the served segment has no tables") }
        XCTAssertEqual(program.streams.map(\.pid), [0x102])
        XCTAssertEqual(program.clockPid, 0x1FFF) // the clock was on the audio left out
        XCTAssertEqual(av_crc(av_crc_get_table(AV_CRC_32_IEEE), UInt32.max, map, map.count), 0) // the check FFmpeg's mpegts.c runs on a section
        XCTAssertEqual(served.count, 3 * 188)
        XCTAssertEqual(Array(served.suffix(188)), packet(pid: 0x102, counter: 7, fill: 0xA1))

        let show = tables(map: 0x20, clock: 0x50, [Listed(type: h264, pid: 0x50)]) + packet(pid: 0x50, counter: 1, fill: 0x11)
        guard case .renumbered(let next) = layout.rewrite(show) else { return XCTFail("the next period was not renumbered") }
        XCTAssertEqual(Array(next.suffix(188)), packet(pid: 0x102, counter: 1, fill: 0x11))
    }

    func testASegmentInAnotherCodecOrWithSeveralProgramsCannotBeRead() {
        let first = tables(map: 0x20, clock: 0x50, [Listed(type: h264, pid: 0x50), Listed(type: aac, pid: 0x51)])
        let otherCodec = TsLayout(dropsAudio: false)
        XCTAssertEqual(otherCodec.rewrite(first), .asItCame)
        XCTAssertEqual(otherCodec.rewrite(tables(map: 0x100, clock: 0x102, [Listed(type: ac3, pid: 0x101), Listed(type: h264, pid: 0x102)])), .cannot)

        let severalPrograms = TsLayout(dropsAudio: false)
        XCTAssertEqual(severalPrograms.rewrite(first), .asItCame)
        XCTAssertEqual(severalPrograms.rewrite(association(maps: [0x20, 0x30])), .cannot)
    }

    private func packet(pid: Int, counter: UInt8, fill: UInt8) -> [UInt8] {
        [0x47, 0x40 | UInt8(pid >> 8), UInt8(pid & 0xFF), 0x10 | counter] + [UInt8](repeating: fill, count: 184)
    }

    private func sectionPacket(pid: Int, _ section: [UInt8]) -> [UInt8] {
        var body = section
        body[2] = UInt8(body.count - 3 + 4)
        let crc = av_crc(av_crc_get_table(AV_CRC_32_IEEE), UInt32.max, body, body.count)
        body += [UInt8(crc & 0xFF), UInt8((crc >> 8) & 0xFF), UInt8((crc >> 16) & 0xFF), UInt8(crc >> 24)]
        let packet: [UInt8] = [0x47, 0x40 | UInt8(pid >> 8), UInt8(pid & 0xFF), 0x10, 0x00] + body
        return packet + [UInt8](repeating: 0xFF, count: 188 - packet.count)
    }

    private func association(maps: [Int]) -> [UInt8] {
        var section: [UInt8] = [0x00, 0xB0, 0x00, 0x00, 0x01, 0xC1, 0x00, 0x00]
        for (number, pid) in maps.enumerated() { section += [0x00, UInt8(number + 1), 0xE0 | UInt8(pid >> 8), UInt8(pid & 0xFF)] }
        return sectionPacket(pid: 0, section)
    }

    private func tables(map: Int, clock: Int, _ streams: [Listed]) -> [UInt8] {
        var section: [UInt8] = [0x02, 0xB0, 0x00, 0x00, 0x01, 0xC1, 0x00, 0x00, 0xE0 | UInt8(clock >> 8), UInt8(clock & 0xFF), 0xF0, 0x00]
        for stream in streams { section += [stream.type, 0xE0 | UInt8(stream.pid >> 8), UInt8(stream.pid & 0xFF), 0xF0, 0x00] }
        return association(maps: [map]) + sectionPacket(pid: map, section)
    }
}
