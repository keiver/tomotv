import Foundation

extension RemuxSession {
    /// The loopback URL of a live HLS master cut to its top variant and renditions (or of the feed's copy of a media playlist), or nil to open the input as
    /// given. The first read checks the master for DRM, and the variant beside the open; either fails the session.
    func trimmedLiveSource(_ urlString: String, headers: [String: String], probeOrigin: Bool = false) -> String? {
        // A request to a raw stream is one more connection the provider counts beside the open.
        guard config.isLive, let base = loopbackBase, let url = URL(string: urlString), url.scheme == "http" || url.scheme == "https",
              config.livePlaylist || ["m3u8", "m3u"].contains(url.pathExtension.lowercased()) else { return nil }
        // Allow the initial redirect chain the feed's request budget. On reopen we already have a master.
        let timeout: TimeInterval = heldTrimmedSource() == nil ? 10 : 5
        guard case .status(let code, let finalURL, let body) = EndpointProbe.request(url, headers: headers, keepBody: true, timeout: timeout),
              (200..<300).contains(code), let text = body.flatMap({ String(data: $0, encoding: .utf8) }) else { return nil }
        stateLock.lock()
        let firstRead = sourcePlaylist == nil
        stateLock.unlock()
        if firstRead, let system = LiveVariantPicker.drmKeyFormat(text) {
            fail("channel is DRM protected (\(system))")
            return nil
        }
        guard text.contains("#EXT-X-STREAM-INF") else {
            // A media playlist opened directly: the feed reads it when its first read names a discontinuity it can absorb.
            guard firstRead, liveFeed() != nil || LiveHlsFeed.needsRestamp(text, playlist: LiveMediaPlaylist.parse(text, base: finalURL ?? url)) else { return nil }
            stateLock.lock()
            let feed = liveHlsFeed ?? LiveHlsFeed(headers: headers)
            liveHlsFeed = feed
            stateLock.unlock()
            feed.addRendition(id: LiveHlsFeed.videoId, sourceURL: url)
            return "\(base)/\(LiveHlsFeed.videoId).m3u8"
        }
        guard let trimmed = LiveVariantPicker.trimmedMaster(text, base: (finalURL ?? url).absoluteString, audioLanguage: config.liveAudioLanguage),
              let variant = trimmed.split(separator: "\n").last.flatMap({ URL(string: String($0)) }) else { return nil }
        // Subtitle renditions stay out of what FFmpeg opens; the engine reads them itself.
        let subtitles = trimmed.split(separator: "\n").map(String.init).filter { $0.hasPrefix("#EXT-X-MEDIA:") && $0.contains("TYPE=SUBTITLES") }
        let opened = trimmed.split(separator: "\n").map(String.init).filter { !subtitles.contains($0) }
            .map { $0.hasPrefix("#EXT-X-STREAM-INF:") ? "#EXT-X-STREAM-INF:" + LiveVariantPicker.removing("SUBTITLES", from: String($0.dropFirst("#EXT-X-STREAM-INF:".count))) : $0 }
            .joined(separator: "\n") + "\n"
        // A variant whose CODECS names IMSC and no WebVTT has subtitles the engine cannot read.
        let codecs = trimmed.split(separator: "\n").first { $0.hasPrefix("#EXT-X-STREAM-INF:") }
            .flatMap { LiveVariantPicker.attribute("CODECS", in: String($0.dropFirst("#EXT-X-STREAM-INF:".count))) } ?? ""
        let webVtt = !codecs.contains("stpp") || codecs.contains("wvtt")
        let refreshed = webVtt ? subtitles.map { String($0.dropFirst("#EXT-X-MEDIA:".count)) } : []
        let identity = { (rendition: String) in
            ["GROUP-ID", "NAME", "LANGUAGE", "ASSOC-LANGUAGE", "FORCED", "CHARACTERISTICS"].map { LiveVariantPicker.attribute($0, in: rendition) }
        }
        if firstRead {
            // The variant's DRM read must not hold up the trim; a protected channel fails the session
            // in the background.
            DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                let answer = EndpointProbe.request(variant, headers: headers, keepBody: true, timeout: 5)
                if case .status(200..<300, _, let body) = answer,
                   let system = body.flatMap({ String(data: $0, encoding: .utf8) }).flatMap(LiveVariantPicker.drmKeyFormat) {
                    self?.fail("channel is DRM protected (\(system))")
                    return
                }
                guard probeOrigin else { return }
                let stopped = { [weak self] in self?.isCancelled ?? true }
                let variants = EndpointProbe.variantURLs(text, base: finalURL ?? url)
                if let refusal = EndpointProbe.variantRefusal(variants, selected: variant, answer: answer, headers: headers, timeout: 5, cancelled: stopped) {
                    self?.fail(refusal)
                }
            }
            // The engine's own HLS client, from the master alone (no read): it owns the chain only for a
            // playlist that carries a discontinuity, from the read that first shows one, and otherwise serves the
            // origin's playlist through, so a channel that does not need it is unaffected.
            stateLock.lock()
            liveHlsFeed = LiveHlsFeed(headers: headers)
            stateLock.unlock()
        }
        // Renew the feed's rendition URLs every read, so a reopened master's new URLs take effect.
        let stored: String
        if let feed = liveFeed() {
            let feedMaster = Self.loopbackMaster(opened)
            feed.addRendition(id: LiveHlsFeed.videoId, sourceURL: variant)
            for rendition in feedMaster.audio { feed.addRendition(id: rendition.id, sourceURL: rendition.url) }
            stored = feedMaster.playlist
        } else {
            stored = opened
        }
        stateLock.lock()
        sourcePlaylist = stored
        if firstRead {
            liveSubtitleRenditions = refreshed
        } else {
            // Keep the track indices the player knows, even if the renewed master reorders its renditions.
            // A missing rendition loses its URL until it reappears, retaining its identity for that read.
            liveSubtitleRenditions = liveSubtitleRenditions.map { previous in
                refreshed.first { identity($0) == identity(previous) } ?? LiveVariantPicker.removing("URI", from: previous)
            }
        }
        for (position, rendition) in liveSubtitleRenditions.enumerated() {
            liveSubtitleURIs[Self.liveTextIndexBase + position] = LiveVariantPicker.attribute("URI", in: rendition)
        }
        stateLock.unlock()
        let lines = trimmed.split(separator: "\n").map(String.init)
        let bandwidth = lines.first { $0.hasPrefix("#EXT-X-STREAM-INF:") }.flatMap { LiveVariantPicker.attribute("BANDWIDTH", in: String($0.dropFirst("#EXT-X-STREAM-INF:".count))) } ?? "?"
        let renditions = lines.filter { $0.hasPrefix("#EXT-X-MEDIA:") }.count
        NSLog("[LocalRemuxer] live source trimmed to one variant (%@ bps) with %d rendition(s)", bandwidth, renditions)
        return "\(base)/source.m3u8"
    }

    /// First index of a live text track: past any stream FFmpeg numbers.
    static let liveTextIndexBase = 10_000

    /// The live text tracks of the trimmed master's subtitle renditions, each with its playlist URI recorded.
    func liveTextTracks() -> [RemuxSubtitle] {
        stateLock.lock()
        let renditions = liveSubtitleRenditions
        stateLock.unlock()
        var tracks: [RemuxSubtitle] = []
        for (position, rendition) in renditions.enumerated() {
            guard LiveVariantPicker.attribute("URI", in: rendition) != nil else { continue }
            let index = Self.liveTextIndexBase + position
            let language = LiveVariantPicker.attribute("LANGUAGE", in: rendition) ?? ""
            var track = RemuxSubtitle(index: index, name: LiveVariantPicker.attribute("NAME", in: rendition) ?? language, language: language, vttUrl: "", localVtt: "",
                                      isDefault: LiveVariantPicker.attribute("DEFAULT", in: rendition) == "YES", isForced: LiveVariantPicker.attribute("FORCED", in: rendition) == "YES",
                                      isImage: false, isEngineText: true)
            track.isHearingImpaired = (LiveVariantPicker.attribute("CHARACTERISTICS", in: rendition) ?? "").contains("public.accessibility.transcribes-spoken-dialog")
            tracks.append(track)
        }
        return tracks
    }

    /// Follows each live text track's WebVTT rendition in the background for the session's life: each new
    /// segment is read until it is read whole, and its cues are placed once the video has reached them.
    func followLiveSubtitles(_ tracks: [RemuxSubtitle], headers: [String: String]) {
        for track in tracks {
            let streamIndex = Int32(track.index)
            DispatchQueue.global(qos: .utility).async { [weak self] in
                var read: [Int: URL] = [:]
                while let self, !self.isCancelled, !self.hasFailed {
                    // The follower starts before the first keyframe. Do not lose a full
                    // playlist poll interval while the video clock is still opening.
                    guard self.liveAnchorSeconds() != nil else {
                        usleep(50_000)
                        continue
                    }
                    var wait = 2.0
                    self.stateLock.lock()
                    let uri = self.liveSubtitleURIs[track.index]
                    self.stateLock.unlock()
                    if let uri, let playlistURL = URL(string: uri),
                       case .status(200..<300, let landed, let body) = EndpointProbe.request(playlistURL, headers: headers, keepBody: true, timeout: 5),
                       let playlist = body.flatMap({ String(data: $0, encoding: .utf8) }),
                       playlist.prefix(while: { !$0.isNewline }) == "#EXTM3U" {
                        let media = LiveMediaPlaylist.parse(playlist, base: landed ?? playlistURL)
                        wait = max(1, media.targetDuration > 0 ? media.targetDuration / 2 : 2)
                        let segments = media.segments.suffix(10)
                        for segment in segments where !self.isCancelled {
                            guard let url = URL(string: segment.url), read[segment.mediaSequence] != url,
                                  case .status(200..<300, _, let data) = EndpointProbe.request(url, headers: headers, keepBody: true, timeout: 5),
                                  let text = data.flatMap({ String(data: $0, encoding: .utf8) }),
                                  text.drop(while: { $0 == "\u{FEFF}" }).hasPrefix("WEBVTT") else { continue }
                            let cues = self.liveSourceCues(text)
                            // A broken cue must not turn a malformed file into confirmed silence.
                            guard !cues.isEmpty || !text.contains("-->") else { continue }
                            self.stateLock.lock()
                            guard self.liveSubtitleURIs[track.index] == uri else {
                                self.stateLock.unlock()
                                break
                            }
                            read[segment.mediaSequence] = url
                            self.placeLiveCuesLocked(cues, streamIndex: streamIndex)
                            self.liveSubtitleLastRead[streamIndex] = .now()
                            self.liveSubtitleOutages.remove(streamIndex)
                            if let date = segment.programDate, segment.duration.isFinite, segment.duration > 0 {
                                self.recordLiveSubtitleCoverageLocked(streamIndex, date: date, duration: segment.duration)
                            }
                            self.stateLock.unlock()
                        }
                        let window = Set(segments.map(\.mediaSequence))
                        read = read.filter { window.contains($0.key) }
                    }
                    let until = Date().addingTimeInterval(wait)
                    while Date() < until, !self.isCancelled, !self.hasFailed { usleep(100_000) }
                }
            }
        }
    }

    /// Merge only successfully read, contiguous VTT windows. Keep gaps for failed files.
    func recordLiveSubtitleCoverageLocked(_ index: Int32, date: Date, duration: Double) {
        var spans = liveSubtitleCoverage[index] ?? []
        spans.append(DateInterval(start: date, duration: duration))
        var merged: [DateInterval] = []
        for span in spans.sorted(by: { $0.start < $1.start }) {
            if let last = merged.last, span.start.timeIntervalSince(last.end) <= 0.001 {
                merged[merged.count - 1] = DateInterval(start: last.start, end: max(last.end, span.end))
            } else {
                merged.append(span)
            }
        }
        liveSubtitleCoverage[index] = Array(merged.suffix(32))
    }

    /// The live generation's anchor, nil before the first keyframe.
    func liveAnchorSeconds() -> Double? {
        stateLock.lock()
        defer { stateLock.unlock() }
        return sessionAnchorSeconds
    }

    /// A live WebVTT segment's cues in source time: WebVTT time plus the segment's map, the 33-bit MPEG-TS
    /// clock unwrapped to the turn nearest the video's.
    func liveSourceCues(_ vtt: String) -> [TextSubtitleCue] {
        stateLock.lock()
        let videoSource = (liveSourceAnchorSeconds ?? sessionAnchorSeconds).map { $0 + (liveSegmentStarts.values.max() ?? 0) }
        stateLock.unlock()
        guard let videoSource else { return [] }
        let cues = Self.webVttCues(vtt)
        let turn = 8_589_934_592.0 / 90_000
        var map = Self.webVttTimeMapOffset(vtt) ?? 0
        if let first = cues.first {
            map += (((videoSource - (first.start + map)) / turn).rounded()) * turn
        }
        return cues.map { TextSubtitleCue(start: $0.start + map, end: $0.end + map, text: $0.text) }
    }

    /// A VTT can arrive before or after its video cut. Serialize both paths with the
    /// generation anchor so the first response includes all cues already fetched for it.
    @discardableResult
    func placeLiveCues(_ cues: [TextSubtitleCue], streamIndex: Int32) -> [TextSubtitleCue] {
        guard !cues.isEmpty else { return [] }
        stateLock.lock()
        defer { stateLock.unlock() }
        placeLiveCuesLocked(cues, streamIndex: streamIndex)
        return cues.filter { pendingLiveCues[streamIndex]?[$0] != nil }
    }

    private func placeLiveCuesLocked(_ cues: [TextSubtitleCue], streamIndex: Int32) {
        let now = Date()
        for cue in cues { pendingLiveCues[streamIndex, default: [:]][cue] = now }
        if let last = liveSegmentStarts.keys.max(), let start = liveSegmentStarts[last] {
            placePendingLiveCuesLocked(through: start + (liveDurations[last] ?? 0), now: now)
        }
    }

    /// The real cut can be several seconds beyond the configured target on a copied stream.
    /// Keep future cues in provider time until their generation and its actual cut are known.
    func placePendingLiveCuesLocked(through end: Double, now: Date) {
        guard let anchor = liveSourceAnchorSeconds ?? sessionAnchorSeconds,
              let opened = liveGenerationStarts.keys.max().flatMap({ liveSegmentStarts[$0] }) ?? liveSegmentStarts.values.min(),
              end > opened else { return }
        for (index, pending) in pendingLiveCues {
            guard let decoder = textSubtitles[index] else { continue }
            let remaining = pending.filter { cue, since in
                let start = cue.start - anchor
                let finish = cue.end - anchor
                guard start < end, finish > opened else { return now.timeIntervalSince(since) < 60 }
                // A phrase already in progress at tune-in belongs to the visible window.
                decoder.add(TextSubtitleCue(start: max(start, opened), end: finish, text: cue.text))
                return false
            }
            pendingLiveCues[index] = remaining.isEmpty ? nil : remaining
        }
    }

    /// A WebVTT body's cues at their WebVTT time; cue settings after the end time are dropped.
    static func webVttCues(_ vtt: String) -> [TextSubtitleCue] {
        var cues: [TextSubtitleCue] = []
        let blocks = vtt.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n\n")
        for block in blocks {
            let lines = block.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
            guard let timing = lines.firstIndex(where: { $0.contains("-->") }) else { continue }
            let ends = lines[timing].components(separatedBy: "-->")
            guard ends.count == 2, let start = webVttSeconds(ends[0]),
                  let end = webVttSeconds(String(ends[1].trimmingCharacters(in: .whitespaces).split(separator: " ").first ?? "")) else { continue }
            let text = lines[(timing + 1)...].filter { !$0.isEmpty }.joined(separator: "\n")
            guard !text.isEmpty, end > start else { continue }
            cues.append(TextSubtitleCue(start: start, end: end, text: text))
        }
        return cues
    }

    /// `hh:mm:ss.ttt` or `mm:ss.ttt` in seconds.
    static func webVttSeconds(_ stamp: String) -> Double? {
        let fields = stamp.trimmingCharacters(in: .whitespaces).split(separator: ":").map { Double($0) }
        guard (2...3).contains(fields.count), fields.allSatisfy({ $0 != nil }) else { return nil }
        return fields.compactMap { $0 }.reduce(0) { $0 * 60 + $1 }
    }

    /// Seconds a WebVTT segment's cue times sit behind the source clock, off its X-TIMESTAMP-MAP; nil without one.
    static func webVttTimeMapOffset(_ vtt: String) -> Double? {
        guard let line = vtt.split(whereSeparator: \.isNewline).first(where: { $0.hasPrefix("X-TIMESTAMP-MAP=") }) else { return nil }
        var ticks: Double?
        var local: Double?
        for pair in line.dropFirst("X-TIMESTAMP-MAP=".count).split(separator: ",") {
            let parts = pair.split(separator: ":", maxSplits: 1).map { $0.trimmingCharacters(in: .whitespaces) }
            guard parts.count == 2 else { continue }
            if parts[0] == "MPEGTS" { ticks = Double(parts[1]) }
            if parts[0] == "LOCAL" {
                let fields = parts[1].split(separator: ":").compactMap { Double($0) }
                local = fields.reduce(0) { $0 * 60 + $1 }
            }
        }
        guard let ticks, let local else { return nil }
        return ticks / 90_000 - local
    }

    /// The session's live HLS client, nil unless the channel is live and its master, or its media playlist, is read through it.
    func liveFeed() -> LiveHlsFeed? {
        stateLock.lock()
        defer { stateLock.unlock() }
        return liveHlsFeed
    }

    /// The trimmed master with its video variant pointed at `lv.m3u8` and each audio rendition at
    /// `la{N}.m3u8` in document order, paired with the loopback id and provider URL of each. The
    /// master and the feed's renditions are numbered in this one pass, so they cannot disagree.
    static func loopbackMaster(_ opened: String) -> (playlist: String, audio: [(id: String, url: URL)]) {
        var lines = opened.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        var audio: [(id: String, url: URL)] = []
        var audioIndex = 0
        for index in lines.indices {
            let line = lines[index]
            guard line.hasPrefix("#EXT-X-MEDIA:"), line.contains("TYPE=AUDIO"),
                  let uri = LiveVariantPicker.attribute("URI", in: String(line.dropFirst("#EXT-X-MEDIA:".count))) else { continue }
            let id = "la\(audioIndex)"
            audioIndex += 1
            lines[index] = line.replacingOccurrences(of: "\"\(uri)\"", with: "\"\(id).m3u8\"")
            if let url = URL(string: uri) { audio.append((id: id, url: url)) }
        }
        if let variant = lines.lastIndex(where: { !$0.isEmpty && !$0.hasPrefix("#") }) {
            lines[variant] = "\(LiveHlsFeed.videoId).m3u8"
        }
        return (lines.joined(separator: "\n"), audio)
    }

    /// The loopback URL of the trimmed master an earlier read built, or nil when none was built.
    func heldTrimmedSource() -> String? {
        stateLock.lock()
        defer { stateLock.unlock() }
        guard sourcePlaylist != nil, let base = loopbackBase else { return nil }
        return "\(base)/source.m3u8"
    }

    func heldFeedSource() -> String? {
        stateLock.lock()
        defer { stateLock.unlock() }
        guard sourcePlaylist == nil, liveHlsFeed != nil, let base = loopbackBase else { return nil }
        return "\(base)/\(LiveHlsFeed.videoId).m3u8"
    }

    func sourcePlaylistResponse() -> LocalHTTPResponse {
        stateLock.lock()
        let text = sourcePlaylist
        stateLock.unlock()
        guard let text else { return .notFound }
        return .data(Data(text.utf8), contentType: "application/vnd.apple.mpegurl")
    }
}
