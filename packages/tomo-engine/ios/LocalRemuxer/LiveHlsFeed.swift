//
//  LiveHlsFeed.swift
//  TomoTV
//
//  The engine's own HLS client for a live channel. For the one video rendition and each audio
//  rendition it fetches the provider's media playlist, decrypts the MPEG-TS segments (AES-128),
//  keeps them on the packet ids of the playlist's first segment, and
//  re-stamps them onto one continuous timeline across EXT-X-DISCONTINUITY, anchored on
//  PROGRAM-DATE-TIME so video and audio stay aligned. It serves loopback media playlists (keys and
//  discontinuities stripped) and the re-stamped segments, so FFmpeg demuxes one clean input.
//  MPEG-TS only; an fMP4 (EXT-X-MAP) or otherwise unhandled playlist is served through instead.
//

import Foundation

final class LiveHlsFeed {
    /// The loopback id of the video rendition; audio renditions are "la0", "la1", ...
    static let videoId = "lv"

    private let headers: [String: String]
    private let continuity = LiveContinuity()
    private let lock = NSLock()

    private var sourceURLs: [String: URL] = [:]
    private var parsed: [String: LiveMediaPlaylist] = [:]
    private var builtPlaylist: [String: String] = [:]
    private var playlistFetchedAt: [String: Date] = [:]
    private var keyCache: [String: Data] = [:]
    private var segmentCache: [String: [Int: Data]] = [:]
    private var segmentOrder: [String: [Int]] = [:]
    // Actual re-stamped video PTS and provider date, bounded by the TS cache.
    private var videoDates: [Int: (seconds: Double, date: Date)] = [:]
    private var discontinuityStarts: [Int: Int64] = [:] // video discontinuity -> output start (90 kHz)
    private var lastServed: [String: Int] = [:] // id -> the highest media sequence handed to FFmpeg
    private var holeEnds: [Int64] = [] // output start (90 kHz) of each segment served after a skipped one, any rendition
    private var reStamp: [String: Bool] = [:] // id -> owns the chain (re-stamp) vs serve through
    private var awaitsDiscontinuity: Set<String> = [] // served through, owned from the read that shows a discontinuity
    private var carried: [String: Int] = [:] // id -> the discontinuity FFmpeg was reading off the origin when the feed took the playlist
    private var layouts: [String: TsLayout] = [:]
    private var servesAsItCame = false // set by a segment its playlist's first ids cannot carry, for every playlist

    // FFmpeg's input counter only sees the loopback master during open.
    private var downloaded: Int64 = 0
    var segmentBytesRead: Int64 {
        lock.lock()
        defer { lock.unlock() }
        return downloaded
    }

    var videoTargetDuration: Int? {
        lock.lock()
        defer { lock.unlock() }
        guard let target = parsed[Self.videoId]?.targetDuration, target > 0 else { return nil }
        return Int(exactly: target)
    }

    private let segmentCacheLimit = 12

    /// One reused session for every origin fetch, so connections stay alive across segments; its idle
    /// timeout is tight and its total generous, so a slow but progressing segment finishes, not cancelled.
    private let session: URLSession = {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 10
        configuration.timeoutIntervalForResource = 20
        return URLSession(configuration: configuration)
    }()

    init(headers: [String: String]) {
        self.headers = headers
    }

    deinit {
        session.invalidateAndCancel()
    }

    /// Registers a rendition's provider URL under a loopback id ("lv", "la0", ...).
    func addRendition(id: String, sourceURL: URL) {
        lock.lock()
        sourceURLs[id] = sourceURL
        lock.unlock()
    }

    /// Whether the feed re-stamps the video rendition (a discontinuity to absorb), as opposed to
    /// serving the origin's playlist through: from the read of the video playlist that first shows one.
    func isRestamping() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return reStamp[Self.videoId] == true
    }

    /// The media playlist for a rendition. When it carries a discontinuity the feed owns the chain:
    /// its segments are renamed to `<id>-<mediaSequence>.ts` and its keys and discontinuities are
    /// stripped (the feed decrypts and re-stamps). Otherwise the origin's playlist is served through
    /// with its URLs made absolute, so FFmpeg fetches the origin directly, exactly as before.
    func mediaPlaylistResponse(id: String) -> Data? {
        lock.lock()
        let source = sourceURLs[id]
        let fetchedAt = playlistFetchedAt[id]
        let cached = builtPlaylist[id]
        lock.unlock()
        guard let source else { return nil }
        if let cached, let fetchedAt, Date().timeIntervalSince(fetchedAt) < 1 { return Data(cached.utf8) }

        let plStart = Date()
        guard case .status(200..<300, let landed, let body) = EndpointProbe.request(source, headers: headers, keepBody: true, timeout: 5, session: session),
              let text = body.flatMap({ String(data: $0, encoding: .utf8) }) else {
            NSLog("[LiveHlsFeed] playlist %@ fetch failed after %.2fs, serving cached (origin window not advancing)", id, Date().timeIntervalSince(plStart))
            return cached.map { Data($0.utf8) }
        }
        let plTook = Date().timeIntervalSince(plStart)
        if plTook > 2 { NSLog("[LiveHlsFeed] playlist %@ fetch slow %.2fs", id, plTook) }
        let base = landed ?? source
        let read = LiveMediaPlaylist.parse(text, base: base)
        lock.lock()
        let earlier = parsed[id]
        let playlist = read.continuing(earlier)
        let marked = Self.needsRestamp(text, playlist: playlist)
        var owns = reStamp[id] ?? marked
        if reStamp[id] == nil, !owns, Self.canRestamp(text, playlist: playlist) { awaitsDiscontinuity.insert(id) }
        let takes = !owns && marked && awaitsDiscontinuity.contains(id)
        var anchorsOnDates = carried.isEmpty
        reStamp[id] = owns
        lock.unlock()
        if takes {
            // FFmpeg was handed the earlier read: the last listed segment of the discontinuity it ended in gives the packet ids and clock to carry on.
            let number = earlier?.segments.last?.discontinuitySequence
            if let number, let last = playlist.segments.last(where: { $0.discontinuitySequence == number }) {
                guard take(id: id, carrying: number, last: last) else { return cached.map { Data($0.utf8) } }
                owns = true
                anchorsOnDates = false
            } else {
                lock.lock()
                awaitsDiscontinuity.remove(id)
                lock.unlock()
            }
        }
        let built: String
        if owns {
            if anchorsOnDates { continuity.setAnchorIfNeeded(playlist.segments.first?.programDate) }
            built = Self.loopbackPlaylist(playlist, id: id)
        } else {
            built = Self.absolutised(text, base: base)
        }
        lock.lock()
        parsed[id] = playlist
        builtPlaylist[id] = built
        playlistFetchedAt[id] = Date()
        lock.unlock()
        return Data(built.utf8)
    }

    /// A decrypted, re-stamped segment, or nil when it is no longer in the live window. Only a
    /// re-stamped rendition reaches here; a served-through one lists absolute origin URLs instead.
    func segmentResponse(id: String, mediaSequence: Int) -> Data? {
        lock.lock()
        let hit = segmentCache[id]?[mediaSequence]
        let owns = reStamp[id] == true
        let segment = parsed[id]?.segments.first { $0.mediaSequence == mediaSequence }
        lock.unlock()
        guard let data = hit ?? (owns ? segment.flatMap { restamped($0, id: id) } : nil) else { return nil }
        let start = TsTimestampShift.observe([UInt8](data)).firstPts
        lock.lock()
        if let last = lastServed[id], mediaSequence > last + 1, let start {
            holeEnds.append(start)
            NSLog("[LiveHlsFeed] %@ skipped %d segment(s) before %d", id, mediaSequence - last - 1, mediaSequence)
        }
        lastServed[id] = max(lastServed[id] ?? mediaSequence, mediaSequence)
        lock.unlock()
        return data
    }

    private func take(id: String, carrying number: Int, last: LiveMediaPlaylist.Segment) -> Bool {
        lock.lock()
        carried[id] = number
        lock.unlock()
        let read = restamped(last, id: id) != nil
        lock.lock()
        if read {
            reStamp[id] = true
            awaitsDiscontinuity.remove(id)
        } else {
            carried[id] = nil
        }
        lock.unlock()
        if read { NSLog("[LiveHlsFeed] takes playlist %@ after segment %d, served through until here", id, last.mediaSequence) }
        return read
    }

    private func restamped(_ segment: LiveMediaPlaylist.Segment, id: String) -> Data? {
        let mediaSequence = segment.mediaSequence
        guard let url = URL(string: segment.url) else { return nil }
        let segStart = Date()
        guard case .status(200..<300, _, let body) = EndpointProbe.request(url, headers: headers, keepBody: true, timeout: 10, session: session),
              var payload = body else {
            NSLog("[LiveHlsFeed] segment %@-%d fetch FAILED after %.2fs", id, mediaSequence, Date().timeIntervalSince(segStart))
            return nil
        }
        lock.lock()
        downloaded += Int64(payload.count)
        lock.unlock()
        let segTook = Date().timeIntervalSince(segStart)
        if segTook > 2 { NSLog("[LiveHlsFeed] segment %@-%d fetch slow %.2fs (%d KB)", id, mediaSequence, segTook, payload.count / 1024) }

        if let key = segment.key {
            guard let keyBytes = keyData(key.uri), let clear = Aes128.decryptCBC(payload, key: keyBytes,
                  iv: Aes128.iv(attribute: key.iv, mediaSequence: segment.mediaSequence)) else { return nil }
            payload = clear
        }

        var bytes = [UInt8](payload)
        lock.lock()
        let renumbers = !servesAsItCame
        lock.unlock()
        if renumbers {
            switch layout(for: id).rewrite(bytes) {
            case .renumbered(let onFirstIds):
                bytes = onFirstIds
            case .asItCame:
                break
            case .cannot:
                lock.lock()
                servesAsItCame = true
                lock.unlock()
                NSLog("[LiveHlsFeed] segment %@-%d cannot be read on its playlist's first ids: every playlist is served as it came from here", id, mediaSequence)
            }
        }
        let observed = TsTimestampShift.observe(bytes)
        guard let first = observed.firstPts, let last = observed.lastPts else { return Data(bytes) }
        lock.lock()
        let carriedOn = carried[id] == segment.discontinuitySequence
        lock.unlock()
        if carriedOn {
            continuity.carryOn(playlist: id, discontinuity: segment.discontinuitySequence, firstPts: first, programDate: segment.programDate)
        }
        let delta = continuity.offset(playlist: id, discontinuity: segment.discontinuitySequence,
                                      firstPts: first, lastPts: last, programDate: segment.programDate)
        TsTimestampShift.shift(&bytes, by: delta)
        let result = Data(bytes)

        lock.lock()
        if id == Self.videoId, !carriedOn, discontinuityStarts[segment.discontinuitySequence] == nil {
            discontinuityStarts[segment.discontinuitySequence] = first + delta
        }
        if id == Self.videoId {
            videoDates[mediaSequence] = segment.programDate.map { (Double(first + delta) / 90_000, $0) }
        }
        cacheSegment(id: id, mediaSequence: mediaSequence, data: result)
        lock.unlock()
        return result
    }

    /// Only match a measured video boundary. Sequence numbers can differ across renditions.
    func videoDate(at seconds: Double) -> Date? {
        lock.lock()
        defer { lock.unlock() }
        return videoDates.values.first { abs($0.seconds - seconds) < 0.001 }?.date
    }

    /// FFmpeg can prefetch across a splice. Use the same boundary as the
    /// generation roll, even if the next discontinuity has already been fetched.
    func videoReStampOffset(atMicros keyframe: Int64) -> Int64? {
        lock.lock()
        let disc = discontinuityStarts.filter { $0.value * 1_000_000 / 90_000 <= keyframe }.keys.max()
        lock.unlock()
        guard let disc else { return nil }
        return continuity.offset(Self.videoId, discontinuity: disc)
    }

    /// The output times (microseconds) where a video discontinuity begins, sorted. The read loop
    /// rolls a new generation when playback crosses one, the decoder reset a splice can need.
    func discontinuityStartsMicros() -> [Int64] {
        lock.lock()
        defer { lock.unlock() }
        return discontinuityStarts.values.map { $0 * 1_000_000 / 90_000 }.sorted()
    }

    /// The output times (microseconds) where a rendition resumes after segments it never got, in the order served.
    func holeEndsMicros() -> [Int64] {
        lock.lock()
        defer { lock.unlock() }
        return holeEnds.map { $0 * 1_000_000 / 90_000 }
    }

    // MARK: - Helpers

    private func layout(for id: String) -> TsLayout {
        lock.lock()
        defer { lock.unlock() }
        if let made = layouts[id] { return made }
        let made = TsLayout()
        layouts[id] = made
        return made
    }

    private func keyData(_ uri: String?) -> Data? {
        guard let uri else { return nil }
        lock.lock()
        if let hit = keyCache[uri] { lock.unlock(); return hit }
        lock.unlock()
        guard let url = URL(string: uri) else { return nil }
        let keyStart = Date()
        guard case .status(200..<300, _, let body) = EndpointProbe.request(url, headers: headers, keepBody: true, timeout: 5, session: session),
              let data = body, data.count == Aes128.keySize else {
            NSLog("[LiveHlsFeed] key fetch FAILED after %.2fs", Date().timeIntervalSince(keyStart))
            return nil
        }
        lock.lock()
        keyCache[uri] = data
        lock.unlock()
        return data
    }

    private func cacheSegment(id: String, mediaSequence: Int, data: Data) {
        var cache = segmentCache[id] ?? [:]
        var order = segmentOrder[id] ?? []
        cache[mediaSequence] = data
        order.append(mediaSequence)
        while order.count > segmentCacheLimit {
            let evicted = order.removeFirst()
            if !order.contains(evicted) {
                cache[evicted] = nil
                if id == Self.videoId { videoDates[evicted] = nil }
            }
        }
        segmentCache[id] = cache
        segmentOrder[id] = order
    }

    /// The feed owns a playlist only when it carries a discontinuity to absorb, and only for an
    /// MPEG-TS playlist it can read: unencrypted or AES-128. An fMP4 playlist (EXT-X-MAP) or one
    /// under another key method is served through to FFmpeg, as before.
    static func needsRestamp(_ text: String, playlist: LiveMediaPlaylist) -> Bool {
        text.contains("#EXT-X-DISCONTINUITY") && canRestamp(text, playlist: playlist)
    }

    static func canRestamp(_ text: String, playlist: LiveMediaPlaylist) -> Bool {
        guard !text.contains("#EXT-X-MAP") else { return false }
        let method = playlist.segments.compactMap { $0.key?.method }.first
        return method == nil || method == "AES-128"
    }

    static func loopbackPlaylist(_ playlist: LiveMediaPlaylist, id: String) -> String {
        var lines = ["#EXTM3U", "#EXT-X-VERSION:3"]
        if playlist.targetDuration > 0 { lines.append("#EXT-X-TARGETDURATION:\(Int(playlist.targetDuration.rounded()))") }
        if let first = playlist.segments.first { lines.append("#EXT-X-MEDIA-SEQUENCE:\(first.mediaSequence)") }
        for segment in playlist.segments {
            lines.append(String(format: "#EXTINF:%.3f,", segment.duration))
            lines.append("\(id)-\(segment.mediaSequence).ts")
        }
        return lines.joined(separator: "\n") + "\n"
    }

    /// The origin playlist with its segment, EXT-X-MAP and EXT-X-KEY URLs made absolute, so FFmpeg
    /// fetches the origin directly off a playlist served from loopback. Everything else is kept.
    static func absolutised(_ text: String, base: URL) -> String {
        text.split(separator: "\n", omittingEmptySubsequences: false).map { raw -> String in
            let line = String(raw)
            if line.hasPrefix("#EXT-X-MAP:") || line.hasPrefix("#EXT-X-KEY:") {
                guard let colon = line.firstIndex(of: ":"),
                      let uri = LiveVariantPicker.attribute("URI", in: String(line[line.index(after: colon)...])),
                      let absolute = URL(string: uri, relativeTo: base)?.absoluteString else { return line }
                return line.replacingOccurrences(of: "\"\(uri)\"", with: "\"\(absolute)\"")
            }
            if line.hasPrefix("#") || line.isEmpty { return line }
            return URL(string: line, relativeTo: base)?.absoluteString ?? line
        }.joined(separator: "\n")
    }
}
