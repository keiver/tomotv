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
        var discontinuitySequence: Int
        let mediaSequence: Int
        let programDate: Date?
        let key: Key?
    }

    let targetDuration: Double
    let segments: [Segment]

    /// This read numbered on from an earlier one: a segment both list keeps its number, and a read sharing none opens a new one.
    func continuing(_ earlier: LiveMediaPlaylist?) -> LiveMediaPlaylist {
        guard let earlier, let last = earlier.segments.last, let first = segments.first else { return self }
        let shift = shared(with: earlier).map { $0.known.discontinuitySequence - $0.read.discontinuitySequence }
            ?? last.discontinuitySequence + 1 - first.discontinuitySequence
        guard shift != 0 else { return self }
        var moved = segments
        for index in moved.indices { moved[index].discontinuitySequence += shift }
        return LiveMediaPlaylist(targetDuration: targetDuration, segments: moved)
    }

    /// A segment both reads list: by number and address, then by an address each lists once, then by number alone.
    private func shared(with earlier: LiveMediaPlaylist) -> (read: Segment, known: Segment)? {
        let numbered = Dictionary(earlier.segments.map { ($0.mediaSequence, $0) }) { known, _ in known }
        let pairs = segments.compactMap { segment in numbered[segment.mediaSequence].map { (read: segment, known: $0) } }
        if let same = pairs.first(where: { $0.read.url == $0.known.url }) { return same }
        let once = Dictionary(grouping: segments, by: \.url).filter { $0.value.count == 1 }
        let known = Dictionary(grouping: earlier.segments, by: \.url).filter { $0.value.count == 1 }
        if let moved = segments.first(where: { once[$0.url] != nil && known[$0.url] != nil }), let match = known[moved.url]?.first {
            return (moved, match)
        }
        return pairs.first
    }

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
