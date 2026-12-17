import CommonCrypto
import Foundation
import XCTest
@testable import TomoEngine

/// AES-128-CBC decrypt for HLS segments: a 188-byte transport payload (not 16-byte aligned, so
/// PKCS7 padding is in play) round-trips, a wrong-size key is refused, and the IV follows the spec.
final class Aes128Tests: XCTestCase {
    private let key = Data((0..<16).map { UInt8($0 + 1) })
    private let iv = Data((0..<16).map { UInt8($0) })

    func testDecryptsAPkcs7PaddedTransportPayload() {
        let plain = Data((0..<188).map { UInt8($0 & 0xFF) })
        let cipher = encrypt(plain, key: key, iv: iv)
        XCTAssertEqual(cipher.count, 192) // 188 padded up to the next 16-byte block
        XCTAssertEqual(Aes128.decryptCBC(cipher, key: key, iv: iv), plain)
    }

    func testRefusesAWrongSizeKey() {
        let cipher = encrypt(Data(repeating: 0, count: 16), key: key, iv: iv)
        XCTAssertNil(Aes128.decryptCBC(cipher, key: Data(repeating: 0, count: 8), iv: iv))
    }

    func testIvFromHexAttribute() {
        let parsed = Aes128.iv(attribute: "0x000102030405060708090A0B0C0D0E0F", mediaSequence: 99)
        XCTAssertEqual(parsed, Data((0..<16).map { UInt8($0) }))
    }

    func testIvFromMediaSequenceWhenNoAttribute() {
        let parsed = Aes128.iv(attribute: nil, mediaSequence: 5)
        XCTAssertEqual(parsed, Data(repeating: 0, count: 15) + Data([0x05]))
    }

    private func encrypt(_ data: Data, key: Data, iv: Data) -> Data {
        var out = Data(count: data.count + kCCBlockSizeAES128)
        var moved = 0
        let outCount = out.count
        let status = out.withUnsafeMutableBytes { outPtr in
            data.withUnsafeBytes { dataPtr in
                key.withUnsafeBytes { keyPtr in
                    iv.withUnsafeBytes { ivPtr in
                        CCCrypt(CCOperation(kCCEncrypt), CCAlgorithm(kCCAlgorithmAES), CCOptions(kCCOptionPKCS7Padding),
                                keyPtr.baseAddress, key.count, ivPtr.baseAddress,
                                dataPtr.baseAddress, data.count,
                                outPtr.baseAddress, outCount, &moved)
                    }
                }
            }
        }
        XCTAssertEqual(status, Int32(kCCSuccess))
        out.removeSubrange(moved..<out.count)
        return out
    }
}
