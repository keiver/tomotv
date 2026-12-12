import Foundation
import XCTest
@testable import TomoEngine

/// The MPEG-TS re-stamp: a fixed 90 kHz offset lands on every PTS, DTS and PCR, markers and the
/// 2^33 wrap intact, and packets that carry no timestamp are left byte for byte.
final class TsTimestampShiftTests: XCTestCase {
    private let pid: UInt16 = 0x100

    func testShiftsAPesPtsAndDts() {
        let pts: Int64 = 900_000
        let dts: Int64 = 896_400
        var bytes = pesPacket(pts: pts, dts: dts)
        let observed = TsTimestampShift.shift(&bytes, by: 180_000)
        XCTAssertEqual(observed.firstPts, pts)
        XCTAssertEqual(readStamp(bytes, at: pesStampOffset), pts + 180_000)
        XCTAssertEqual(readStamp(bytes, at: pesStampOffset + 5), dts + 180_000)
        XCTAssertEqual(bytes[pesStampOffset] & 0xF0, 0x30)      // PTS prefix nibble kept
        XCTAssertEqual(bytes[pesStampOffset + 5] & 0xF0, 0x10)  // DTS prefix nibble kept
        for marker in [pesStampOffset, pesStampOffset + 2, pesStampOffset + 4, pesStampOffset + 5, pesStampOffset + 7, pesStampOffset + 9] {
            XCTAssertEqual(bytes[marker] & 0x01, 0x01, "marker bit at \(marker)")
        }
    }

    func testShiftsAPcrBaseAndKeepsItsExtension() {
        let base: Int64 = 27_000_000
        var bytes = pcrPacket(base: base, ext: 0x1A3)
        TsTimestampShift.shift(&bytes, by: 90_000)
        XCTAssertEqual(readPcrBase(bytes), base + 90_000)
        XCTAssertEqual(readPcrExt(bytes), 0x1A3) // extension untouched
    }

    func testWrapsModuloTwoToThe33() {
        let modulus: Int64 = 0x2_0000_0000
        let pts = modulus - 10_000
        var bytes = pesPacket(pts: pts, dts: nil)
        TsTimestampShift.shift(&bytes, by: 30_000)
        XCTAssertEqual(readStamp(bytes, at: pesStampOffset), 20_000) // (modulus - 10_000 + 30_000) mod modulus
    }

    func testLeavesAPacketWithNoTimestampUntouched() {
        var bytes = paddingPacket()
        let before = bytes
        let observed = TsTimestampShift.shift(&bytes, by: 500_000)
        XCTAssertEqual(bytes, before)
        XCTAssertNil(observed.firstPts)
    }

    func testObserveReadsTheFirstPts() {
        let bytes = pesPacket(pts: 123_456, dts: nil)
        XCTAssertEqual(TsTimestampShift.observe(bytes).firstPts, 123_456)
    }

    // MARK: - synthetic packets

    private let pesStampOffset = 4 + 9 // TS header + PES header up to the PTS field

    private func pesPacket(pts: Int64, dts: Int64?) -> [UInt8] {
        var p: [UInt8] = [0x47, 0x40 | UInt8(pid >> 8), UInt8(pid & 0xFF), 0x10]
        p += [0x00, 0x00, 0x01, 0xE0, 0x00, 0x00] // PES start, video stream id, length 0
        if let dts {
            p += [0x80, 0xC0, 0x0A]               // marker, PTS+DTS flags, header length 10
            p += stamp(prefix: 0x3, pts)
            p += stamp(prefix: 0x1, dts)
        } else {
            p += [0x80, 0x80, 0x05]               // marker, PTS flag, header length 5
            p += stamp(prefix: 0x2, pts)
        }
        return pad(p)
    }

    private func pcrPacket(base: Int64, ext: Int64) -> [UInt8] {
        var p: [UInt8] = [0x47, 0x40 | UInt8(pid >> 8), UInt8(pid & 0xFF), 0x20]
        p += [0x07, 0x10] // adaptation length 7, PCR flag
        let b0 = UInt8((base >> 25) & 0xFF)
        let b1 = UInt8((base >> 17) & 0xFF)
        let b2 = UInt8((base >> 9) & 0xFF)
        let b3 = UInt8((base >> 1) & 0xFF)
        let baseLow: UInt8 = UInt8((base & 0x01) << 7)
        let extHigh: UInt8 = UInt8((ext >> 8) & 0x01)
        let b4: UInt8 = baseLow | 0x7E | extHigh
        let b5 = UInt8(ext & 0xFF)
        p += [b0, b1, b2, b3, b4, b5]
        return pad(p)
    }

    private func paddingPacket() -> [UInt8] {
        pad([0x47, 0x1F, 0xFF, 0x10]) // PID 0x1FFF, payload only, no PES
    }

    private func pad(_ p: [UInt8]) -> [UInt8] { p + Array(repeating: 0xFF, count: 188 - p.count) }

    private func stamp(prefix: UInt8, _ v: Int64) -> [UInt8] {
        let top: UInt8 = (prefix << 4) | (UInt8((v >> 30) & 0x07) << 1) | 0x01
        let b1 = UInt8((v >> 22) & 0xFF)
        let b2: UInt8 = (UInt8((v >> 15) & 0x7F) << 1) | 0x01
        let b3 = UInt8((v >> 7) & 0xFF)
        let b4: UInt8 = (UInt8(v & 0x7F) << 1) | 0x01
        return [top, b1, b2, b3, b4]
    }

    private func readStamp(_ b: [UInt8], at o: Int) -> Int64 {
        (Int64(b[o]) & 0x0E) << 29 | Int64(b[o + 1]) << 22 | (Int64(b[o + 2]) & 0xFE) << 14 | Int64(b[o + 3]) << 7 | Int64(b[o + 4]) >> 1
    }

    private func readPcrBase(_ b: [UInt8]) -> Int64 {
        let p = 6
        return Int64(b[p]) << 25 | Int64(b[p + 1]) << 17 | Int64(b[p + 2]) << 9 | Int64(b[p + 3]) << 1 | Int64(b[p + 4]) >> 7
    }

    private func readPcrExt(_ b: [UInt8]) -> Int64 {
        let p = 6
        return (Int64(b[p + 4]) & 0x01) << 8 | Int64(b[p + 5])
    }
}
