import Foundation

/// The loopback routes of one session, shared by the native module (LocalRemuxer.route) and the drills.
extension RemuxSession {
    /// The time in "frame-{ms}.jpg"; the path carries it because the server strips queries.
    static func frameMilliseconds(_ name: String) -> Int64? {
        guard name.hasPrefix("frame-"), name.hasSuffix(".jpg") else { return nil }
        return Int64(name.dropFirst(6).dropLast(4))
    }

    /// AVPlayer fetches a subtitle rendition only while it is selected, and again on every selection of it.
    func noteSubtitleRequest(_ streamIndex: Int) {
        onSubtitleRequest?(["token": token, "streamIndex": streamIndex, "requestedAt": Date().timeIntervalSince1970 * 1000])
    }

    /// The stage a player's request raises: the media playlist going out, or the video init or a video segment
    /// being asked for. A player that fetches the playlist and then asks for neither has refused the variant.
    static func requestStage(for name: String) -> String? {
        if name == "media.m3u8" || name == "sdr.m3u8" { return "media_playlist_served" }
        let segment = (name.hasPrefix("seg") || name.hasPrefix("sdr-seg")) && name.hasSuffix(".m4s")
        if name == "init.mp4" || name == "sdr-init.mp4" || segment { return "first_media_request" }
        return nil
    }

    /// Reports each request stage once, for a movie.
    func noteRequest(_ name: String) {
        guard !config.isLive, let stage = Self.requestStage(for: name) else { return }
        stateLock.lock()
        let first: Bool
        if stage == "media_playlist_served" {
            first = !mediaPlaylistReported
            mediaPlaylistReported = true
        } else {
            first = !firstVideoRequestReported
            firstVideoRequestReported = true
        }
        stateLock.unlock()
        if first { onStage?(["token": token, "stage": stage, "elapsed": Date().timeIntervalSince(startedAt)]) }
    }

    /// Routes one file name under this session's token.
    func route(_ name: String, query: [String: String] = [:]) -> LocalHTTPResponse {
        let m3u8 = "application/vnd.apple.mpegurl"
        noteRequest(name)
        if name == "sdr.m3u8" || name.hasPrefix("sdr-") {
            stateLock.lock()
            let available = sdrSelection != nil && !sourceUnusable && !failed && !cancelled
            stateLock.unlock()
            guard available else { return .notFound }
            if name == "sdr.m3u8" { return .mediaPlaylist(mediaPlaylist(prefix: "sdr")) }
            if name == "sdr-init.mp4" {
                return .segment(contentType: "video/mp4") { [weak self] request in self?.sdrFile(nil, request: request) }
            }
            guard name.hasPrefix("sdr-seg"), name.hasSuffix(".m4s"),
                  let n = Int(name.dropFirst(7).dropLast(4)), n >= 0, n < segmentCount else { return .notFound }
            return .segment(contentType: "video/iso.segment", lead: Self.stypBox, padding: Self.freeBox) { [weak self] request in
                self?.sdrFile(n, request: request)
            }
        }

        func masterResponse() -> LocalHTTPResponse {
            let master = masterPlaylist()
            return master.isEmpty ? .temporarilyUnavailable : .data(Data(master.utf8), contentType: m3u8)
        }

        switch name {
        case "master.m3u8":
            return masterResponse()
        case "media.m3u8":
            if config.isLive, servesParts { return lowLatencyPlaylistResponse(prefix: "", query: query) }
            return .mediaPlaylist(mediaPlaylist())
        case "source.m3u8":
            return sourcePlaylistResponse()
        case "init.mp4":
            return initResponse()
        case "iframes.m3u8":
            return iframePlaylistResponse()
        case "if-init.mp4":
            return iframeInitResponse()
        default:
            break
        }
        // "init-g{N}.mp4": the init segment of live generation N (one per splice).
        if name.hasPrefix("init-g"), name.hasSuffix(".mp4"),
           let generation = Int(name.dropFirst(6).dropLast(4)) {
            return initResponse(generation: generation)
        }
        // Live HLS feed: the engine's own client serves the re-stamped video ("lv") and audio
        // ("la{N}") media playlists and their segments, so FFmpeg demuxes one continuous input.
        if name.hasPrefix("lv") || name.hasPrefix("la"), let feed = liveFeed() {
            if name.hasSuffix(".m3u8"), let data = feed.mediaPlaylistResponse(id: String(name.dropLast(5))) {
                return .data(data, contentType: m3u8)
            }
            if name.hasSuffix(".ts"), let dash = name.lastIndex(of: "-"),
               let sequence = Int(name[name.index(after: dash)...].dropLast(3)) {
                guard let data = feed.segmentResponse(id: String(name[..<dash]), mediaSequence: sequence) else { return .notFound }
                return .data(data, contentType: "video/mp2t")
            }
        }
        // "master{N}.m3u8": the master re-served after a subtitle swap, under a name AVPlayer has not read.
        if name.hasPrefix("master"), name.hasSuffix(".m3u8"), Int(name.dropFirst(6).dropLast(5)) != nil {
            return masterResponse()
        }
        if name.hasPrefix("sub"), name.hasSuffix(".m3u8"),
           let index = Int(name.dropFirst(3).dropLast(5)) {
            if config.isLive, servesParts {
                return lowLatencySubtitleResponse(index: index, query: query)
            }
            guard let playlist = subtitlePlaylist(streamIndex: index) else { return .notFound }
            return .mediaPlaylist(playlist)
        }
        // "sub{stream}-{segment}.vtt": one window of an engine-decoded text
        // track. Pending live captions are checked asynchronously on the same request.
        if name.hasPrefix("sub"), name.hasSuffix(".vtt"), name.contains("-") {
            let parts = name.dropFirst(3).dropLast(4).split(separator: "-", omittingEmptySubsequences: false)
            guard parts.count == 2, let index = Int(parts[0]), let segment = Int(parts[1]), segment >= 0 else { return .notFound }
            stateLock.lock()
            let subtitles = inputSubtitles ?? config.subtitles
            let dead = failed || cancelled
            // Live: the window the subtitle playlist lists, the primary rendition's completed segments.
            let inRange = config.isLive
                ? segment >= firstRetainedSegment && renditions.first { $0.prefix.isEmpty }?.completed.contains(segment) == true
                : segment < segmentCount
            stateLock.unlock()
            guard !dead, inRange, let subtitle = subtitles.first(where: { $0.index == index }) else { return .notFound }
            // A VOD playlist is fetched once; a re-selection asks for segments only (probed).
            if !config.isLive { noteSubtitleRequest(index) }
            if config.isLive, subtitle.isImage {
                return .data(Data(emptySubtitleBody().utf8), contentType: "text/vtt")
            }
            if config.isLive, subtitle.isEngineText {
                if let body = liveSubtitleBody(streamIndex: index, segment: segment) {
                    return .data(Data(body.utf8), contentType: "text/vtt")
                }
                let started = liveCaptionWaitStart(streamIndex: index, segment: segment)
                return .pendingLiveSubtitle(deadline: started + Self.liveCaptionRetrySeconds) { [weak self] expired in
                    guard let self, !self.isCancelled, !self.hasFailed else { return nil }
                    return self.liveSubtitleBody(streamIndex: index, segment: segment, expiredRequestStart: expired ? started : nil).map { Data($0.utf8) }
                }
            }
            guard subtitle.isEngineText else { return .notFound }
            if let body = subtitleSegment(streamIndex: index, segment: segment) {
                return .data(Data(body.utf8), contentType: "text/vtt")
            }
            return isCancelled || hasFailed ? .notFound : .temporarilyUnavailable
        }
        // The cue-less body an image subtitle rendition resolves to. AVKit
        // lists and selects the track and draws none of it; the app draws
        // the bitmaps over the video instead.
        if name.hasPrefix("sub"), name.hasSuffix(".vtt") {
            guard let index = Int(name.dropFirst(3).dropLast(4)) else { return .notFound }
            stateLock.lock()
            let subtitles = inputSubtitles ?? config.subtitles
            let dead = failed || cancelled
            stateLock.unlock()
            guard !dead, let subtitle = subtitles.first(where: { $0.index == index }) else { return .notFound }
            if !config.isLive { noteSubtitleRequest(index) }
            if subtitle.isImage {
                requestSubtitleActivation(subtitle)
                return .data(Data(emptySubtitleBody().utf8), contentType: "text/vtt")
            }
            if !subtitle.localVtt.isEmpty {
                if let body = localSubtitleBody(streamIndex: index) {
                    return .data(body, contentType: "text/vtt")
                }
                return .temporarilyUnavailable
            }
            guard !subtitle.vttUrl.isEmpty else { return .notFound }
            if let body = remoteSubtitleBody(streamIndex: index) {
                return .data(body, contentType: "text/vtt")
            }
            return .temporarilyUnavailable
        }
        // Cue manifest for an image subtitle track, and the cue images
        // themselves. Both are read by the app, never by AVPlayer.
        if name.hasPrefix("pgs"), name.hasSuffix(".json"),
           let index = Int(name.dropFirst(3).dropLast(5)),
           let manifest = subtitleCueManifest(streamIndex: index) {
            return .data(manifest, contentType: "application/json")
        }
        if name.hasPrefix("pgs"), name.hasSuffix(".png"),
           let url = subtitleImageURL(name) {
            return .file(url, contentType: "image/png")
        }
        // A chapter keyframe, made on the first request. Read by AVKit's info panel.
        if let ms = Self.frameMilliseconds(name), let url = chapterFrame(atMilliseconds: ms) {
            return .file(url, contentType: "image/jpeg")
        }
        // Slipstream ladder rungs: "t{k}.m3u8", "t{k}-init.mp4",
        // "t{k}-seg{n}.m4s", where k is the rung index in the master.
        if name.hasPrefix("t") {
            let afterT = name.dropFirst()
            if let rungEnd = afterT.firstIndex(where: { !$0.isNumber }), rungEnd > afterT.startIndex,
               let rung = Int(afterT[afterT.startIndex..<rungEnd]) {
                let rest = String(afterT[rungEnd...])
                if rest == ".m3u8" {
                    return tierPlaylistResponse(rung: rung)
                }
                if rest == "-init.mp4" {
                    return tierInitResponse(rung: rung)
                }
                if rest.hasPrefix("-seg"), rest.hasSuffix(".m4s"), let n = Int(rest.dropFirst(4).dropLast(4)) {
                    return tierSegmentResponse(rung: rung, n)
                }
            }
        }
        if name.hasPrefix("kf"), name.hasSuffix(".m4s"), let k = Int(name.dropFirst(2).dropLast(4)) {
            return iframeFragmentResponse(k)
        }
        if name.hasPrefix("seg"), name.hasSuffix(".m4s"),
           let n = Int(name.dropFirst(3).dropLast(4)) {
            return segmentResponse(n)
        }
        if let (n, k) = Self.partIndices(Substring(name)) { return partResponse(n, part: k) }

        // Slipstream audio-lo renditions: "aNs.m3u8", "aNs-init.mp4",
        // "aNs-seg{index}.m4s" must match before the engine "aN" block,
        // whose digits-only guard would 404 the "s" suffix.
        let digits = name.dropFirst().prefix(while: \.isNumber)
        if name.hasPrefix("a"), !digits.isEmpty, let position = Int(digits),
           name.dropFirst(1 + digits.count).first == "s" {
            let rest = String(name.dropFirst(2 + digits.count))
            if rest == ".m3u8" {
                return audioLoPlaylistResponse(position: position)
            }
            if rest == "-init.mp4" {
                return audioLoInitResponse(position: position)
            }
            if rest.hasPrefix("-seg"), rest.hasSuffix(".m4s"),
               let n = Int(rest.dropFirst(4).dropLast(4)) {
                return audioLoSegmentResponse(position: position, n: n)
            }
        }

        // Alternate audio renditions: "aN.m3u8", "aN-init.mp4",
        // "aN-seg{index}.m4s".
        if name.hasPrefix("a"), let split = name.firstIndex(where: { $0 == "-" || $0 == "." }) {
            let prefix = String(name[name.startIndex..<split])
            guard prefix.count > 1, prefix.dropFirst().allSatisfy(\.isNumber) else { return .notFound }
            let rest = String(name[split...])
            if rest == ".m3u8" {
                if config.isLive, servesParts { return lowLatencyPlaylistResponse(prefix: prefix, query: query) }
                return .mediaPlaylist(mediaPlaylist(prefix: prefix))
            }
            if rest == "-init.mp4" {
                return initResponse(prefix: prefix)
            }
            if let (n, k) = Self.partIndices(rest.dropFirst()) { return partResponse(n, part: k, prefix: prefix) }
            if rest.hasPrefix("-init-g"), rest.hasSuffix(".mp4"),
               let generation = Int(rest.dropFirst(7).dropLast(4)) {
                return initResponse(prefix: prefix, generation: generation)
            }
            if rest.hasPrefix("-seg"), rest.hasSuffix(".m4s"),
               let n = Int(rest.dropFirst(4).dropLast(4)) {
                return segmentResponse(n, prefix: prefix)
            }
        }
        return .notFound
    }
}
