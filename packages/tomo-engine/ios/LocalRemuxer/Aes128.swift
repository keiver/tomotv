//
//  Aes128.swift
//  TomoTV
//
//  AES-128-CBC decryption for HLS EXT-X-KEY METHOD=AES-128 segments. HLS pads the segment to the
//  16-byte block with PKCS7 (a TS segment is 188-byte aligned, never 16-byte aligned), so the
//  padding is stripped on decrypt to recover the exact transport stream.
//

import CommonCrypto
import Foundation

enum Aes128 {
    static let keySize = kCCKeySizeAES128
    static let blockSize = kCCBlockSizeAES128

    /// The plaintext of an AES-128-CBC resource, or nil when the key or IV is the wrong size, the
    /// input is not block-aligned, or the cipher rejects it.
    static func decryptCBC(_ data: Data, key: Data, iv: Data) -> Data? {
        guard key.count == keySize, iv.count == blockSize, !data.isEmpty, data.count % blockSize == 0 else { return nil }
        var out = Data(count: data.count + blockSize)
        var moved = 0
        let outCount = out.count
        let status = out.withUnsafeMutableBytes { outPtr in
            data.withUnsafeBytes { dataPtr in
                key.withUnsafeBytes { keyPtr in
                    iv.withUnsafeBytes { ivPtr in
                        CCCrypt(CCOperation(kCCDecrypt), CCAlgorithm(kCCAlgorithmAES), CCOptions(kCCOptionPKCS7Padding),
                                keyPtr.baseAddress, key.count, ivPtr.baseAddress,
                                dataPtr.baseAddress, data.count,
                                outPtr.baseAddress, outCount, &moved)
                    }
                }
            }
        }
        guard status == Int32(kCCSuccess) else { return nil }
        out.removeSubrange(moved..<out.count)
        return out
    }

    /// The 16-byte IV for a segment: the hex of an EXT-X-KEY IV attribute (`0x...`), else the media
    /// sequence number as a 128-bit big-endian value, the default the HLS spec defines.
    static func iv(attribute: String?, mediaSequence: Int) -> Data {
        if let attribute, let hex = parseHexIv(attribute) { return hex }
        var value = UInt64(bitPattern: Int64(mediaSequence)).bigEndian
        return Data(count: 8) + Data(bytes: &value, count: 8)
    }

    private static func parseHexIv(_ attribute: String) -> Data? {
        var hex = attribute.trimmingCharacters(in: .whitespaces)
        if hex.hasPrefix("0x") || hex.hasPrefix("0X") { hex = String(hex.dropFirst(2)) }
        guard hex.count == 32 else { return nil }
        var bytes = [UInt8]()
        var index = hex.startIndex
        while index < hex.endIndex {
            let next = hex.index(index, offsetBy: 2)
            guard let byte = UInt8(hex[index..<next], radix: 16) else { return nil }
            bytes.append(byte)
            index = next
        }
        return Data(bytes)
    }
}
