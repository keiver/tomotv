//
//  LiveMediaPlaylist.swift
//  TomoTV
//
//  Parses an HLS media playlist into its segments, each carrying the state the live feed needs to
//  rebuild one continuous timeline: its discontinuity sequence number, its EXT-X-PROGRAM-DATE-TIME,
//  its EXT-X-KEY and its media sequence number.
//

import Foundation

struct LiveMediaPlaylist {
    struct Key: Equatable {
        let method: String
        let uri: String?
        let iv: String?
    }

    struct Segment: Equatable {
        let url: String
        let duration: Double
        /// EXT-X-DISCONTINUITY-SEQUENCE plus the EXT-X-DISCONTINUITY tags before this segment.
        let discontinuitySequence: Int
        let mediaSequence: Int
        let programDate: Date?
        let key: Key?
    }

    let targetDuration: Double
    let segments: [Segment]

    private static let dateParser: ISO8601DateFormatter = {
        let parser = ISO8601DateFormatter()
        parser.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return parser
    }()

    private static let plainDateParser: ISO8601DateFormatter = {
        let parser = ISO8601DateFormatter()
        parser.formatOptions = [.withInternetDateTime]
        return parser
    }()

    static func parse(_ text: String, base: URL) -> LiveMediaPlaylist {
        var segments: [Segment] = []
        var target = 0.0
        var mediaSequence = 0
        var discontinuitySequence = 0
        var duration = 0.0
        var pendingDate: Date?
        var key: Key?

        for raw in text.split(whereSeparator: \.isNewline) {
            let line = raw.trimmingCharacters(in: .whitespaces)
            if line.isEmpty { continue }
            if line.hasPrefix("#EXT-X-TARGETDURATION:") {
                target = Double(line.dropFirst("#EXT-X-TARGETDURATION:".count)) ?? target
            } else if line.hasPrefix("#EXT-X-MEDIA-SEQUENCE:") {
                mediaSequence = Int(line.dropFirst("#EXT-X-MEDIA-SEQUENCE:".count)) ?? 0
            } else if line.hasPrefix("#EXT-X-DISCONTINUITY-SEQUENCE:") {
                discontinuitySequence = Int(line.dropFirst("#EXT-X-DISCONTINUITY-SEQUENCE:".count)) ?? 0
            } else if line == "#EXT-X-DISCONTINUITY" {
                discontinuitySequence += 1
            } else if line.hasPrefix("#EXT-X-PROGRAM-DATE-TIME:") {
                let value = String(line.dropFirst("#EXT-X-PROGRAM-DATE-TIME:".count))
                pendingDate = dateParser.date(from: value) ?? plainDateParser.date(from: value)
            } else if line.hasPrefix("#EXTINF:") {
                let value = line.dropFirst("#EXTINF:".count).split(separator: ",").first.map(String.init) ?? ""
                duration = Double(value) ?? 0
            } else if line.hasPrefix("#EXT-X-KEY:") {
                key = parseKey(String(line.dropFirst("#EXT-X-KEY:".count)), base: base)
            } else if !line.hasPrefix("#") {
                let url = URL(string: line, relativeTo: base)?.absoluteString ?? line
                segments.append(Segment(url: url, duration: duration, discontinuitySequence: discontinuitySequence,
                                        mediaSequence: mediaSequence + segments.count, programDate: pendingDate, key: key))
                // RFC 8216 6.3.3: a segment without its own date tag takes the last tagged date, carried forward.
                pendingDate = pendingDate?.addingTimeInterval(duration)
                duration = 0
            }
        }
        return LiveMediaPlaylist(targetDuration: target, segments: segments)
    }

    private static func parseKey(_ attributes: String, base: URL) -> Key? {
        let method = LiveVariantPicker.attribute("METHOD", in: attributes) ?? "NONE"
        if method == "NONE" { return nil }
        let uri = LiveVariantPicker.attribute("URI", in: attributes).flatMap { URL(string: $0, relativeTo: base)?.absoluteString }
        return Key(method: method, uri: uri, iv: LiveVariantPicker.attribute("IV", in: attributes))
    }
}
