//
//  RemuxSession+Playlists.swift
//  TomoTV
//
//  The playlist model AVPlayer reads: the master, the VOD/live media playlists,
//  the live sliding-window renderer, and the subtitle rendition playlists.
//

import Foundation
import MediaAccessibility

/// The name of a track that has none.
public enum TrackName {
    public static func fallback(_ number: Int) -> String { "Track \(number)" }
}

extension RemuxSession {
    // MARK: - Playlists

    /// One budget for everything the master waits on, measured from the session opening: the
    /// grid and the tier probe share it, so a slow server cannot stack two waits before
    /// AVPlayer sees a single response header.
    static let masterBudgetSeconds = 12.0
    /// The link, as a multiple of the source rate, that carries the copy: the master then names the
    /// copy alone, and no server rung, audio or opening transcode is touched.
    static let copyLeadsMargin = 1.2
    /// How many times over the link carries the rung that opens a session.
    static let openingRungShare = 6.0

    static let serverAudioBandwidth = 120_000
    static let serverAudioCodecs = "mp4a.40.2"

    static func playlistQuotedValue(_ value: String) -> String {
        String(value.map { character in
            if character == "\"" { return "'" }
            if character.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) }) { return " " }
            return character
        })
    }

    static func renditionNames(_ tracks: [(name: String, index: Int)]) -> [String] {
        var used: Set<String> = []
        return tracks.map { track in
            let sanitized = playlistQuotedValue(track.name).trimmingCharacters(in: .whitespaces)
            let base = sanitized.isEmpty ? TrackName.fallback(track.index) : sanitized
            var name = base
            var suffix = 1
            while !used.insert(name).inserted {
                name = "\(base) (\(track.index)\(suffix == 1 ? "" : "-\(suffix)"))"
                suffix += 1
            }
            return name
        }
    }

    /// The title's words, lowercased.
    static func titleWords(_ title: String) -> [String] {
        title.lowercased().split(whereSeparator: { !$0.isLetter && !$0.isNumber }).map(String.init)
    }

    /// Region or script subtags (RFC 5646 2.2.3, 2.2.4) a track title names, by the language's registered primary subtag.
    private static let titledVariants: [(languages: Set<String>, primary: String, words: [[String]], subtag: String)] = [
        (["spa", "es"], "es", [["latin", "american"], ["latin", "america"]], "419"),
        (["spa", "es"], "es", [["european"], ["castilian"], ["spain"]], "ES"),
        (["por", "pt"], "pt", [["brazilian"], ["brazil"]], "BR"),
        (["por", "pt"], "pt", [["european"], ["portugal"]], "PT"),
        (["fra", "fre", "fr"], "fr", [["canadian"], ["canada"]], "CA"),
        (["zho", "chi", "zh"], "zh", [["simplified"]], "Hans"),
        (["zho", "chi", "zh"], "zh", [["traditional"]], "Hant"),
    ]

    /// The LANGUAGE a subtitle rendition declares: the region or script its title names joins the tag, so same-language
    /// members differ in LANGUAGE (RFC 8216 4.3.4.1.1). A tag that already has subtags is kept.
    static func subtitleLanguageTag(_ language: String, title: String) -> String {
        let code = language.lowercased()
        guard !code.contains("-"), !code.contains("_") else { return language }
        let words = titleWords(title)
        let variant = titledVariants.first { variant in
            variant.languages.contains(code) && variant.words.contains { phrase in
                words.indices.contains { start in Array(words[start...].prefix(phrase.count)) == phrase }
            }
        }
        return variant.map { "\($0.primary)-\($0.subtag)" } ?? language
    }

    /// The positions that are AUTOSELECT=YES: an untagged track only as the default, else one per language whatever its
    /// spelling (en, eng): the default, else an SDH track when the viewer prefers SDH, else the first track that is not SDH.
    static func automaticSubtitles(languages: [String], isSDH: [Bool], defaultPosition: Int?, prefersSDH: Bool) -> Set<Int> {
        var automatic: Set<Int> = []
        for (language, positions) in Dictionary(grouping: languages.indices, by: { Locale.canonicalLanguageIdentifier(from: languages[$0]).lowercased() }) {
            if language == "und" {
                if let defaultPosition, positions.contains(defaultPosition) { automatic.insert(defaultPosition) }
                continue
            }
            let sdh = positions.filter { isSDH[$0] }
            if prefersSDH, let firstSDH = sdh.first, !positions.contains(where: { $0 == defaultPosition }) {
                automatic.insert(firstSDH)
            } else {
                automatic.insert(positions.first(where: { $0 == defaultPosition }) ?? positions.first(where: { !isSDH[$0] }) ?? positions[0])
            }
        }
        return automatic
    }

    static func viewerPrefersSDH() -> Bool {
        let preferred = MACaptionAppearanceCopyPreferredCaptioningMediaCharacteristics(.user).takeRetainedValue() as? [String] ?? []
        return preferred.contains(MAMediaCharacteristicTranscribesSpokenDialogForAccessibility as String)
            || preferred.contains(MAMediaCharacteristicDescribesMusicAndSoundForAccessibility as String)
    }

    static func codecTokens(_ codecs: String) -> [String] {
        codecs.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
    }

    static func isAudioCodec(_ codec: String) -> Bool {
        ["mp4a", "ac-3", "ec-3", "ac-4", "alac", "flac", "opus"].contains { codec.lowercased().hasPrefix($0) }
    }

    func originalVideoCodecs() -> [String] {
        stateLock.lock()
        // Dolby audio can defer the real init until the first cut. The video probe already has its codec.
        let resolved = primarySelection?.configuration.codecs ?? resolvedVideoCodecs
        stateLock.unlock()
        if let resolved { return [resolved] }
        if !config.primaryVideoCodecs.isEmpty { return Self.codecTokens(config.primaryVideoCodecs) }
        return Self.codecTokens(config.codecs).filter { !Self.isAudioCodec($0) }
    }

    func originalAudioCodecs(_ tracks: [RemuxAudioTrack]) -> [String] {
        stateLock.lock()
        let resolved = resolvedAudioCodecs
        stateLock.unlock()
        let fallback = Self.codecTokens(config.codecs).filter(Self.isAudioCodec)
        var result: [String] = []
        for (position, track) in tracks.enumerated() {
            let actual = resolved[audioPrefix(position)] ?? (tracks.count == 1 ? resolved[""] : nil)
            let codecs = track.usesServerAudio ? [Self.serverAudioCodecs] : actual.map { [$0] } ?? (track.codecs.isEmpty ? fallback : Self.codecTokens(track.codecs))
            for codec in codecs where !result.contains(codec) { result.append(codec) }
        }
        return tracks.isEmpty ? fallback : result
    }

    private func originalPeakBandwidths(_ tracks: [RemuxAudioTrack], splitAudio: Bool, fallback: Int, audioAverage: Int,
                                        sourceVideo: Int, sourceTotal: Int,
                                        measured: [String: SegmentBitrates], completeVideo: Bool) -> (original: Int, bridge: Int, audio: Int) {
        let target = Double(sessionTargetDuration())
        stateLock.lock()
        let indexed = indexedSourcePeak ?? 0
        stateLock.unlock()
        let videoFallback = max(0, fallback - (splitAudio ? audioAverage : 0))
        let observed = measured[""]?.peak(targetDuration: target)
        let audio = splitAudio ? tracks.enumerated().map { position, track in
            track.usesServerAudio ? Self.serverAudioBandwidth
                : measured[audioPrefix(position)]?.peak(targetDuration: target) ?? max(0, track.bandwidth)
        }.max() ?? 0 : 0
        // The index spans every stream of the file: split audio comes out of it before the group's is added.
        let others = sourceVideo > 0 && sourceTotal > sourceVideo ? sourceTotal - sourceVideo : audio
        let indexedVideo = completeVideo ? 0 : splitAudio ? max(0, indexed - others) : indexed
        let primary = max(indexedVideo, observed ?? videoFallback)
        return (max(fallback, primary + audio), primary + Self.serverAudioBandwidth, audio)
    }

    func masterBudgetLeft() -> Double {
        max(0.5, Self.masterBudgetSeconds - Date().timeIntervalSince(openedAt))
    }

    /// Blocks (bounded) until the session grid is decided when a tier is
    /// configured; instant for every non-gateway session.
    func awaitGrid() {
        guard !config.tiers.isEmpty else { return }
        let settled = waitUntil(deadline: masterBudgetLeft()) { [weak self] in
            guard let self else { return true }
            self.stateLock.lock()
            defer { self.stateLock.unlock() }
            return self.gridResolved || self.failed || self.cancelled
        }
        if !settled {
            stateLock.lock()
            if !gridResolved {
                gridResolved = true
                tierUnavailableReason = tierUnavailableReason ?? "playlist unavailable before grid publication"
            }
            stateLock.unlock()
        }
    }

    /// Blocks (bounded) until the copy has settled its grid at the opening keyframe, or let its source go.
    /// Serving threads only: the pipeline decides it and must never wait here. A timeout lets the
    /// grid as it stands be named; the pipeline keeps it once a playlist has.
    func awaitCopyGrid(deadline: TimeInterval) {
        guard !config.isLive else { return }
        _ = waitUntil(deadline: deadline) { [weak self] in
            guard let self else { return true }
            self.stateLock.lock()
            defer { self.stateLock.unlock() }
            return !self.pipelineStarted || self.copyGridDecided || self.failed || self.cancelled || self.sourceReleased
        }
    }

    var tierOffered: Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        return !adoptedStarts.isEmpty
    }

    /// Once per session: what the master did with the configured ladder. `copyOnly` is a ladder left
    /// out because the link carries the copy, not one that failed.
    func reportTier(listed: Bool, copyOnly: Bool = false) {
        stateLock.lock()
        guard !config.tiers.isEmpty, !tierReported else { return stateLock.unlock() }
        tierReported = true
        tierListed = listed
        let reason = tierUnavailableReason
        stateLock.unlock()
        NSLog("[LocalRemuxer] Slipstream: master %@ the tier%@", listed ? "lists" : copyOnly ? "leaves out" : "withholds",
              copyOnly ? ", the link carries the copy" : reason.map { ", \($0)" } ?? "")
        var payload: [String: Any] = ["token": token, "state": listed ? "listed" : copyOnly ? "copy" : "declined"]
        if probeSeconds > 0 { payload["probeSeconds"] = round(probeSeconds * 100) / 100 }
        if !listed, !copyOnly, let reason { payload["reason"] = reason }
        onTier?(payload)
    }

    /// Whether the copy carries the session alone: a source being read, on a link that carries it. A
    /// source let go or retrying never does. Caller holds stateLock.
    func copyLeadsLocked(linkBps: Double) -> Bool {
        copyVerdict != .withheld && !sourceReleased && (sourceBandwidth <= 0 || linkBps >= Double(sourceBandwidth) * Self.copyLeadsMargin)
    }

    /// The rung the master leads with, latched by the first caller: the biggest whose segment lands
    /// in about a second, so a thin link opens on the fewest bytes (the biggest rung that fits cost
    /// 12.7s at 1.5 Mb/s) and a fast one above 144p. Starts its opening fetch.
    @discardableResult
    func chooseOpeningRung(linkBps: Double) -> Int? {
        stateLock.lock()
        let available = config.tiers.indices.filter { !rungsUnavailable.contains($0) }
        let healthy = available.filter { supplierRecovery[.rung($0)] == nil }
        let rungs = healthy.isEmpty ? available : healthy
        let latched = openingRung.flatMap { rungs.contains($0) ? $0 : nil }
        // A copy that leads opens the session itself, and a rung fetched beside its first segment
        // takes the link from it (measured at 30 Mb/s: AVPlayer hedged onto the bottom rung).
        let copyLeads = copyLeadsLocked(linkBps: linkBps)
        let chosen = latched ?? (copyLeads ? nil : rungs.last { Double(config.tiers[$0].bandwidth) * Self.openingRungShare <= linkBps }) ?? rungs.first
        // Nothing is latched while the copy leads: a source that then will not open leaves the
        // master free to choose by the link.
        let settles = latched != nil || !copyLeads
        let kick = latched == nil && !copyLeads && chosen != nil
        if settles {
            if openingRung != chosen { openingRungResolved = false }
            openingRung = chosen
        }
        stateLock.unlock()
        if kick, let chosen { fetchOpeningSegment(rung: chosen) }
        return chosen
    }

    /// Whether the opening rung cannot serve: retired, or its opening segment answered a 4xx other
    /// than 408 or 429 (a host with no transcode endpoint). Waits within the master's budget for the
    /// fetch started by `chooseOpeningRung` to deliver or fail. A fetch still running, a 5xx, a
    /// transport error or an unreadable body is not a failure here: the rung leads and its retry runs
    /// under AVPlayer's wait.
    func openingRungFailed(_ rung: Int) -> Bool {
        let target = segmentIndex(atSeconds: config.startOffsetSeconds)
        _ = waitUntil(deadline: masterBudgetLeft()) { [weak self] in
            guard let self else { return true }
            self.stateLock.lock()
            defer { self.stateLock.unlock() }
            return self.failed || self.cancelled || self.rungsUnavailable.contains(rung)
                || self.tierMaterialized[rung]?.contains(target) == true
                || (self.supplierRecovery[.rung(rung)]?.failures ?? 0) > 0
        }
        stateLock.lock()
        defer { stateLock.unlock() }
        if rungsUnavailable.contains(rung) { return true }
        switch supplierRecovery[.rung(rung)]?.failure {
        case .unsupported?: return true
        case .http(let status)?: return (400..<500).contains(status) && status != 408 && status != 429
        default: return false
        }
    }

    func masterPlaylist(prefersSDH: Bool = RemuxSession.viewerPrefersSDH()) -> String {
        awaitGrid()
        awaitCopyGrid(deadline: masterBudgetLeft())
        // Live and self-described: the tracks and the captions come off the open input, not from a probe.
        if config.isLive || config.describesInput {
            _ = waitUntil(deadline: 40) { [weak self] in
                guard let self else { return true }
                self.stateLock.lock()
                defer { self.stateLock.unlock() }
                return self.inputStreamsResolved || self.failed || self.cancelled
            }
            stateLock.lock()
            let unresolved = !inputStreamsResolved && !failed && !cancelled
            stateLock.unlock()
            // A master guessed ahead of the input can name tracks the pipeline never builds.
            if unresolved {
                fail(config.isLive ? "live input did not resolve within 40s" : "input did not resolve within 40s")
                return "#EXTM3U\n"
            }
        }
        // A self-described file has no configured CODECS to fall back on: the primary's init names the video.
        if config.describesInput, !config.isLive {
            _ = waitUntil(deadline: 40) { [weak self] in
                guard let self else { return true }
                self.stateLock.lock()
                defer { self.stateLock.unlock() }
                return self.primaryInitWritten || self.failed || self.cancelled
            }
        }
        stateLock.lock()
        let latched = copyLatched
        stateLock.unlock()
        // A latched copy let the rungs' grid go: the session is still one with rungs, and it lists the copy alone.
        let offered = tierOffered || latched
        stateLock.lock()
        let awaitLocalOutput = pipelineStarted && !offered && !config.isLive
        stateLock.unlock()
        // A copy is named only once it can be produced: a source that will not open, or cannot be
        // planned, lets itself go before this returns, and the rungs carry the session instead.
        if awaitLocalOutput || (offered && decideCopy()) {
            _ = waitUntil(deadline: masterBudgetLeft()) { [weak self] in
                guard let self else { return true }
                self.stateLock.lock()
                defer { self.stateLock.unlock() }
                return self.sourceReady || self.sourceReleased || self.failed || self.cancelled
            }
        }
        stateLock.lock()
        let copyOnly = offered && !sourceUnusable && (latched || copyLeadsLocked(linkBps: testLinkBps ?? wireLinkBps ?? playlistLinkBps ?? 0))
        // From here the session's length is on the record: every playlist must share this grid.
        gridPublished = true
        stateLock.unlock()
        let ladder = offered && !copyOnly

        // An untagged source needs actual media before it can declare a bandwidth.
        if !ladder && config.bandwidth <= 0 && config.primaryVideoBandwidth <= 0 {
            _ = waitUntil(deadline: masterBudgetLeft()) { [self] in
                stateLock.lock()
                defer { stateLock.unlock() }
                return !pipelineStarted || failed || cancelled || sourceUnusable ||
                    (inputBitrates?.video ?? 0) > 0 || (inputBitrates?.total ?? 0) > 0 ||
                    renditionBitrates[""]?.segments.isEmpty == false
            }
        }

        // Audio renditions. Every track points at its own audio-only playlist
        // and none is muxed into the variant. A muxed (URI-less) rendition gets
        // its picker label from the embedded stream metadata, not from NAME:
        // an "und" track showed as "Unknown", and which track wore which label
        // style changed with the mux order on every rebuild. All-URI renditions
        // are labelled from NAME consistently, same as the server-side
        // multi-audio path.
        //
        // LANGUAGE is emitted on every rendition, "und" included. Apple's HLS
        // authoring specification requires it: req 4.7 for a subtitles track,
        // req 8.10 for every EXT-X-MEDIA tag that is not TYPE=VIDEO. "und" is
        // the BCP 47 subtag for undetermined and is what an untagged track is.
        //
        // This used to be omitted for "und", justified by a comment claiming
        // iOS always prefers LANGUAGE for the picker label so leaving it out
        // was what made NAME show. The device log contradicts that: T06 ships
        // LANGUAGE="eng" and onTextTracks still reported NAME as the track's
        // title. Note the log settles the option's common metadata title, not
        // what AVKit paints in the picker row, which is a different field
        // (AVMediaSelectionOption.displayName, documented only as "may use"
        // common metadata). If a device run ever shows the rows collapsing to
        // a language name, that is the tradeoff to revisit, not this comment.
        // Slipstream sessions force the audio-GROUP shape even with one track:
        // the tier variant is video-only and switching variants must never
        // touch the audio, so audio always rides the group, never the variant.
        stateLock.lock()
        let tracks = inputAudioTracks ?? config.audioTracks
        let subtitles = inputSubtitles ?? config.subtitles
        let audioChannels = resolvedAudioChannels
        let described = inputDescription
        let rates = inputBitrates
        let primaryRate = primarySelection?.target
        let localSDR = sdrSelection
        let samples = renditionBitrates
        let count = segmentCount
        let frameRate = videoFrameRateLocked
        stateLock.unlock()
        let scored = ladder || localSDR != nil
        var out = "#EXTM3U\n#EXT-X-VERSION:\(scored ? 10 : 7)\n"
        let videoRange = described?.videoRange ?? config.videoRange
        let supplementalCodecs = described?.supplementalCodecs ?? config.supplementalCodecs
        let width = described?.width ?? config.width
        let height = described?.height ?? config.height
        let sourceVideo = rates?.video ?? config.primaryVideoBandwidth
        let sourceTotal = rates?.total ?? config.sourceBandwidth
        // Same predicate as the pipeline's splitAudio, or the master names a rendition never built.
        let useAudioGroup = (localSDR != nil && !tracks.isEmpty) || tracks.count > 1 || !config.tiers.isEmpty || tracks.contains(where: { $0.usesServerAudio })
        let audioNames = Self.renditionNames(tracks.map { (name: $0.name, index: $0.index) })
        let subtitleNames = Self.renditionNames(subtitles.map { (name: $0.name, index: $0.index) })
        let useServerAudioGroup = audioLoActive && ladder
        let defaultAudio = RemuxAudioTrack.openingPosition(tracks)
        if useAudioGroup {
            for (position, track) in tracks.enumerated() {
                let name = audioNames[position]
                var line = "#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"audio\",NAME=\"\(name)\""
                line += ",LANGUAGE=\"\(Self.playlistQuotedValue(track.language.isEmpty ? "und" : track.language))\""
                // RFC 8216: when DEFAULT is YES, AUTOSELECT must also be YES if
                // present. Emitting DEFAULT=YES,AUTOSELECT=NO makes
                // AVFoundation reject the whole master playlist (-12642).
                line += position == defaultAudio ? ",DEFAULT=YES,AUTOSELECT=YES" : ",DEFAULT=NO,AUTOSELECT=NO"
                let prefix = track.usesServerAudio ? serverAudioPrefix(position) : audioPrefix(position)
                let channels = track.usesServerAudio ? track.serverAudioChannels : audioChannels[prefix] ?? 0
                if channels > 0 { line += ",CHANNELS=\"\(channels)\"" }
                line += ",URI=\"\(prefix).m3u8\""
                out += line + "\n"
            }
        }
        // Slipstream audio-lo: the tier's own server-fed audio group, so the
        // survival rung never depends on the engine's source pull. Same member
        // set with identical attributes except URI (RFC 8216 §4.3.4.1.1);
        // selection follows LANGUAGE/DEFAULT across groups on a variant switch.
        if useServerAudioGroup {
            for (position, track) in tracks.enumerated() {
                let name = audioNames[position]
                var line = "#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"audio-lo\",NAME=\"\(name)\""
                line += ",LANGUAGE=\"\(Self.playlistQuotedValue(track.language.isEmpty ? "und" : track.language))\""
                line += position == defaultAudio ? ",DEFAULT=YES,AUTOSELECT=YES" : ",DEFAULT=NO,AUTOSELECT=NO"
                if track.serverAudioChannels > 0 { line += ",CHANNELS=\"\(track.serverAudioChannels)\"" }
                line += ",URI=\"a\(position)s.m3u8\""
                out += line + "\n"
            }
        }

        // RFC 8216 §4.3.4.1 also forbids a group from carrying more than one
        // member with DEFAULT=YES, and Matroska is happy to flag several
        // subtitle tracks as default at once. Emitting them all costs the whole
        // file, not just its subtitles, because AVFoundation rejects the master
        // playlist outright. First default wins, the rest are demoted.
        let defaultSubtitle = subtitles.firstIndex(where: { $0.isDefault })
        let subtitleTags = subtitles.map { Self.subtitleLanguageTag($0.language.isEmpty ? "und" : $0.language, title: $0.name) }
        let subtitleIsSDH = subtitles.map { $0.isHearingImpaired || Self.titleWords($0.name).contains("sdh") }
        let automatic = Self.automaticSubtitles(languages: subtitleTags, isSDH: subtitleIsSDH, defaultPosition: defaultSubtitle, prefersSDH: prefersSDH)

        for (position, sub) in subtitles.enumerated() {
            let name = subtitleNames[position]
            // DEFAULT=YES without AUTOSELECT=YES makes AVFoundation reject the master (-12642).
            let isDefault = position == defaultSubtitle && automatic.contains(position)
            var line = "#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID=\"subs\",NAME=\"\(name)\""
            line += ",LANGUAGE=\"\(Self.playlistQuotedValue(subtitleTags[position]))\""
            line += isDefault ? ",DEFAULT=YES" : ",DEFAULT=NO"
            line += automatic.contains(position) ? ",AUTOSELECT=YES" : ",AUTOSELECT=NO"
            // FORCED=YES is never emitted, whatever the source flags say.
            //
            // AVFoundation treats a forced rendition as something it applies on
            // the viewer's behalf rather than something the viewer chooses, so
            // it withholds it from AVKit's picker and never reports it as the
            // current media selection. What it then does NOT do is apply it.
            // Three files from one device session, differing in this attribute
            // alone, measured 2026-08-13:
            //
            //   T06, one PGS track, FORCED=NO,  eng default: selection held,
            //        listed in the picker, drawn.
            //   T07, ten SUBRIP tracks, FORCED=NO, deu default: automatic
            //        selection cleared, still listed, manual picks hold.
            //   T05, one SUBRIP track, FORCED=YES, eng default: selection
            //        cleared 0.4s into playback, before its first cue at
            //        2.253s, and NO picker entry at all. Played from zero with
            //        two cues inside the window watched, nothing was drawn.
            //
            // So the attribute's only observed effect here is that the viewer
            // loses the track outright.
            //
            // The cost is AVKit's "Auto" subtitle entry, which keys off exactly
            // this attribute. It buys nothing: a rendition AVKit will neither
            // offer nor render cannot be shown by any mode.
            //
            // There is no "emit it only when the group also holds a selectable
            // track" branch. T107 pairs a forced track with an SDH one, but FORCED=YES
            // on that pair has never run on a device.
            line += ",FORCED=NO"
            // Authoring spec 4.5; it also keeps an SDH track distinct from a same-language one (RFC 8216 4.3.4.1.1).
            if subtitleIsSDH[position] {
                line += ",CHARACTERISTICS=\"public.accessibility.transcribes-spoken-dialog,public.accessibility.describes-music-and-sound\""
            }
            line += ",URI=\"sub\(sub.index).m3u8\"\n"
            out += line
        }

        let audioBandwidth = tracks.enumerated().map { position, track in
            if track.usesServerAudio { return Self.serverAudioBandwidth }
            let measured = samples[audioPrefix(position)]
            if let mean = measured?.average(for: count) { return mean }
            return track.bandwidth > 0 ? track.bandwidth : measured?.sampleAverage ?? 0
        }.max() ?? 0
        let primarySamples = samples[""]
        let measuredVideo = primarySamples?.average(for: count)
        let videoAverage = measuredVideo ?? primaryRate ?? sourceVideo
        let bandwidth: Int
        if let measuredVideo {
            bandwidth = measuredVideo + (useAudioGroup ? audioBandwidth : 0)
        } else if videoAverage > 0 {
            bandwidth = videoAverage + audioBandwidth
        } else if config.bandwidth > 0 {
            bandwidth = config.bandwidth
        } else if sourceTotal > 0 {
            bandwidth = sourceTotal
        } else if let sampled = primarySamples?.sampleAverage {
            bandwidth = sampled + (useAudioGroup ? audioBandwidth : 0)
        } else {
            bandwidth = 0
        }
        let peaks = originalPeakBandwidths(tracks, splitAudio: useAudioGroup, fallback: bandwidth, audioAverage: audioBandwidth,
                                           sourceVideo: sourceVideo, sourceTotal: sourceTotal,
                                           measured: samples, completeVideo: measuredVideo != nil)
        if !ladder && bandwidth <= 0 { return "" }
        let videoCodecs = originalVideoCodecs()
        let audioCodecs = originalAudioCodecs(tracks)
        let primaryCodecs = videoCodecs.isEmpty ? config.codecs : (videoCodecs + audioCodecs).joined(separator: ",")
        var primary = "#EXT-X-STREAM-INF:BANDWIDTH=\(peaks.original),AVERAGE-BANDWIDTH=\(bandwidth)"
        let originalScore = config.tiers.count + 2
        if scored { primary += ",SCORE=\(originalScore)" }
        // Unquoted enumerated value per RFC 8216 §4.3.4.2. RFC 8216 §4.3.4.2
        // scopes VIDEO-RANGE to variants that carry video, so an audio-only
        // session sends an empty string and the attribute is left off.
        if !videoRange.isEmpty {
            primary += ",VIDEO-RANGE=\(videoRange)"
        }
        if !primaryCodecs.isEmpty {
            // Authoring spec req 5.10 says the subtitle kind SHOULD appear here
            // as "wvtt". Deliberately not emitted. It is a SHOULD, the attribute
            // is one AVPlayer hard-rejects when it disagrees, and no fixture
            // pairs a subtitle track with a variant carrying CODECS at all.
            // Nothing we own can prove the token is harmless, and its failure
            // mode is the whole file refusing to play.
            primary += ",CODECS=\"\(primaryCodecs)\""
            // Only alongside CODECS: SUPPLEMENTAL-CODECS names the same
            // rendition's optional decode, so it cannot stand on its own.
            if !supplementalCodecs.isEmpty {
                primary += ",SUPPLEMENTAL-CODECS=\"\(supplementalCodecs)\""
            }
        }
        // Required whenever the rendition has video (req 9.2 and 9.15).
        if width > 0 && height > 0 {
            primary += ",RESOLUTION=\(width)x\(height)"
        }
        if frameRate > 0 {
            // Trailing zeros trimmed so 24.0 reads as 24 and 23.976 survives,
            // which is how Jellyfin writes it too.
            primary += String(format: ",FRAME-RATE=%g", frameRate)
        }
        if useAudioGroup {
            primary += ",AUDIO=\"audio\""
        }
        if !subtitles.isEmpty {
            primary += ",SUBTITLES=\"subs\""
        }
        // Say plainly that there are none. RFC 8216 §4.3.4.2 makes this the way
        // a playlist declares that no variant carries closed captions, and with
        // the attribute absent the player cannot rule them out: AVFoundation
        // then offers a legible option with an empty title and no language,
        // which AVKit lists as "CC" and which draws nothing when selected.
        // Measured on T88, a file with no subtitle streams at all, whose video
        // ffprobe confirms carries no CEA-608/708 either.
        //
        // This is a blanket claim. The master playlist is written before FFmpeg
        // opens the input, and Jellyfin does not report captions embedded in a
        // video stream, so at this moment there is no way to know whether a
        // given source has them. No file in the test library does. If one ever
        // shows up whose captions this hides, that is the trade to revisit.
        //
        // NONE is only legal if EVERY EXT-X-STREAM-INF says NONE. Every variant
        // the master lists (the on-device copy, or the tier rungs) says NONE.
        //
        // The exception is copied video whose opening packets carried A/53 captions (read
        // before the muxers are built, see runPipeline): the SEI survives the copy, so the
        // group is declared (authoring spec 4.4) and AVPlayer renders the captions itself.
        stateLock.lock()
        let captions = embeddedCaptions
        stateLock.unlock()
        if captions {
            out += "#EXT-X-MEDIA:TYPE=CLOSED-CAPTIONS,GROUP-ID=\"cc\",NAME=\"CC1\",INSTREAM-ID=\"CC1\",DEFAULT=NO,AUTOSELECT=YES\n"
            primary += ",CLOSED-CAPTIONS=\"cc\""
        } else {
            primary += ",CLOSED-CAPTIONS=NONE"
        }
        primary += "\nmedia.m3u8\n"

        var originals = primary
        if useServerAudioGroup {
            let bridgeBandwidth = videoAverage > 0 ? videoAverage + Self.serverAudioBandwidth : max(bandwidth, Self.serverAudioBandwidth)
            let bridgeCodecs = (videoCodecs + [Self.serverAudioCodecs]).joined(separator: ",")
            var bridge = primary.replacingOccurrences(of: ":BANDWIDTH=\(peaks.original),", with: ":BANDWIDTH=\(max(bridgeBandwidth, peaks.bridge)),")
            bridge = bridge.replacingOccurrences(of: ",AVERAGE-BANDWIDTH=\(bandwidth),", with: ",AVERAGE-BANDWIDTH=\(bridgeBandwidth),")
            bridge = bridge.replacingOccurrences(of: ",SCORE=\(originalScore)", with: ",SCORE=\(originalScore - 1)")
            bridge = bridge.replacingOccurrences(of: "AUDIO=\"audio\"", with: "AUDIO=\"audio-lo\"")
            if !videoCodecs.isEmpty {
                bridge = bridge.replacingOccurrences(of: ",CODECS=\"\(primaryCodecs)\"", with: ",CODECS=\"\(bridgeCodecs)\"")
            }
            originals += bridge
        }

        // A listed server ladder already supplies SDR. A copy-only master must also
        // offer a playable SDR stream, independently of the scrub preview.
        func localSdrLine() -> String {
            guard let localSDR else { return "" }
            // A partial run can reveal a higher peak, but cannot establish the VOD mean.
            let measured = samples["sdr"]?.peak(targetDuration: Double(sessionTargetDuration())) ?? 0
            let mean = samples["sdr"]?.average(for: count)
            let target = localSDR.settings.target
            let estimate = target > 0 ? target + audioBandwidth : bandwidth
            let average = mean.map { $0 + audioBandwidth } ?? estimate
            let own = max(average - audioBandwidth, measured) + max(audioBandwidth, peaks.audio)
            let peak = mean == nil && (target == 0 || target == sourceVideo) ? max(peaks.original, own) : own
            let codecs = ([localSDR.configuration.codecs] + audioCodecs).joined(separator: ",")
            var line = "#EXT-X-STREAM-INF:BANDWIDTH=\(peak),AVERAGE-BANDWIDTH=\(average)"
            line += ",SCORE=1"
            line += ",VIDEO-RANGE=SDR,CODECS=\"\(codecs)\""
            let size = localSDR.configuration
            if size.width > 0 && size.height > 0 { line += ",RESOLUTION=\(size.width)x\(size.height)" }
            if frameRate > 0 { line += String(format: ",FRAME-RATE=%g", frameRate) }
            if useAudioGroup { line += ",AUDIO=\"audio\"" }
            if !subtitles.isEmpty { line += ",SUBTITLES=\"subs\"" }
            line += captions ? ",CLOSED-CAPTIONS=\"cc\"" : ",CLOSED-CAPTIONS=NONE"
            return line + "\nsdr.m3u8\n"
        }

        // Slipstream ladder, only on a link that cannot carry the copy: the copy and the rungs in one
        // master on the SAME grid, sharing the subtitle group, a rung first. A link that carries the
        // copy gets the copy alone and never touches a server rung.
        guard ladder else {
            stateLock.lock()
            let unavailable = sourceUnusable
            copyVerdict = .listed
            copyAnnounced = true
            announcedCopyBandwidth = peaks.original
            copyOnlyMaster = copyOnly
            ladderListed = false
            stateLock.unlock()
            if unavailable {
                fail("the ladder was lost after the source was let go")
                return "#EXTM3U\n"
            }
            out += originals + localSdrLine()
            out += iframeStreamInf(copyPeak: peaks.original)
            if copyOnly { NSLog("[LocalRemuxer] Slipstream: master starts on the copy alone (link %.1f Mb/s)", (testLinkBps ?? wireLinkBps ?? 0) / 1_000_000) }
            reportTier(listed: false, copyOnly: copyOnly)
            return out
        }
        stateLock.lock()
        let copyFirst = !sourceUnusable && bandwidth > 0
        if copyFirst {
            copyAnnounced = true
            announcedCopyBandwidth = peaks.original
        }
        // A source that cannot be read leaves the probe nothing to time; the ladder is then sized by
        // the canonical playlist's own transfer, the one other body that moves at the wire's pace.
        let linkBps = testLinkBps ?? wireLinkBps ?? playlistLinkBps ?? 0
        let rungs = (0..<config.tiers.count).filter { !rungsUnavailable.contains($0) }
        stateLock.unlock()
        let chosenRung = chooseOpeningRung(linkBps: linkBps)
        // A rung whose opening fetch failed never leads: AVPlayer opened on it fails the item on its
        // 404s instead of falling to the copy. A rung still fetching leads as before, and AVPlayer
        // waits on its segment.
        let startRung = (copyFirst && chosenRung != nil && openingRungFailed(chosenRung!)) ? nil : chosenRung
        let listed = rungs

        func rungLine(_ index: Int) -> String {
            let rung = config.tiers[index]
            let group = useServerAudioGroup ? "audio-lo" : "audio"
            let rungBandwidth = rung.bandwidth > 0 ? rung.bandwidth : 1_500_000
            let bandwidth = useServerAudioGroup || audioBandwidth == 0 ? rungBandwidth : max(1, rungBandwidth - Self.serverAudioBandwidth) + audioBandwidth
            var line = "#EXT-X-STREAM-INF:BANDWIDTH=\(bandwidth),AVERAGE-BANDWIDTH=\(bandwidth),SCORE=\(index + 1)"
            // Rungs are SDR by build; declare their real resolution and codecs.
            if !videoRange.isEmpty {
                line += ",VIDEO-RANGE=SDR"
            }
            if !rung.codecs.isEmpty {
                let rungVideoCodecs = Self.codecTokens(rung.codecs).filter { !Self.isAudioCodec($0) }
                let groupCodecs = useServerAudioGroup ? [Self.serverAudioCodecs] : audioCodecs
                let codecs = groupCodecs.isEmpty ? rung.codecs : (rungVideoCodecs + groupCodecs).joined(separator: ",")
                line += ",CODECS=\"\(codecs)\""
            }
            if rung.width > 0 && rung.height > 0 {
                line += ",RESOLUTION=\(rung.width)x\(rung.height)"
            }
            if frameRate > 0 {
                line += String(format: ",FRAME-RATE=%g", frameRate)
            }
            if !tracks.isEmpty { line += ",AUDIO=\"\(group)\"" }
            if !subtitles.isEmpty {
                line += ",SUBTITLES=\"subs\""
            }
            // RFC 8216 4.3.4.2: CLOSED-CAPTIONS=NONE on one variant requires it on all of them.
            line += captions ? ",CLOSED-CAPTIONS=\"cc\"" : ",CLOSED-CAPTIONS=NONE"
            return line + "\nt\(index).m3u8\n"
        }

        // Under the carry margin the copy never leads: a rung opens the session and the copy stays
        // listed for AVPlayer to climb to.
        if copyFirst, let startRung {
            out += rungLine(startRung) + originals + listed.filter { $0 != startRung }.map(rungLine).joined()
            stateLock.lock()
            rungLeads = true
            stateLock.unlock()
        } else if copyFirst {
            out += originals + localSdrLine()
        } else if let startRung {
            out += rungLine(startRung) + listed.filter { $0 != startRung }.map(rungLine).joined()
            // Opening on a rung means the copy is not being played: a source still open holds its
            // pull now rather than ten seconds from now, or the producer spends the slow link the
            // rungs need.
            stateLock.lock()
            lastTierDemandAt = Date()
            rungLeads = true
            stateLock.unlock()
        } else {
            fail("no video supplier remains available")
            reportTier(listed: false)
            return "#EXTM3U\n"
        }
        // The frames come off the source, so a ladder that lost it lists none.
        if copyFirst { out += iframeStreamInf(copyPeak: peaks.original) }
        stateLock.lock()
        copyOnlyMaster = startRung == nil
        ladderListed = startRung != nil
        stateLock.unlock()
        NSLog("[LocalRemuxer] Slipstream: master starts on %@%@ (link %.1f Mb/s, %d rungs)",
              startRung == nil ? "the copy" : "rung \(startRung ?? 0)", copyFirst && startRung != nil ? " with the copy listed" : "", linkBps / 1_000_000, listed.count)
        reportTier(listed: startRung != nil)
        return out
    }

    /// The subtitle tracks the session serves: the ones read off the input, else the configured ones.
    func sessionSubtitles() -> [RemuxSubtitle] {
        stateLock.lock()
        defer { stateLock.unlock() }
        return inputSubtitles ?? config.subtitles
    }

    /// Replaces the subtitle tracks the session serves and re-anchors EXT-X-START at `resumeAt`,
    /// for the player item the app swaps in. Returns the master name serving the new list, or nil live.
    func updateSubtitles(_ subtitles: [RemuxSubtitle], resumeAt: Double) -> String? {
        guard !config.isLive else { return nil }
        stateLock.lock()
        defer { stateLock.unlock() }
        let servedIndexes = Set((inputSubtitles ?? config.subtitles).map(\.index))
        // An engine-decoded track the session does not serve has no decoder to gain: one the
        // pipeline dropped as undecodable stays dropped.
        inputSubtitles = subtitles.filter { !$0.isEngineText || servedIndexes.contains($0.index) }
        resumeOffsetSeconds = max(0, resumeAt)
        masterGeneration += 1
        return "master\(masterGeneration).m3u8"
    }

    /// EXT-X-START line for resume sessions, or empty. Media playlists only:
    /// the proven placement (the master carries no per-timeline tags here).
    var startTag: String {
        stateLock.lock()
        let resume = resumeOffsetSeconds
        stateLock.unlock()
        let offset = resume ?? config.startOffsetSeconds
        return offset > 0 ? String(format: "#EXT-X-START:TIME-OFFSET=%.3f,PRECISE=NO\n", offset) : ""
    }

    /// One TARGETDURATION for every playlist of the session (Apple authoring
    /// req 8.2: audio and video playlists MUST all use the same value).
    func sessionTargetDuration() -> Int {
        if config.isLive { return liveTarget() }
        let count = segmentCount
        let maxDur = (0..<count).lazy.map { self.segmentDurationSeconds($0) }.max() ?? Self.segmentDuration
        return Int(ceil(max(maxDur, Self.segmentDuration * 2)))
    }

    /// Slipstream tier media playlist: the adopted segment list on our URL
    /// scheme. Timeline identical to the primary's by construction.
    func tierPlaylist(rung: Int) -> String? {
        guard adoptRung(rung) else { return nil }
        stateLock.lock()
        let segments = tierSegments[rung] ?? []
        stateLock.unlock()
        guard !segments.isEmpty else { return nil }
        var out = "#EXTM3U\n#EXT-X-VERSION:7\n" + startTag
        out += "#EXT-X-TARGETDURATION:\(sessionTargetDuration())\n"
        out += "#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-MEDIA-SEQUENCE:0\n"
        out += "#EXT-X-MAP:URI=\"t\(rung)-init.mp4\"\n"
        for (n, seg) in segments.enumerated() {
            out += String(format: "#EXTINF:%.6f,\n", seg.duration)
            out += "t\(rung)-seg\(n).m4s\n"
        }
        out += "#EXT-X-ENDLIST\n"
        return out
    }

    /// Split audio uses one playlist per track, including position zero.
    func audioPrefix(_ position: Int) -> String { "a\(position)" }

    /// The primary uses an empty prefix. When audio is split, each track has its own aN playlist on the same cuts.
    func mediaPlaylist(prefix: String = "") -> String {
        if config.isLive { return livePlaylist(prefix: prefix) }
        awaitGrid()
        awaitCopyGrid(deadline: Self.subtitleSegmentWaitSeconds)
        stateLock.lock()
        gridPublished = true
        stateLock.unlock()
        let initName = prefix.isEmpty ? "init.mp4" : "\(prefix)-init.mp4"
        var out = "#EXTM3U\n#EXT-X-VERSION:7\n" + startTag
        // Covers the final segment, which absorbs the duration remainder and
        // can run just under 2x the nominal segment length; shared session-wide.
        let count = segmentCount
        out += "#EXT-X-TARGETDURATION:\(sessionTargetDuration())\n"
        out += "#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-MEDIA-SEQUENCE:0\n"
        stateLock.lock()
        let opensOnIdr = videoSegmentsOpenOnIdr
        stateLock.unlock()
        // Authoring spec 9.12: the encoder opens every segment on an IDR (measured); a copy opens on the
        // source's keyframe, which an open-GOP encode makes a CRA.
        if prefix == "sdr" || (prefix.isEmpty && opensOnIdr) { out += "#EXT-X-INDEPENDENT-SEGMENTS\n" }
        out += "#EXT-X-MAP:URI=\"\(initName)\"\n"
        for n in 0..<count {
            out += String(format: "#EXTINF:%.6f,\n", segmentDurationSeconds(n))
            out += prefix.isEmpty ? "seg\(n).m4s\n" : "\(prefix)-seg\(n).m4s\n"
        }
        out += "#EXT-X-ENDLIST\n"
        return out
    }

    /// Resizes the live window from here on; segments already pruned stay gone.
    func setLiveWindow(seconds: Double) {
        guard config.isLive else { return }
        stateLock.lock()
        liveKeepSegments = max(3, Int(seconds / max(1, config.liveSegmentSeconds)))
        stateLock.unlock()
    }

    /// A player adopting this session ranks its input connection with its own.
    func setLivePriority(_ priority: LiveConnectionBroker.Priority) {
        stateLock.lock()
        let lease = inputLease
        stateLock.unlock()
        if let lease { LiveConnectionBroker.shared.setPriority(priority, of: lease) }
    }

    func liveWindowSecondsNow() -> Double {
        stateLock.lock()
        defer { stateLock.unlock() }
        return Double(liveKeepSegments) * config.liveSegmentSeconds
    }

    /// Live TARGETDURATION: never below the longest retained segment, and it only ever rises.
    /// A copied segment runs to the next keyframe, so a GOP longer than the headroom lifts it.
    /// `fixing`: LL-HLS only, a media playlist's answer, which fixes the target; any other read before it does not.
    func liveTarget(fixing: Bool = false) -> Int {
        stateLock.lock()
        defer { stateLock.unlock() }
        let longest = liveDurations.values.max() ?? 0
        let bound = max(liveCapSecondsLocked(), longest)
        let needed = max(1, Int(config.liveTargetNearest ? bound.rounded() : ceil(bound)))
        // LL-HLS: the target is fixed at the first answer (draft-pantos-hls-rfc8216bis 6.2.1: it MUST NOT change), until a
        // copied segment rounds past it; then it rises as the plain target does.
        if lowLatencyInput {
            if let fixed = liveTargetDuration {
                let rounded = Int(longest.rounded())
                guard rounded > fixed else { return fixed }
                if !liveTargetExceeded {
                    liveTargetExceeded = true
                    NSLog("[LocalRemuxer] a %.2fs live segment rounds past the LL-HLS target %d; the target rises to %d", longest, fixed, rounded)
                }
                liveTargetDuration = rounded
                return rounded
            }
            let target = max(needed, config.liveLowLatencyTargetSeconds)
            if fixing { liveTargetDuration = target }
            return target
        }
        // One HLS input segment can yield several shorter cuts together. The next
        // batch still depends on the source playlist's publication interval.
        let target = max(liveTargetDuration ?? 0, needed, liveHlsFeed?.videoTargetDuration ?? 0)
        liveTargetDuration = target
        return target
    }

    /// TARGETDURATION headroom over the cut threshold: a full source keyframe interval on a copy
    /// lane (segments run one GOP long when the interval exceeds the threshold), a fixed margin where
    /// the encoder forces keyframes at the target. Under stateLock.
    func liveCapSecondsLocked() -> Double {
        let transcoding = renditions.first?.videoTranscoder != nil
        if transcoding { return config.liveSegmentSeconds + 0.5 }
        let cut = liveCutSeconds(transcoding: false)
        return cut + max(maxKeyframeGapSeconds, cut)
    }

    /// How far past a live segment's open keyframe the cut waits: `liveCopyCutSeconds` on the copy lane when set, else the segment target.
    func liveCutSeconds(transcoding: Bool) -> Double {
        !transcoding && config.liveCopyCutSeconds > 0 ? config.liveCopyCutSeconds : config.liveSegmentSeconds
    }

    static func liveInitName(prefix: String, generation: Int) -> String {
        let base = prefix.isEmpty ? "init" : "\(prefix)-init"
        return generation == 0 ? "\(base).mp4" : "\(base)-g\(generation).mp4"
    }

    /// At 1.5 target durations an unchanged response makes AVPlayer back off (-12888).
    /// Give an imminent cut up to half a target, capped at one second. An outage cannot
    /// extend the deadline by polling again because only a new segment resets the clock.
    static func liveReloadWait(age: TimeInterval, target: Int) -> TimeInterval {
        let seconds = Double(target)
        let lateBy = age - 1.5 * seconds
        guard lateBy >= 0 else { return 0 }
        return max(0, min(1, seconds / 2) - lateBy)
    }

    /// Sliding-window playlist for a live rendition: retained segments only, measured EXTINF,
    /// a MAP per generation and a DISCONTINUITY at every splice. No ENDLIST, no PLAYLIST-TYPE.
    func livePlaylist(prefix: String) -> String {
        // An empty media playlist is a player error; the first segment is seconds away. The first
        // answer also waits for the start buffer, which the player then holds ahead of it.
        _ = waitUntil(deadline: liveFirstAnswerDeadline) { [weak self] in
            guard let self else { return true }
            self.stateLock.lock()
            defer { self.stateLock.unlock() }
            guard let rendition = self.renditions.first(where: { $0.prefix == prefix }) else { return true }
            return self.liveAnswerReadyLocked(rendition) || self.failed || self.cancelled
        }
        stateLock.lock()
        let previous = livePlaylistEdges[prefix]
        let previousTarget = liveTargetDuration
        stateLock.unlock()
        if let previous, let previousTarget {
            let age = ProcessInfo.processInfo.systemUptime - previous.since
            let wait = Self.liveReloadWait(age: age, target: previousTarget)
            if wait > 0 {
                _ = waitForParts(deadline: wait) {
                    self.stateLock.lock()
                    defer { self.stateLock.unlock() }
                    guard !self.cancelled, !self.failed,
                          let current = self.renditions.first(where: { $0.prefix == prefix }) else { return true }
                    return current.completed.contains { $0 > previous.segment }
                }
            }
        }
        let target = liveTarget()
        stateLock.lock()
        // A splice can replace the rendition while the reload is waiting.
        guard let current = renditions.first(where: { $0.prefix == prefix }) else {
            stateLock.unlock()
            return "#EXTM3U\n"
        }
        let segments = livePublishedSegmentsLocked(current, videoPlaylist: prefix.isEmpty)
        if let last = segments.last, livePlaylistEdges[prefix]?.segment != last {
            livePlaylistEdges[prefix] = (last, ProcessInfo.processInfo.systemUptime)
        }
        let first = segments.first ?? firstRetainedSegment
        let durations = liveDurations
        let dates = liveProgramDates
        let starts = liveGenerationStarts
        let removed = liveDiscontinuitiesRemoved
        let startOffset = liveStartOffsetLocked(segments: segments, durations: durations)
        stateLock.unlock()
        return Self.renderLivePlaylist(
            prefix: prefix, target: target, firstRetained: first, segments: segments,
            durations: durations, generationStarts: starts, discontinuitiesRemoved: removed, dates: dates, fallbackDuration: config.liveSegmentSeconds,
            startOffset: Self.publishedLiveStart(startOffset, target: target))
    }

    /// How far behind the newest segment the player starts: everything the first playlist listed, the
    /// buffer the engine built before the player was bound. Fixed then, so every rendition agrees.
    func liveStartOffsetLocked(segments: [Int], durations: [Int: Double]) -> Double? {
        if liveStartSeconds == nil, !segments.isEmpty {
            liveStartSeconds = segments.reduce(0) { $0 + (durations[$1] ?? config.liveSegmentSeconds) }
        }
        return liveStartSeconds
    }

    /// The start offset a live playlist publishes: none below 2.5 target durations, where AVPlayer rejects it (-16831,
    /// measured: 8s refused and 10s taken at a 4s target, LiveAVPlayerTests).
    static func publishedLiveStart(_ offset: Double?, target: Int) -> Double? {
        guard let offset, offset >= Double(target) * 2.5 else { return nil }
        return offset
    }

    /// A rendition's playlist may answer: once a segment exists, and the first answer of the session
    /// only once the start buffer is built (under stateLock).
    func liveAnswerReadyLocked(_ rendition: Rendition) -> Bool {
        guard rendition.completed.contains(where: { $0 >= max(firstRetainedSegment, liveOpeningFloor ?? 0) }) else { return false }
        if liveStartSeconds != nil { return true }
        let buffered = liveBufferedSecondsLocked()
        return buffered > 0 && buffered >= config.liveBufferSeconds
    }

    /// A slow provider open must not consume the split audio wait before the first video file lands.
    var liveFirstAnswerDeadline: Double {
        stateLock.lock()
        let start = openingAudioPrefixLocked() == nil ? startedAt : (liveAudioWaitStarted ?? Date())
        stateLock.unlock()
        return Self.liveFirstAnswerWait(bufferSeconds: config.liveBufferSeconds, elapsed: Date().timeIntervalSince(start))
    }

    static func liveFirstAnswerWait(bufferSeconds: Double, elapsed: Double) -> Double {
        max(0, liveAudioWaitSeconds + bufferSeconds - elapsed)
    }

    /// The master's DEFAULT=YES slot. Muxed and server-supplied audio have no separate local file.
    func openingAudioPrefixLocked() -> String? {
        let tracks = inputAudioTracks ?? config.audioTracks
        guard !tracks.isEmpty else { return nil }
        let slot = RemuxAudioTrack.openingPosition(tracks)
        guard !tracks[slot].usesServerAudio, sdrSelection != nil || tracks.count > 1 || !config.tiers.isEmpty else { return nil }
        return audioPrefix(slot)
    }

    /// Each cut has one index across renditions. Low-latency clients can also read cuts held in memory.
    func liveOpeningRangeLocked(audio: String, includeParts: Bool = false) -> ClosedRange<Int>? {
        guard let video = renditions.first(where: { $0.prefix.isEmpty }),
              let sound = renditions.first(where: { $0.prefix == audio }) else { return nil }
        func available(_ track: Rendition) -> Set<Int> {
            guard includeParts else { return track.completed }
            var cuts = track.completed.union(track.writing)
            if config.liveLowLatencyTargetSeconds > 0 {
                for (n, parts) in track.liveParts where !parts.isEmpty { cuts.insert(n) }
            }
            return cuts
        }
        let shared = available(video).intersection(available(sound))
        guard let last = shared.max(), last >= firstRetainedSegment else { return nil }
        var first = last
        while first > firstRetainedSegment && shared.contains(first - 1) { first -= 1 }
        return first...last
    }

    /// Freeze the opening floor once, including when the subtitle playlist arrives first.
    func livePublishedSegmentsLocked(_ rendition: Rendition, videoPlaylist: Bool = false) -> [Int] {
        if !liveOpeningVideoPublished, let audio = openingAudioPrefixLocked() {
            guard let range = liveOpeningRangeLocked(audio: audio) else { return [] }
            if liveOpeningFloor == nil { liveOpeningFloor = range.lowerBound }
            // Do not include an unpaired cut in the first video playlist, even if the audio playlist was requested first.
            if videoPlaylist { liveOpeningVideoPublished = true }
            if rendition.prefix.isEmpty || rendition.prefix == audio { return Array(range) }
        }
        let first = max(firstRetainedSegment, liveOpeningFloor ?? 0)
        return rendition.completed.filter { $0 >= first }.sorted()
    }

    func liveBufferedSecondsLocked() -> Double {
        guard config.isLive, let primary = renditions.first(where: { $0.prefix.isEmpty }) else { return 0 }
        if let audio = openingAudioPrefixLocked() {
            guard let range = liveOpeningRangeLocked(audio: audio) else { return 0 }
            return range.reduce(0) { $0 + (liveDurations[$1] ?? config.liveSegmentSeconds) }
        }
        return primary.completed.filter { $0 >= firstRetainedSegment }.reduce(0) { $0 + (liveDurations[$1] ?? config.liveSegmentSeconds) }
    }

    /// The image track's live playlist: the primary rendition's window, one cue-less VTT per segment.
    func liveSubtitlePlaylist(_ sub: RemuxSubtitle) -> String {
        guard let rendition = rendition(withPrefix: "") else { return "#EXTM3U\n" }
        // LL-HLS: no start buffer and no EXT-X-START, the first full segment answers; and a report for every other playlist (Appendix B.1).
        let lowLatency = servesParts
        let ready: () -> Bool = { [weak self] in
            guard let self else { return true }
            self.stateLock.lock()
            defer { self.stateLock.unlock() }
            let answers = lowLatency ? !rendition.completed.isEmpty : self.liveAnswerReadyLocked(rendition)
            return answers || self.failed || self.cancelled
        }
        _ = lowLatency ? waitForParts(deadline: liveFirstAnswerDeadline, ready) : waitUntil(deadline: liveFirstAnswerDeadline, ready)
        return renderSubtitleWindow(sub, rendition: rendition, lowLatency: lowLatency)
    }

    func renderSubtitleWindow(_ sub: RemuxSubtitle, rendition: Rendition, lowLatency: Bool) -> String {
        let target = liveTarget(fixing: true)
        let subtitles = lowLatency ? sessionSubtitles() : []
        stateLock.lock()
        let segments = livePublishedSegmentsLocked(rendition)
        let first = segments.first ?? firstRetainedSegment
        let durations = liveDurations
        let dates = liveProgramDates
        let starts = liveGenerationStarts
        let removed = liveDiscontinuitiesRemoved
        let startOffset = lowLatency ? nil : liveStartOffsetLocked(segments: segments, durations: durations)
        let reports = lowLatency ? renditionReportsLocked(excluding: "sub\(sub.index).m3u8", subtitles: subtitles) : []
        stateLock.unlock()
        return Self.renderLivePlaylist(
            target: target, firstRetained: first, segments: segments, durations: durations, generationStarts: starts, discontinuitiesRemoved: removed,
            dates: dates, fallbackDuration: config.liveSegmentSeconds, startOffset: Self.publishedLiveStart(startOffset, target: target), initName: nil,
            segmentName: { "sub\(sub.index)-\($0).vtt" }, reports: reports, blockingReload: lowLatency)
    }

    /// The live playlist text from a snapshot of the session's live state (pure, host-testable).
    static func renderLivePlaylist(
        prefix: String, target: Int, firstRetained: Int, segments: [Int], durations: [Int: Double],
        generationStarts: [Int: Int], discontinuitiesRemoved: Int = 0, dates: [Int: Date], fallbackDuration: Double, startOffset: Double? = nil
    ) -> String {
        renderLivePlaylist(
            target: target, firstRetained: firstRetained, segments: segments, durations: durations, generationStarts: generationStarts,
            discontinuitiesRemoved: discontinuitiesRemoved, dates: dates, fallbackDuration: fallbackDuration, startOffset: startOffset,
            initName: { liveInitName(prefix: prefix, generation: $0) },
            segmentName: { prefix.isEmpty ? "seg\($0).m4s" : "\(prefix)-seg\($0).m4s" })
    }

    /// `initName` maps a generation to its MAP; nil writes no MAP (a WebVTT rendition has none).
    static func renderLivePlaylist(
        target: Int, firstRetained: Int, segments: [Int], durations: [Int: Double], generationStarts: [Int: Int], discontinuitiesRemoved: Int = 0,
        dates: [Int: Date], fallbackDuration: Double, startOffset: Double? = nil, initName: ((Int) -> String)?, segmentName: (Int) -> String,
        reports: [RenditionReport] = [], blockingReload: Bool = false
    ) -> String {
        func generation(of n: Int) -> Int { generationStarts.filter { $0.key <= n }.values.max() ?? 0 }
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]

        var out = "#EXTM3U\n#EXT-X-VERSION:7\n"
        if blockingReload { out += "#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES\n" }
        out += "#EXT-X-TARGETDURATION:\(target)\n"
        out += "#EXT-X-MEDIA-SEQUENCE:\(firstRetained)\n"
        // Splices at or before the first listed segment have left the playlist, the pruned ones included.
        out += "#EXT-X-DISCONTINUITY-SEQUENCE:\(discontinuitiesRemoved + generationStarts.keys.filter { $0 > 0 && $0 <= firstRetained }.count)\n"
        if let startOffset, startOffset > 0 { out += String(format: "#EXT-X-START:TIME-OFFSET=-%.3f,PRECISE=NO\n", startOffset) }
        var listed: Int? = nil
        for n in segments {
            let gen = generation(of: n)
            if listed != gen {
                if listed != nil { out += "#EXT-X-DISCONTINUITY\n" }
                if let initName { out += "#EXT-X-MAP:URI=\"\(initName(gen))\"\n" }
                if let date = dates[n] { out += "#EXT-X-PROGRAM-DATE-TIME:\(formatter.string(from: date))\n" }
                listed = gen
            }
            out += String(format: "#EXTINF:%.6f,\n", durations[n] ?? fallbackDuration)
            out += segmentName(n) + "\n"
        }
        return out + renditionReportLines(reports)
    }

    /// Subtitle playlist. An engine-decoded text track is cut on the session
    /// grid: cues only exist as far as the read loop has got, and one full-length
    /// segment is fetched once, at load. Measured on a paced link 2026-09-10,
    /// AVFoundation takes four at load then one just ahead of each video segment,
    /// which is where the demux already is. Everything else stays one segment.
    func subtitlePlaylist(streamIndex: Int) -> String? {
        awaitCopyGrid(deadline: Self.subtitleSegmentWaitSeconds)
        guard let sub = sessionSubtitles().first(where: { $0.index == streamIndex }) else { return nil }
        // Measured: selecting a rendition leaves the item's tracks unchanged, and its playlist is
        // refreshed while selected and never after. The request is the selection.
        noteSubtitleRequest(sub.index)

        // Live subtitles list the video's window, segments and target (authoring spec 5.6); an image track's bodies are cue-less.
        if config.isLive { return liveSubtitlePlaylist(sub) }

        if sub.isEngineText {
            requestSubtitleActivation(sub)
            _ = awaitTextDecoder(streamIndex: streamIndex)
            // One TARGETDURATION for every playlist of the session (Apple
            // authoring req 8.2), on the video's own grid.
            var out = "#EXTM3U\n#EXT-X-VERSION:7\n" + startTag
            out += "#EXT-X-TARGETDURATION:\(sessionTargetDuration())\n"
            out += "#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-MEDIA-SEQUENCE:0\n"
            for n in 0 ..< segmentCount {
                out += String(format: "#EXTINF:%.6f,\n", segmentDurationSeconds(n))
                out += "sub\(sub.index)-\(n).vtt\n"
            }
            out += "#EXT-X-ENDLIST\n"
            return out
        }

        let dur = max(1, Int(ceil(durationSeconds)))
        var out = "#EXTM3U\n#EXT-X-VERSION:7\n" + startTag
        out += "#EXT-X-TARGETDURATION:\(dur)\n"
        out += "#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-MEDIA-SEQUENCE:0\n"
        out += String(format: "#EXTINF:%.3f,\n", durationSeconds)
        out += "sub\(sub.index).vtt\n"
        out += "#EXT-X-ENDLIST\n"
        return out
    }

    /// The track's decoder, once the pipeline has built it.
    ///
    /// The decoders come up when the input opens, and AVFoundation can ask for a
    /// track before that: measured on an Apple TV, all ten segments of a 60s
    /// item arrived 250ms after the session started. Answering "not yet" with an
    /// empty body loses the whole track, because a VOD segment is fetched once.
    /// The playlist waits on this too, so by the time a segment can be asked for
    /// the answer is already there.
    func awaitTextDecoder(streamIndex: Int) -> TextSubtitleDecoder? {
        var decoder: TextSubtitleDecoder?
        _ = waitUntil(deadline: Self.subtitleSegmentWaitSeconds) { [weak self] in
            guard let self else { return true }
            self.stateLock.lock()
            decoder = self.textSubtitles[Int32(streamIndex)]
            // Built, not merely absent: a codec this build cannot decode never
            // gets an entry, and waiting the deadline out for it would hold the
            // playlist 25s and leave the track out of the picker anyway.
            let settled = self.subtitleDecodersBuilt || self.failed || self.cancelled || self.sourceReleased
            self.stateLock.unlock()
            return decoder != nil || settled
        }
        return decoder
    }

    /// Whether one read generation started before `end` and reached it. Caller holds stateLock.
    func readCoversLocked(through end: Double) -> Bool {
        if let from = readSpanFrom, from < end, readSpanUpTo >= end { return true }
        return readSpans.contains { $0.from < end && $0.upTo >= end }
    }

    func readCoversLocked(from start: Double, to end: Double, streamIndex: Int? = nil) -> Bool {
        guard let reached = readCoverageEndLocked(from: start, streamIndex: streamIndex) else { return false }
        return reached >= end
    }

    /// The read spans, the running one last; only those read with the track's decoder open when
    /// `streamIndex` is given. Caller holds stateLock.
    func readSpansLocked(streamIndex: Int?) -> [(from: Double, upTo: Double)] {
        let floor = streamIndex.flatMap { subtitleSpanFloor[Int32($0)] } ?? 0
        var spans = Array(readSpans.dropFirst(floor))
        if let from = readSpanFrom { spans.append((from: from, upTo: readSpanUpTo)) }
        return spans
    }

    func readCoverageEndLocked(from start: Double, streamIndex: Int? = nil) -> Double? {
        let spans = readSpansLocked(streamIndex: streamIndex)
        var reached = start
        var covered = false
        for span in spans.sorted(by: { $0.from < $1.from }) {
            if span.from > reached { break }
            if span.upTo < reached { continue }
            covered = true
            reached = max(reached, span.upTo)
        }
        return covered ? reached : nil
    }

    /// No span reaches this window's start, the running read began past it, and no seek or waiting
    /// media request is headed back there. Caller holds stateLock.
    func subtitleWindowUnreadLocked(segment: Int, from start: Double, streamIndex: Int) -> Bool {
        guard !sourceReleased, let anchor = sessionAnchorSeconds, let readFrom = readSpanFrom, readFrom > start + anchor else { return false }
        if readCoverageEndLocked(from: start + anchor, streamIndex: streamIndex) != nil { return false }
        if let seek = pendingSeekSegment, seek <= segment { return false }
        if let seek = activationSeekSegment, seek <= segment { return false }
        return !activeWaiters.keys.contains { $0 <= segment }
    }

    /// Nothing will bring the read to this window: it is unread and the player's media requests are past it. Caller holds stateLock.
    func subtitleWindowUnreachableLocked(segment: Int, from start: Double, streamIndex: Int) -> Bool {
        lastRequestedSegmentLocked() > segment && subtitleWindowUnreadLocked(segment: segment, from: start, streamIndex: streamIndex)
    }

    /// The last media segment asked for, or the start offset's before any request: a real request for
    /// segment 0 reads as 0, a session nobody has asked yet as its resume point. Caller holds stateLock.
    func lastRequestedSegmentLocked() -> Int {
        firstMediaRequestSeen ? lastRequestedSegment : segmentIndex(atSeconds: config.startOffsetSeconds)
    }

    /// The segment under the playhead: the last media segment asked for, less what the player
    /// reports buffered past the playhead; the last asked for when no fresh report exists. Caller holds stateLock.
    func playheadSegmentLocked() -> Int {
        let last = lastRequestedSegmentLocked()
        guard let ahead = playerAheadSeconds, Date().timeIntervalSince(playerAheadAt) < 3, !config.isLive else { return last }
        let end = segmentStartSeconds(last) + segmentDurationSeconds(last)
        return max(0, min(last, segmentIndex(atSeconds: max(0, end - ahead))))
    }

    /// A track with no decoder gets one on a restart at the playhead, or at a window asked for ahead of it.
    /// A track with a decoder that never read a window at or past the playhead restarts the read there.
    func requestSubtitleActivation(_ sub: RemuxSubtitle, at segment: Int? = nil, from start: Double? = nil) {
        guard !config.isLive, !config.describesInput, !sub.isExternal, sub.isImage || sub.isEngineText else { return }
        stateLock.lock()
        let index = Int32(sub.index)
        let hasDecoder = imageSubtitles[index] != nil || textSubtitles[index] != nil
        if !hasDecoder, !sourceUnusable, !cancelled, !failed {
            let playhead = playheadSegmentLocked()
            let target = segment.map { max($0, playhead) } ?? playhead
            let first = !pendingSubtitleActivations.contains(sub.index)
            pendingSubtitleActivations.insert(sub.index)
            activationSeekSegment = min(activationSeekSegment ?? target, target)
            if first { NSLog("[LocalRemuxer] subtitle track %d picked, decoder opens on a restart at segment %d", sub.index, target) }
        } else if hasDecoder, !sourceUnusable, !cancelled, !failed, let segment, let start, playheadSegmentLocked() <= segment,
                  subtitleWindowUnreadLocked(segment: segment, from: start, streamIndex: sub.index) {
            let target = min(segment, segmentIndex(atSeconds: start))
            activationSeekSegment = min(activationSeekSegment ?? target, target)
            NSLog("[LocalRemuxer] subtitle track %d never read segment %d, the read restarts at segment %d", sub.index, segment, target)
        }
        stateLock.unlock()
    }

    /// The app has played long enough: the converted audio tracks still inactive come up one per segment.
    func armTrackRamp() {
        guard !config.isLive else { return }
        stateLock.lock()
        rampArmed = true
        stateLock.unlock()
    }

    func textSubtitleWindow(streamIndex: Int, from start: Double, to end: Double) -> (decoder: TextSubtitleDecoder?, anchor: Double, read: Double, covered: Bool) {
        stateLock.lock()
        defer { stateLock.unlock() }
        let decoder = textSubtitles[Int32(streamIndex)]
        let anchor = sessionAnchorSeconds ?? 0
        var covered = sessionAnchorSeconds != nil && readCoversLocked(from: start + anchor, to: end + anchor, streamIndex: streamIndex)
        if sessionAnchorSeconds != nil, decoder?.isComplete == true, let from = readSpanFrom,
           from <= start + anchor, readSpanUpTo >= start + anchor {
            covered = true
        }
        return (decoder, anchor, demuxedUpTo, decoder != nil && covered)
    }

    func subtitleSegment(streamIndex: Int, segment: Int) -> String? {
        awaitCopyGrid(deadline: Self.subtitleSegmentWaitSeconds)
        guard segment >= 0, segment < segmentCount else { return nil }
        guard let sub = sessionSubtitles().first(where: { $0.index == streamIndex && $0.isEngineText }) else { return nil }

        // The cues this window shows come from the source `shift` seconds away from it: a delayed
        // track draws earlier cues, a track brought forward draws later ones.
        let shift = Double(timeOffsetMs(for: streamIndex)) / 1000
        let start = max(0, segmentStartSeconds(segment) - shift)
        let end = max(start, segmentStartSeconds(segment) + segmentDurationSeconds(segment) - shift)
        requestSubtitleActivation(sub, at: segment, from: start)
        var window = textSubtitleWindow(streamIndex: streamIndex, from: start, to: end)
        // The source is let go or held under a rung: nothing reads toward this window until the
        // copy returns, and a window unanswered past AVPlayer's 6 s loses the whole item.
        if !window.covered, sourceNotReading {
            NSLog("[LocalRemuxer] subtitle segment %d of stream %d has no source reading toward it, answered without cues", segment, streamIndex)
            return emptySubtitleBody()
        }
        func staysBehindTheRead() -> Bool {
            !waitUntil(deadline: Self.unreachableSubtitleGraceSeconds) { [weak self] in
                guard let self else { return true }
                self.stateLock.lock()
                defer { self.stateLock.unlock() }
                return self.failed || self.cancelled || !self.subtitleWindowUnreachableLocked(segment: segment, from: start, streamIndex: streamIndex)
            }
        }
        func behindTheRead() -> String {
            // AVPlayer asks two segments behind the playhead when the rendition changes (probed),
            // and after a seek it asks for every segment again, so these cues are not lost.
            NSLog("[LocalRemuxer] subtitle segment %d of stream %d is behind the read, answered without cues", segment, streamIndex)
            return emptySubtitleBody()
        }
        if !window.covered, window.decoder == nil {
            _ = awaitTextDecoder(streamIndex: streamIndex)
        } else if !window.covered, staysBehindTheRead() {
            return behindTheRead()
        }
        let deadline = Date().addingTimeInterval(Self.subtitleSegmentWaitSeconds)
        while true {
            var behind = false
            _ = waitUntil(deadline: max(0, deadline.timeIntervalSinceNow)) { [weak self] in
                guard let self else { return true }
                window = self.textSubtitleWindow(streamIndex: streamIndex, from: start, to: end)
                self.stateLock.lock()
                let dead = self.failed || self.cancelled
                // A pick's decoder opens on a restart that can land past this window.
                behind = !window.covered && !dead && window.decoder != nil
                    && self.subtitleWindowUnreachableLocked(segment: segment, from: start, streamIndex: streamIndex)
                self.stateLock.unlock()
                return window.covered || dead || behind
            }
            guard behind, deadline.timeIntervalSinceNow > 0 else { break }
            if staysBehindTheRead() { return behindTheRead() }
        }
        if !window.covered {
            NSLog("[LocalRemuxer] subtitle segment %d of stream %d awaits coverage at read head %.1fs, window ends %.1fs",
                  segment, streamIndex, window.read - window.anchor, end)
            return nil
        }
        guard let decoder = window.decoder else { return nil }

        var out = "WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:0,LOCAL:00:00:00.000\n"
        var cues = 0
        for cue in decoder.cues(from: start + window.anchor, to: end + window.anchor) where cue.end - window.anchor + shift > 0 {
            out += "\n" + webVTTTimestamp(cue.start - window.anchor + shift) + " --> " + webVTTTimestamp(cue.end - window.anchor + shift) + "\n"
            out += cue.text + "\n"
            cues += 1
        }
        // A window without a cue counts as nothing loaded: AVPlayer then asks for the next one, and the
        // next, to the end of the film. Paused, it runs past what the producer may read and fails the item
        // (measured: 64 empty windows in a row, then -12889). An unseen cue makes the window count.
        if cues == 0 {
            let from = segmentStartSeconds(segment)
            out += "\n" + webVTTTimestamp(from) + " --> " + webVTTTimestamp(from + segmentDurationSeconds(segment)) + "\n\u{200B}\n"
        }
        return out
    }

    /// The longest one segment's captions are waited for, over every request for it.
    static let liveCaptionRetrySeconds: TimeInterval = 2

    /// A request the player drops and repeats keeps the first one's start, so the wait always ends.
    func liveCaptionWaitStart(streamIndex: Int, segment: Int) -> DispatchTime {
        stateLock.lock()
        defer { stateLock.unlock() }
        let index = Int32(streamIndex)
        if let started = liveSubtitleFirstAsked[segment]?[index] { return started }
        let started = DispatchTime.now()
        liveSubtitleFirstAsked[segment, default: [:]][index] = started
        return started
    }

    func liveSubtitleBody(streamIndex: Int, segment: Int, expiredRequestStart: DispatchTime? = nil) -> String? {
        let index = Int32(streamIndex)
        stateLock.lock()
        guard let decoder = textSubtitles[index], let start = liveSegmentStarts[segment],
              let duration = liveDurations[segment] else {
            stateLock.unlock()
            return nil
        }
        // Compare at the precision we actually write. MLB splits a line at .201
        // while the video cuts at .200533. Its old half ends exactly at the
        // displayed boundary and cannot make the next VTT ready.
        let end = start + duration
        let startMS = (start * 1000).rounded()
        let endMS = (end * 1000).rounded()
        let cues = decoder.cues(from: start, to: end).filter {
            ($0.end * 1000).rounded() > startMS && ($0.start * 1000).rounded() < endMS
        }
        // A successful VTT covers its own interval, even if it was empty or
        // downloaded before the video cut. A later file cannot fill an earlier hole.
        let fresh = cues.contains { ($0.start * 1000).rounded() >= startMS }
        var confirmed = false
        var partial = false
        if let date = liveSubtitleDates[segment], let spans = liveSubtitleCoverage[index] {
            for span in spans {
                let from = span.start.timeIntervalSince(date)
                let to = span.end.timeIntervalSince(date)
                if from <= 0.001 && to >= duration - 0.001 { confirmed = true; break }
                if from < duration - 0.001 && to > 0.001 { partial = true }
            }
        }
        // One video cut may need several VTT files. A fresh line in the first
        // file cannot make a known gap in the rest of the cut safe to publish.
        if !confirmed && (!fresh || partial) {
            if let started = expiredRequestStart {
                // An isolated gap in an otherwise advancing track must not
                // cause the next request to skip its own wait.
                if (liveSubtitleLastRead[index] ?? DispatchTime(uptimeNanoseconds: 0)) < started {
                    liveSubtitleOutages.insert(index)
                }
            } else if !liveSubtitleOutages.contains(index) {
                stateLock.unlock()
                return nil
            }
        }
        stateLock.unlock()
        #if DEBUG
        NSLog("[LocalRemuxer] live VTT %d-%d %.3f..%.3f cues=%d fresh=%d confirmed=%d",
              streamIndex, segment, start, end, cues.count, fresh ? 1 : 0, confirmed ? 1 : 0)
        #endif
        if cues.isEmpty { return emptySubtitleBody() }
        var out = "WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:0,LOCAL:00:00:00.000\n"
        for cue in cues {
            out += "\n" + webVTTTimestamp(cue.start) + " --> " + webVTTTimestamp(cue.end) + "\n"
            out += cue.text + "\n"
        }
        return out
    }

    /// The source is let go, retrying, lost, or held under a rung: no read is heading for a cue window.
    var sourceNotReading: Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        return sourceReleased || producerHeld
    }

    /// The body a rendition with no bytes of its own resolves to: a structurally valid
    /// WebVTT file with no cues at all.
    ///
    /// Step 0 of this feature measured all three ways of making a rendition
    /// silent on a real Apple TV. Cues with a zero-width-space payload draw an
    /// empty caption box; cues pushed off-screen with `line:-200%` get clamped
    /// back into the title-safe area and draw their text. Only a track with no
    /// active cue draws nothing, because AVKit paints a caption background for
    /// any cue that is active. That is exactly the shape an image track needs.
    ///
    /// The X-TIMESTAMP-MAP is required of WebVTT segments by the authoring
    /// specification (req 5.3). Identity mapping, because the engine's own
    /// timeline starts at zero, unlike Jellyfin's WebVTT, which stamps
    /// MPEGTS:900000 and displaced every cue by 10 seconds when a file went
    /// through the server's HLS subtitle path.
    /// The bytes of a text track saved with a download, its ASS markup rendered and its cues shifted by the
    /// track's time offset, or nil when it has none on disk.
    func localSubtitleBody(streamIndex: Int) -> Data? {
        guard let data = rawLocalSubtitleBody(streamIndex: streamIndex) else { return nil }
        return servedSubtitleBody(data, shiftedBy: timeOffsetMs(for: streamIndex))
    }

    /// A sidecar's WebVTT fetched from the server once for the session and served with its ASS markup
    /// rendered and its cues shifted by the track's time offset; nil when the track is not a sidecar or the fetch failed.
    func remoteSubtitleBody(streamIndex: Int) -> Data? {
        guard let body = rawRemoteSubtitleBody(streamIndex: streamIndex) else { return nil }
        return servedSubtitleBody(body, shiftedBy: timeOffsetMs(for: streamIndex))
    }

    /// A device copy's or a sidecar's WebVTT as the file has it, no offset applied.
    func rawSubtitleBody(streamIndex: Int) -> Data? {
        rawLocalSubtitleBody(streamIndex: streamIndex) ?? rawRemoteSubtitleBody(streamIndex: streamIndex)
    }

    private func rawLocalSubtitleBody(streamIndex: Int) -> Data? {
        guard let sub = sessionSubtitles().first(where: { $0.index == streamIndex }), !sub.localVtt.isEmpty else { return nil }
        // JS hands over a file:// URI, which contents(atPath:) does not take.
        let path = sub.localVtt.hasPrefix("file://") ? (URL(string: sub.localVtt)?.path ?? sub.localVtt) : sub.localVtt
        return FileManager.default.contents(atPath: path)
    }

    private func rawRemoteSubtitleBody(streamIndex: Int) -> Data? {
        guard let sub = sessionSubtitles().first(where: { $0.index == streamIndex }), !sub.vttUrl.isEmpty, let url = URL(string: sub.vttUrl) else { return nil }
        stateLock.lock()
        let cached = remoteSubtitleBodies[streamIndex]
        stateLock.unlock()
        if let cached { return cached }
        guard let fetched = fetchTier(url).data else { return nil }
        stateLock.lock()
        remoteSubtitleBodies[streamIndex] = fetched
        stateLock.unlock()
        return fetched
    }

    /// The track's time offset as served now: the one set while the session runs, else the track's own.
    func timeOffsetMs(for streamIndex: Int) -> Int {
        stateLock.lock()
        defer { stateLock.unlock() }
        return subtitleTimeOffsets[streamIndex] ?? (inputSubtitles ?? config.subtitles).first(where: { $0.index == streamIndex })?.timeOffsetMs ?? 0
    }

    /// Moves a track's cues from the next body served on.
    func setSubtitleTimeOffset(streamIndex: Int, offsetMs: Int) {
        stateLock.lock()
        subtitleTimeOffsets[streamIndex] = offsetMs
        stateLock.unlock()
    }

    private func servedSubtitleBody(_ data: Data, shiftedBy offsetMs: Int) -> Data {
        let text = String(decoding: data, as: UTF8.self)
        let cleaned = cleanWebVttCues(text)
        if offsetMs == 0, cleaned == text { return data }
        return Data(shiftWebVtt(cleaned, byMs: offsetMs).utf8)
    }

    func emptySubtitleBody() -> String {
        "WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:0,LOCAL:00:00:00.000\n\n"
    }

    /// Display-set manifest for an image subtitle track, or nil if that stream
    /// is not one. Served to the app, which draws the images itself.
    func subtitleCueManifest(streamIndex: Int) -> Data? {
        if let sub = sessionSubtitles().first(where: { $0.index == streamIndex && $0.isImage }) { requestSubtitleActivation(sub) }
        stateLock.lock()
        let decoder = imageSubtitles[Int32(streamIndex)]
        let server = serverImageSubtitles[Int32(streamIndex)]
        let serverReadUpTo = serverImageReadUpTo[Int32(streamIndex)] ?? 0
        let readUpTo = config.isLive ? demuxedUpToOutput : demuxedUpTo
        let requestedSegment = lastRequestedSegmentLocked()
        let anchor = sessionAnchorSeconds ?? 0
        let start = segmentStartSeconds(requestedSegment)
        let end = config.isLive ? start : start + segmentDurationSeconds(requestedSegment)
        let localReadUpTo = readCoverageEndLocked(from: start + anchor, streamIndex: streamIndex).map { $0 - anchor }
        let localCovers = localReadUpTo.map { $0 >= end } ?? false
        stateLock.unlock()
        if let server, !config.isLive,
           Self.prefersServerImageSubtitles(localAvailable: decoder != nil, localCoversWindow: localCovers,
                                            localCoversStart: localReadUpTo != nil, localReadUpTo: localReadUpTo ?? 0, serverComplete: server.isComplete,
                                            serverReadUpTo: serverReadUpTo, windowStart: start) {
            return server.manifestJSON(demuxedUpTo: server.isComplete ? durationSeconds : serverReadUpTo)
        }
        return decoder?.manifestJSON(demuxedUpTo: readUpTo)
    }

    static func prefersServerImageSubtitles(localAvailable: Bool, localCoversWindow: Bool, localCoversStart: Bool,
                                            localReadUpTo: Double = 0, serverComplete: Bool, serverReadUpTo: Double, windowStart: Double) -> Bool {
        if serverComplete || !localAvailable { return true }
        if localCoversWindow { return false }
        if !localCoversStart { return true }
        return serverReadUpTo >= windowStart && serverReadUpTo > localReadUpTo
    }

    /// On-disk PNG for an image subtitle cue, addressed by its file name.
    func subtitleImageURL(_ name: String) -> URL? {
        let url = dir.appendingPathComponent(name)
        return FileManager.default.fileExists(atPath: url.path) ? url : nil
    }

}
