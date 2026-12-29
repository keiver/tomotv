//
//  RemuxSession+Segments.swift
//  TomoTV
//
//  Serving the primary/alternate-audio fMP4 segments and init to AVPlayer:
//  the bounded wait that drives seek-restarts when the player jumps outside
//  the producer's window, and the init/segment HTTP responses.
//

import Foundation
import Libavcodec
import Libavformat

extension RemuxSession {
    // MARK: - Segment serving

    static let segmentRecoveryLimit: TimeInterval = 60

    /// A completed segment goes out as a plain file; one still in production is
    /// held until it lands, and AVPlayer fails it after 6s without body bytes (-12889).
    func segmentResponse(_ n: Int, prefix: String = "") -> LocalHTTPResponse {
        guard n >= 0 else { return .notFound }
        stateLock.lock()
        let rendition = renditions.first { $0.prefix == prefix }
        lastRequestedSegment = n
        newestRequest[prefix] = n
        firstMediaRequestSeen = true
        // A copy that is gone is not demand on the source: AVPlayer asking after it again must not
        // read as leaving the rungs.
        let inRange = config.isLive ? n >= firstRetainedSegment : n < segmentCount
        let done = rendition?.completed.contains(n) == true
        // VOD lists the entire grid before the files exist. Pair the first requested picture
        // (including a resume) with its own audio index, without waiting on unselected tracks.
        let openingVideo = !config.isLive && prefix.isEmpty && !servedOpeningVideo
        let paired = !openingVideo || missingOpeningAudioLocked(n) == nil
        let alternative = prefix.isEmpty ? sdrPipeline : nil
        if prefix.isEmpty && inRange { sdrDemand = nil }
        let keepAlive = sdrSelection != nil && (prefix.isEmpty || prefix.hasPrefix("a"))
        let dead = failed || cancelled
        let landing = rendition.flatMap { landingSegmentLocked(n, $0) }
        if landing != nil, !sourceReleased { lastPrimaryDemandAt = Date() }
        // The copy serving counts too: a rung left for the copy is as idle as one left for another rung.
        if prefix.isEmpty, !config.isLive, !config.tiers.isEmpty { segmentsServed += 1 }
        stateLock.unlock()
        // A segment no stream will fill is answered by segmentURL with a stand-in, never a 404.
        if dead || !inRange { return .notFound }
        alternative?.suspendReadAhead(at: n)
        if let landing { return .data(landing, contentType: "video/iso.segment") }
        if prefix.isEmpty, !config.isLive, !config.tiers.isEmpty { stopIdleRungs() }
        if done, paired, let rendition {
            let file = dir.appendingPathComponent(rendition.segmentName(n))
            if FileManager.default.fileExists(atPath: file.path) {
                stateLock.lock()
                if !sourceReleased { lastPrimaryDemandAt = Date() }
                if openingVideo { servedOpeningVideo = true }
                stateLock.unlock()
                return .file(file, contentType: "video/iso.segment")
            }
        }
        if let deferred = mediaResponseDeferral(prefix: prefix) { return deferred }
        if config.isLive { return .streamed(contentType: "video/iso.segment") { [weak self] in self?.segmentURL(n, prefix: prefix) } }
        return .segment(contentType: "video/iso.segment", lead: keepAlive ? Self.stypBox : Data(),
                        padding: keepAlive ? Self.freeBox : Data()) { [weak self] request in
            guard let self, let url = self.segmentURL(n, prefix: prefix, request: request) else { return nil }
            guard openingVideo else { return url }
            return self.pairOpeningAudio(n, request: request) ? url : nil
        }
    }

    private func pairOpeningAudio(_ n: Int, request: SegmentRequest) -> Bool {
        // Discovery can finish while the video request waits. Re-read the master's choice now.
        guard !request.isAbandoned else { return false }
        stateLock.lock()
        if servedOpeningVideo {
            stateLock.unlock()
            return true
        }
        let audio = missingOpeningAudioLocked(n)
        stateLock.unlock()
        if let audio, segmentURL(n, prefix: audio, request: request) == nil { return false }
        guard !request.isAbandoned else { return false }
        stateLock.lock()
        servedOpeningVideo = true
        stateLock.unlock()
        return true
    }

    /// The usual case is already paired by the writer. Only ask the existing bounded segment
    /// reader for audio when it is absent, preserving its cancellation and end-of-track handling.
    func missingOpeningAudioLocked(_ n: Int) -> String? {
        guard let audio = openingAudioPrefixLocked(),
              renditions.first(where: { $0.prefix == audio })?.completed.contains(n) != true else { return nil }
        return audio
    }

    func initResponse(prefix: String = "", generation: Int = 0) -> LocalHTTPResponse {
        let url = dir.appendingPathComponent(Self.liveInitName(prefix: prefix, generation: generation))
        stateLock.lock()
        let dead = failed || cancelled
        stateLock.unlock()
        if dead { return .notFound }
        if FileManager.default.fileExists(atPath: url.path) {
            stateLock.lock()
            if !sourceReleased { lastPrimaryDemandAt = Date() }
            stateLock.unlock()
            return .file(url, contentType: "video/mp4")
        }
        if let deferred = mediaResponseDeferral(prefix: prefix) { return deferred }
        return .streamed(contentType: "video/mp4") { [weak self] in self?.initSegmentURL(prefix: prefix, generation: generation) }
    }

    func initSegmentURL(prefix: String = "", generation: Int = 0) -> URL? {
        let url = dir.appendingPathComponent(Self.liveInitName(prefix: prefix, generation: generation))
        // Written when the rendition's muxer is built, which happens as the
        // pipeline starts. AVPlayer asks for it before any segment. A failed
        // session (e.g. the video transcoder refusing the pixel format)
        // answers immediately instead of running out the clock, so the player
        // reaches its server fallback in milliseconds rather than 25s.
        _ = waitUntil(deadline: 25) { [weak self] in
            guard let self else { return true }
            if FileManager.default.fileExists(atPath: url.path) { return true }
            self.stateLock.lock()
            defer { self.stateLock.unlock() }
            return self.failed || self.cancelled || (prefix.isEmpty && self.sourceUnusable)
        }
        stateLock.lock()
        let dead = failed || cancelled
        stateLock.unlock()
        return !dead && FileManager.default.fileExists(atPath: url.path) ? url : nil
    }

    /// Blocking (bounded) fetch of a segment file, driving seek-restarts when
    /// the player jumps outside the producer's window. `prefix` selects the
    /// rendition ("" = primary, "aN" = alternate audio).
    func segmentURL(_ n: Int, prefix: String = "", request: SegmentRequest? = nil) -> URL? {
        resolvedSegment(n, prefix: prefix, request: request)?.url
    }

    // A shorter track can resolve to an earlier fragment. Only the SDR
    // caller accepts a cut without a URL, backed by the packet pipeline.
    private func resolvedSegment(_ n: Int, prefix: String, request: SegmentRequest?, allowDirect: Bool = false) -> (index: Int, url: URL?)? {
        guard n >= 0 else { return nil }
        stateLock.lock()
        newestRequest[prefix] = n
        if prefix.isEmpty, !config.isLive, n < segmentCount {
            if allowDirect { sdrDemand = n }
            // A switch can target a skipped fragment, including the last
            // one while the reader is parked at EOF.
            if !allowDirect, directSDR.contains(n), renditions.first?.completed.contains(n) != true {
                sdrDemand = nil
                activationSeekSegment = min(activationSeekSegment ?? n, n)
            }
        }
        stateLock.unlock()
        defer {
            if prefix.isEmpty, request?.isAbandoned == true {
                stateLock.lock()
                copyAbandonedAt = Date()
                stateLock.unlock()
            }
        }
        let deadline = Date().addingTimeInterval(20)
        awaitCopyGrid(deadline: 20)
        var availableRendition = rendition(withPrefix: prefix)
        while availableRendition == nil {
            stateLock.lock()
            let dead = failed || cancelled || (prefix.isEmpty && sourceUnusable)
            stateLock.unlock()
            if dead || request?.isAbandoned == true || Date() >= deadline { return nil }
            usleep(100_000)
            availableRendition = rendition(withPrefix: prefix)
        }
        guard let rendition = availableRendition else { return nil }

        stateLock.lock()
        lastRequestedSegment = n
        firstMediaRequestSeen = true
        // A request for a track prepared on demand is the pick: the pipeline brings it up on a
        // restart at the lowest segment asked for, and this request waits for that like any seek.
        if !rendition.active, !config.isLive {
            pendingAudioActivations.insert(prefix)
            activationSeekSegment = min(activationSeekSegment ?? n, n)
            playerBufferFilled = false
        }
        let inRange = config.isLive ? n >= firstRetainedSegment : n < segmentCount
        let direct = allowDirect && directSDR.contains(n)
        let done = rendition.completed.contains(n)
        let sessionFailed = failed || cancelled
        // Past the real end of the stream, or a span this track had nothing in: nothing will ever
        // produce this, so answer at once instead of waiting out the segment timeout.
        let neverMade = !done && neverProducedLocked(n, rendition: rendition)
        stateLock.unlock()
        if sessionFailed || !inRange { return nil }
        if direct { return (n, nil) }
        if neverMade { return standInURL(for: n, prefix: prefix, request: request) }

        let url = dir.appendingPathComponent(rendition.segmentName(n))
        if done, FileManager.default.fileExists(atPath: url.path) { return (n, url) }

        if prefix.isEmpty, !awaitCopyAdmission(until: deadline, request: request) { return nil }
        stateLock.lock()
        if !sourceReleased { lastPrimaryDemandAt = Date() }
        stateLock.unlock()

        // Behind the producer, or more than a step ahead of it: restart the pipeline at this
        // segment. The step is small and fixed, not the read-ahead depth: a request 10 segments
        // ahead of a producer with a 20-segment window used to wait for the 10 between to be
        // pulled at link speed (measured: 13.8s for a rebuild at 63s on a 30 Mb/s link).
        // A live source cannot seek; its playlist only lists produced segments.
        stateLock.lock()
        var seekHeld = initialSeekHeldLocked(n, prefix: prefix, allowDirect: allowDirect)

        // Register as an active waiter for the duration of the wait: the
        // producer never throttles while an uncompleted segment inside its
        // window has one (see the control block in runPipeline), so this
        // request can't starve because the playhead marker was dragged
        // backwards by another request in the meantime.
        activeWaiters[n, default: 0] += 1
        trackWaiters[prefix, default: [:]][n, default: 0] += 1
        stateLock.unlock()
        defer {
            stateLock.lock()
            if let count = activeWaiters[n], count > 1 { activeWaiters[n] = count - 1 } else { activeWaiters[n] = nil }
            if let count = trackWaiters[prefix]?[n], count > 1 { trackWaiters[prefix]?[n] = count - 1 } else { trackWaiters[prefix]?[n] = nil }
            stateLock.unlock()
        }

        // Bounded wait that re-asserts the seek when stranded.
        // pendingSeekSegment is last-writer-wins and consumed once, and the
        // HTTP server routes requests concurrently, so two racing requests can
        // overwrite each other's restart; the loser would otherwise wait out
        // the full deadline and 404 a segment the VOD playlist promises;
        // AVPlayer answers that by abandoning the seek position and snapping
        // back to its buffer (this shipped once: a resume at 226s snapped to
        // ~0s and the back-out's Stopped report wiped the server resume
        // point). Only a waiter near the playhead that may seek re-asserts, so
        // a request left over from a scrub can't drag the producer around.
        // The 20s deadline stretches to a hard ceiling while input recovery is
        // live: 404ing a promised segment mid-recovery would demote the whole
        // session to the server over a stall the pipeline is already healing.
        let recoveryDeadline = Date().addingTimeInterval(Self.segmentRecoveryLimit)
        var ticks = 0
        while true {
            stateLock.lock()
            let current = renditions.first { $0.prefix == prefix }
            let completed = current?.completed.contains(n) == true || (allowDirect && directSDR.contains(n))
            let dead = failed || cancelled || (prefix.isEmpty && sourceUnusable)
            let ended = !completed && current.map { neverProducedLocked(n, rendition: $0) } == true
            let producingNow = producingSegment
            let inRecovery = recovering
            if !config.isLive && !completed && !dead && !ended && (seekHeld || (ticks >= 20 && ticks % 10 == 0))
                && pendingSeekSegment == nil && activationSeekSegment == nil
                && abs(n - lastRequestedSegment) <= aheadWindow,
               maySeekLocked(n, prefix: prefix) {
                if seekForStrandedLocked(n, prefix: prefix, producing: producingNow) {
                    NSLog("[LocalRemuxer] %@ for stranded segment %d (producing %d)", seekHeld ? "Held seek made" : "Re-asserting seek", n, producingNow)
                }
                seekHeld = false
            }
            stateLock.unlock()
            if completed || dead || ended { break }
            if request?.isAbandoned == true {
                break
            }
            let now = Date()
            if now >= deadline && !(inRecovery && now < recoveryDeadline) { break }
            ticks += 1
            usleep(100_000)
        }

        stateLock.lock()
        let current = renditions.first { $0.prefix == prefix }
        let completed = current?.completed.contains(n) == true
        let alive = !failed && !cancelled
        let ok = alive && completed
        let handedOff = alive && allowDirect && directSDR.contains(n)
        let ranOut = alive && !completed && current.map { neverProducedLocked(n, rendition: $0) } == true
        let producingAtEnd = producingSegment
        let playheadAtEnd = lastRequestedSegment
        stateLock.unlock()
        // The read ran out, or the cut came up empty for this track, while the request waited.
        if handedOff { return (n, nil) }
        if ranOut, request?.isAbandoned != true { return standInURL(for: n, prefix: prefix, request: request) }
        if !ok {
            NSLog("[LocalRemuxer] Segment request %d%@ unserved (producing %d, playhead %d)",
                  n, prefix.isEmpty ? "" : " [\(prefix)]", producingAtEnd, playheadAtEnd)
        }
        return ok && FileManager.default.fileExists(atPath: url.path) ? (n, url) : nil
    }

    /// A declared segment this rendition will never hold: the read reached the end of the file before
    /// it, or the cut found none of the track's samples in it. The playlist is written from the item's
    /// runtime, which is its LONGEST stream, so a file whose audio outlasts the picture (or the
    /// reverse) lists segments one side never fills. A 404 there is a -1100 that fails the item at
    /// its very end instead of ending it (measured on Apple TV: an episode with 8s of audio past its
    /// last frame). Caller holds stateLock.
    func neverProducedLocked(_ n: Int, rendition: Rendition) -> Bool {
        !config.isLive && ((reachedEnd && n > lastProducedSegment) || rendition.empty.contains(n))
    }

    /// Answers such a segment with the track's nearest one below it. Those samples are ones the
    /// player already holds, so the stand-in adds none and AVPlayer runs on to ENDLIST and posts its
    /// end, with every sample of the longer stream played (StreamEndTests, on the host's AVPlayer).
    /// A stand-in on disk is handed over as it is, leaving the playhead where the player is, and is
    /// kept from the prune for the next empty request. One still landing, or pruned before it was
    /// first needed, goes through the normal path, which waits for it or makes it again.
    private func standInURL(for n: Int, prefix: String, request: SegmentRequest?) -> (index: Int, url: URL?)? {
        stateLock.lock()
        let rendition = renditions.first { $0.prefix == prefix }
        let ceiling = reachedEnd ? min(n - 1, lastProducedSegment) : n - 1
        var standIn: Int?
        if let rendition {
            standIn = stride(from: ceiling, through: 0, by: -1).first { !rendition.empty.contains($0) }
            if let standIn { rendition.standIns.insert(standIn) }
        }
        let held = standIn.map { rendition?.completed.contains($0) == true } ?? false
        stateLock.unlock()
        guard let standIn, let rendition else { return nil }
        NSLog("[LocalRemuxer] segment %d%@ holds no media: answered with segment %d", n, prefix.isEmpty ? "" : " [\(prefix)]", standIn)
        let file = dir.appendingPathComponent(rendition.segmentName(standIn))
        if held, FileManager.default.fileExists(atPath: file.path) { return (standIn, file) }
        return resolvedSegment(standIn, prefix: prefix, request: request)
    }

    // Admission releases stateLock. A writer or direct cut can satisfy the
    // request before waiter registration, even if the reader has moved on.
    func initialSeekHeldLocked(_ n: Int, prefix: String, allowDirect: Bool) -> Bool {
        guard !config.isLive, !(allowDirect && directSDR.contains(n)),
              renditions.first(where: { $0.prefix == prefix })?.completed.contains(n) != true else { return false }
        guard maySeekLocked(n, prefix: prefix) else { return true }
        seekForStrandedLocked(n, prefix: prefix, producing: producingSegment)
        return false
    }

    /// Whether a request for segment `n` of a track may restart the pipeline at it: it stands, and no
    /// standing request near the playhead waits below it, since a restart there reaches both. Caller holds stateLock.
    func maySeekLocked(_ n: Int, prefix: String) -> Bool {
        guard requestStandsLocked(n, prefix: prefix) else { return false }
        return !trackWaiters.contains { track, segments in
            segments.keys.contains { $0 < n && abs($0 - lastRequestedSegment) <= aheadWindow && requestStandsLocked($0, prefix: track) }
        }
    }

    /// A request stands until its track asks for a segment more than the seek step from it. Caller holds stateLock.
    func requestStandsLocked(_ n: Int, prefix: String) -> Bool {
        newestRequest[prefix].map { abs($0 - n) <= seekAheadWindow } ?? true
    }

    /// Queues the restart a stranded request needs, and says whether it did. Caller holds stateLock.
    /// A segment behind the producer that the primary already holds is one only the requesting
    /// track lacks: it goes through the activation seek, since the control block drops a plain
    /// seek for a segment the primary has. A request ahead of a generation restarted for a pick
    /// waits for that generation to reach it rather than restarting forward over it.
    @discardableResult
    func seekForStrandedLocked(_ n: Int, prefix: String, producing: Int) -> Bool {
        let behind = n < producing
        let ahead = n > producing + seekAheadWindow
        guard behind || ahead else { return false }
        // A segment cut and still landing on disk is made, not missing: the wait sees it complete.
        if behind, let track = renditions.first(where: { $0.prefix == prefix }) {
            if track.writing.contains(n) { return false }
            // Video can advance before this audio muxer sees its next boundary.
            if let cursor = track.audioSegment, cursor <= n { return false }
        }
        if ahead, activationGeneration, n <= activationSpanEnd + seekAheadWindow { return false }
        // A jump empties AVPlayer's buffer; refilling it is a start, not a drain.
        playerBufferFilled = false
        if behind, !prefix.isEmpty, renditions.first.map({ $0.completed.contains(n) || $0.writing.contains(n) }) == true {
            activationSeekSegment = min(activationSeekSegment ?? n, n)
        } else {
            pendingSeekSegment = n
        }
        return true
    }

    func awaitCopyAdmission(until deadline: Date, request: SegmentRequest? = nil) -> Bool {
        while true {
            stateLock.lock()
            let dead = failed || cancelled || sourceUnusable
            let hasAlternative = hasLiveRungAlternativeLocked()
            let wire = testLinkBps ?? wireLinkBps ?? 0
            let affordable = !hasAlternative || sourceBandwidth <= 0 || wire >= Double(sourceBandwidth) * 1.2 || copyBufferHoldsLocked()
            let ready = !sourceReleased && affordable
            stateLock.unlock()
            if dead || request?.isAbandoned == true { return false }
            if ready { return true }
            if Date() >= deadline { return false }
            usleep(100_000)
        }
    }

    private func mediaResponseDeferral(prefix: String) -> LocalHTTPResponse? {
        if prefix.isEmpty { return copyResponseDeferral() }
        stateLock.lock()
        defer { stateLock.unlock() }
        if failed || cancelled { return .notFound }
        if sourceUnusable { return .gone }
        if sourceReleased || !sourceReady { return .temporarilyUnavailable }
        return nil
    }

    func rendition(withPrefix prefix: String) -> Rendition? {
        stateLock.lock()
        defer { stateLock.unlock() }
        return renditions.first { $0.prefix == prefix }
    }

    func waitUntil(deadline seconds: Double, _ condition: () -> Bool) -> Bool {
        let end = Date().addingTimeInterval(seconds)
        while Date() < end {
            if condition() { return true }
            usleep(100_000)
        }
        return condition()
    }

}

extension RemuxSession {
    /// Only an actual request may move the primary window. The converter reads
    /// either a committed packet stream or a primary fragment, sharing audio.
    func sdrFile(_ requested: Int?, request: SegmentRequest) -> URL? {
        var expectedGeneration: Int?
        var videoIndex: Int?
        var direct = false
        guard !request.isAbandoned else { return nil }
        if let index = requested {
            let start = DispatchTime.now()
            stateLock.lock()
            let pipeline = index >= 0 && index < segmentCount ? sdrPipeline : nil
            stateLock.unlock()
            expectedGeneration = pipeline?.select(index)
            guard let source = resolvedSegment(index, prefix: "", request: request, allowDirect: true) else {
                EngineLog.rendition(dir, "sdr-seg\(index) source unavailable waitMs=\(EngineLog.elapsedMs(start))")
                return nil
            }
            videoIndex = source.index
            direct = source.url == nil
            let audioStart = DispatchTime.now()
            let paired = pairOpeningAudio(index, request: request)
            let sourceMs = Int((audioStart.uptimeNanoseconds - start.uptimeNanoseconds) / 1_000_000)
            EngineLog.rendition(dir, "sdr-seg\(index) sourceMs=\(sourceMs) audioMs=\(EngineLog.elapsedMs(audioStart)) paired=\(paired) duration=\(segmentDurationSeconds(index))")
            guard paired else { return nil }
        }
        stateLock.lock()
        let existing = sdrPipeline
        stateLock.unlock()
        let abandoned = { request.isAbandoned || self.isCancelled || self.hasFailed }
        if let existing {
            let file = existing.file(videoIndex, expectedGeneration: expectedGeneration, abandoned: abandoned)
            // A discarded input (seek, unsafe GOP or exhausted packet budget)
            // can be recovered by the ordinary primary seek and file decoder.
            guard file == nil, direct, let videoIndex, !abandoned() else { return file }
            stateLock.lock()
            let stillRequested = sdrDemand == videoIndex && newestRequest[""] == videoIndex
            stateLock.unlock()
            guard stillRequested else { return nil }
            EngineLog.rendition(dir, "sdr-seg\(videoIndex) recovering from primary")
            guard segmentURL(videoIndex, request: request) != nil else { return nil }
            return existing.file(videoIndex, expectedGeneration: expectedGeneration, abandoned: abandoned)
        }
        guard let map = initSegmentURL(), let header = try? Data(contentsOf: map) else { return nil }
        stateLock.lock()
        guard !failed, !cancelled else {
            stateLock.unlock()
            return nil
        }
        if sdrPipeline == nil, let selection = sdrSelection {
            sdrPipeline = VideoRenditionPipeline(directory: dir, prefix: "sdr", header: header, source: { [weak self] n in
                guard let self else { return nil }
                self.stateLock.lock()
                let primary = self.renditions.first { $0.prefix.isEmpty }
                let available = !self.cancelled && !self.failed && primary?.completed.contains(n) == true
                self.stateLock.unlock()
                guard available, let primary else { return nil }
                return self.dir.appendingPathComponent(primary.segmentName(n))
            }, retained: { [weak self] n in
                guard let self else { return false }
                self.stateLock.lock()
                defer { self.stateLock.unlock() }
                return !self.cancelled && !self.failed &&
                    (self.directSDR.contains(n) || self.renditions.first?.completed.contains(n) == true)
            }, recordSize: { [weak self] index, bytes in
                guard let self else { return }
                let duration = self.segmentDurationSeconds(index)
                self.stateLock.lock()
                self.renditionBitrates["sdr", default: SegmentBitrates()].record(index: index, bytes: bytes, duration: duration)
                self.stateLock.unlock()
            }, factory: { [weak self] input in
                guard let self, input.pointee.nb_streams == 1, let stream = input.pointee.streams[0],
                      let encoder = VideoTranscoder.makeSdr(stream: stream, settings: selection.settings) else { return nil }
                let rendition = Rendition(prefix: "sdr", inputStreams: [0], transcoder: nil, videoTranscoder: encoder)
                guard self.buildMuxer(for: rendition, input: input, expectedVideo: selection.configuration,
                                      onFailure: { NSLog("[LocalRemuxer] SDR: %@", $0) }) else { return nil }
                return rendition
            })
        }
        let pipeline = sdrPipeline
        stateLock.unlock()
        return pipeline?.file(videoIndex, abandoned: abandoned)
    }

    private func probeVideo(_ encoder: VideoTranscoder, input: UnsafeMutablePointer<AVFormatContext>, videoIn: Int32,
                            profile: VideoTranscoder.EncoderProfile, target: Int, width: Int32, height: Int32, requireBT709: Bool,
                            canDecode: (UnsafeMutablePointer<AVStream>) -> Bool,
                            reject: @escaping (String) -> VideoCodecDeclaration.ProbeResult) -> VideoCodecDeclaration.ProbeResult {
        let probe = Rendition(prefix: "video-probe", inputStreams: [videoIn], transcoder: nil, videoTranscoder: encoder)
        defer { probe.freeMuxer() }
        var header = Data()
        guard buildMuxer(for: probe, input: input, captureInit: { header = $0 }, onFailure: { _ = reject($0) }) else { return .rejected }
        guard let output = VideoCodecDeclaration.configuration(in: header) else { return reject("missing decoder configuration") }
        guard output.width == width, output.height == height else { return reject("resolution changed") }
        guard !requireBT709 || output.isBT709VideoRange else { return reject("expected limited-range BT.709") }
        switch output.validateLevel(for: profile) {
        case .levelExceeded:
            _ = reject("\(output.codecs) outside HLS limits at \(target) b/s")
            return .levelExceeded
        case .rejected:
            return reject("unexpected profile or level \(output.codecs)")
        case .accepted:
            break
        }
        let supported = FragmentBuffer(input: header).withInput { input -> Bool? in
            guard input.pointee.nb_streams == 1, let video = input.pointee.streams[0] else { return false }
            return video.pointee.codecpar.pointee.codec_id == profile.codec && canDecode(video)
        }
        guard supported == true else { return reject("\(output.codecs) decoder setup failed") }
        return .accepted(output)
    }

    func resolvedPrimary(input: UnsafeMutablePointer<AVFormatContext>, videoIn: Int32, videoRate: Int)
        -> (encoder: VideoTranscoder, selection: VideoTranscoder.RateSelection)? {
        guard let stream = input.pointee.streams[Int(videoIn)] else { return nil }
        let source = stream.pointee.codecpar.pointee
        var first: VideoTranscoder?
        let selection = VideoTranscoder.selectRate(videoRate) { rate in
            guard !isCancelled, let encoder = VideoTranscoder(inputStream: stream, videoRate: rate),
                  let params = encoder.encoderParameters else { return .rejected }
            let profile: VideoTranscoder.EncoderProfile = params.pointee.codec_id == AV_CODEC_ID_HEVC ? .hevcMain10 : .h264
            let result = probeVideo(encoder, input: input, videoIn: videoIn, profile: profile, target: rate,
                                    width: source.width, height: source.height, requireBT709: false, canDecode: DeviceDecode.canDecode) { reason in
                NSLog("[LocalRemuxer] primary: rejected %@", reason)
                return .rejected
            }
            // Reuse the open encoder on the common path. Release each trial before opening another session.
            if rate == videoRate, case .accepted = result { first = encoder }
            return result
        }
        guard !isCancelled, let selection,
              let encoder = first ?? VideoTranscoder(inputStream: stream, videoRate: selection.target) else { return nil }
        return (encoder, selection)
    }

    /// Resolve the codec before publishing the master. Every later run uses the same encoder.
    func resolvedSdr(_ wanted: VideoTranscoder.SDRSettings, input: UnsafeMutablePointer<AVFormatContext>, videoIn: Int32,
                     canDecode: (UnsafeMutablePointer<AVStream>) -> Bool = DeviceDecode.canDecode) -> VideoTranscoder.SDRSelection? {
        guard videoIn >= 0, videoIn < input.pointee.nb_streams, let stream = input.pointee.streams[Int(videoIn)] else { return nil }
        let started = DispatchTime.now()
        // A reopened fMP4 map can carry the pixel aspect on the stream alone.
        var request = wanted
        request.sampleAspectRatio = av_guess_sample_aspect_ratio(input, stream, nil)
        var rejections: [String] = []
        let selected = request.selectingEncoder(main10: DeviceDecode.main10ForEncoder) { settings in
            guard !isCancelled else { return .rejected }
            func reject(_ reason: String) -> VideoCodecDeclaration.ProbeResult {
                let message = "\(settings.encoder) (\(reason))"
                rejections.append(message)
                NSLog("[LocalRemuxer] SDR: rejected %@", message)
                return .rejected
            }
            guard let encoder = VideoTranscoder.makeSdr(stream: stream, settings: settings) else {
                return reject("encoder setup failed")
            }
            return probeVideo(encoder, input: input, videoIn: videoIn, profile: settings.encoder, target: settings.target,
                              width: settings.width, height: settings.height, requireBT709: true, canDecode: canDecode, reject: reject)
        }
        guard !isCancelled else { return nil }
        stateLock.lock()
        sdrRejections = rejections
        stateLock.unlock()
        guard let selected else {
            NSLog("[LocalRemuxer] SDR: no playable encoder output at %dx%d, the master lists no SDR variant", wanted.width, wanted.height)
            return nil
        }
        NSLog("[LocalRemuxer] SDR: %@ %dx%d at %ld b/s, selected in %ld ms", selected.configuration.codecs, wanted.width, wanted.height, selected.settings.target, EngineLog.elapsedMs(started))
        return selected
    }
}
