//
//  LocalRemuxer.swift
//  TomoTV
//
//  React Native module for the local remux engine. Owns the single active
//  RemuxSession and the loopback HTTP server, and routes the server's request
//  paths (/{token}/master.m3u8, media.m3u8, init.mp4, segN.m4s, subN.m3u8)
//  into the session.
//

import Foundation
// Required with react-native-tvos's prebuilt React core (React.framework + VFS
// overlay): the bridging header's <React/RCTEventEmitter.h> resolves as
// framework-module content there, so the class only becomes visible to Swift
// through an explicit module import. Same trap AudioQueuePlayer.swift documents.
import React
import UIKit
import VideoToolbox

@objc(LocalRemuxer)
class LocalRemuxer: RCTEventEmitter {

    private static let lock = NSLock()

    /// Live sessions by token, newest last.
    ///
    /// This was a single `RemuxSession?`, and starting a new one stopped the old
    /// one outright, which deleted its segment directory. When two player
    /// screens overlap (React mounts the incoming screen before the outgoing one
    /// unmounts) the still-visible player lost its segments mid-playback: the
    /// picture froze on the last decoded frame while already-buffered audio
    /// played on. Every request already carries its session's token, so serving
    /// both costs one extra pipeline thread and one ±20-segment window on disk
    /// for the moment they overlap, and each player tears down the session it
    /// actually owns.
    private static var sessions: [String: RemuxSession] = [:]
    /// Start order, so the oldest is evicted first when the cap is hit.
    private static var sessionOrder: [String] = []
    /// The playing channel plus the live ring's hot sessions. Past that something is leaking,
    /// and evicting the oldest is better than unbounded threads and disk.
    private static let maxSessions = 4

    /// Playlist shims by token (PlaylistShim.swift, server-lane resume).
    /// Cheap (two cached strings each), same overlap-and-evict story as
    /// sessions.
    private static var shims: [String: PlaylistShim] = [:]
    private static var shimOrder: [String] = []
    private static let maxShims = 2

    /// Frame providers by token (FrameGrabber.swift): chapter keyframes for the lanes
    /// that run no remux session. Same overlap-and-evict story as shims.
    private static var frameProviders: [String: FrameProvider] = [:]
    private static var frameOrder: [String] = []
    private static let maxFrameProviders = 2

    /// Keyframe posters for cards without artwork (PosterQueue.swift), one job at a time.
    private static let posters = PosterQueue()
    /// Live channel frames for the guide's cards (LiveFrameQueue.swift), one grab at a time.
    private static let liveFrames = LiveFrameQueue()
    /// The library-file probe in flight: a session starting beside it would time only its share of the link.
    private static var measuring: RateProbe?

    private static var server: LocalHTTPServer?

    private static let memoryPressure = MemoryPressureMonitor.start()

    /// The most recent session's plan, held so a listener that subscribes after
    /// the pipeline thread has already decided still receives it. The plan is
    /// produced within milliseconds of startRemux resolving, so a JS subscriber
    /// set up in response to that promise would otherwise race it.
    private static var lastPlan: [String: Any]?
    private static var hasListeners = false

    @objc override static func requiresMainQueueSetup() -> Bool { false }

    override init() {
        super.init()
        _ = Self.memoryPressure
    }

    /// What this build can emit. JS runs ahead of native on every Metro reload, and subscribing
    /// to an event the running binary does not declare is a hard error in RCTEventEmitter.
    @objc override func constantsToExport() -> [AnyHashable: Any]! { ["events": supportedEvents() ?? []] }

    // RCTEventEmitter.h carries no nullability audit, so the imported Swift
    // signature is the implicitly-unwrapped [String]!.
    override func supportedEvents() -> [String]! { ["onEnginePlan", "onEngineThroughput", "onEngineTier", "onEngineFailed", "onEngineStage", "onEngineSubtitleRequest", "onEngineImageSubtitlesChanged", "onEngineLink", "onEngineLive", "onLiveFrame"] }

    override func startObserving() {
        Self.lock.lock()
        Self.hasListeners = true
        let pending = Self.lastPlan
        Self.lock.unlock()
        if let pending { sendEvent(withName: "onEnginePlan", body: pending) }
    }

    override func stopObserving() {
        Self.lock.lock()
        Self.hasListeners = false
        Self.lock.unlock()
    }

    /// Tokens whose session this module instance started. One instance exists per
    /// React runtime, so these are the sessions a Metro reload orphans.
    private var ownedTokens: Set<String> = []

    /// Runtime teardown (Metro reload, host shutdown). The JS stop calls race the
    /// dying runtime and can be dropped, so the sessions this runtime started are
    /// stopped here. Scoped to this instance: a newer runtime's sessions live on.
    override func invalidate() {
        super.invalidate()
        Self.lock.lock()
        var orphans: [RemuxSession] = []
        for token in ownedTokens {
            guard let session = Self.sessions.removeValue(forKey: token) else { continue }
            Self.sessionOrder.removeAll { $0 == token }
            orphans.append(session)
        }
        ownedTokens.removeAll()
        Self.lock.unlock()
        for orphan in orphans {
            NSLog("[LocalRemuxer] stopping session %@ left by runtime teardown", orphan.token)
            orphan.stop()
        }
    }

    /// Called on the pipeline thread. Emitting with no listeners registered
    /// makes RCTEventEmitter warn, so the plan is only sent when someone is
    /// listening; it is retained either way for a later subscriber.
    private func publish(plan: [String: Any]) {
        Self.lock.lock()
        Self.lastPlan = plan
        let listening = Self.hasListeners
        Self.lock.unlock()
        if listening { sendEvent(withName: "onEnginePlan", body: plan) }
    }

    /// Send throughput samples only while JS listens. Nothing is retained.
    private func publish(throughput sample: [String: Any]) {
        Self.lock.lock()
        let listening = Self.hasListeners
        Self.lock.unlock()
        if listening { sendEvent(withName: "onEngineThroughput", body: sample) }
    }

    /// The measured link rate, sent only while JS listens; the app turns it into AVPlayer's cap.
    private func publish(link: [String: Any]) {
        Self.lock.lock()
        let listening = Self.hasListeners
        Self.lock.unlock()
        if listening { sendEvent(withName: "onEngineLink", body: link) }
    }

    /// What the session did with its Slipstream tier; the JS listener is attached before startRemux.
    private func publish(tier report: [String: Any]) {
        Self.lock.lock()
        let listening = Self.hasListeners
        Self.lock.unlock()
        if listening { sendEvent(withName: "onEngineTier", body: report) }
    }

    /// The session's first pipeline failure, sent only while JS listens; nothing is retained.
    private func publish(failure: [String: Any]) {
        Self.lock.lock()
        let listening = Self.hasListeners
        Self.lock.unlock()
        if listening { sendEvent(withName: "onEngineFailed", body: failure) }
    }

    /// A live input lost and reopening in its session, or reopened, sent only while JS listens.
    private func publish(live: [String: Any]) {
        Self.lock.lock()
        let listening = Self.hasListeners
        Self.lock.unlock()
        if listening { sendEvent(withName: "onEngineLive", body: live) }
    }

    /// A startup step the session finished, sent only while JS listens.
    private func publish(stage: [String: Any]) {
        Self.lock.lock()
        let listening = Self.hasListeners
        Self.lock.unlock()
        if listening { sendEvent(withName: "onEngineStage", body: stage) }
    }

    /// A subtitle rendition AVPlayer asked for, sent only while JS listens.
    private func publish(subtitleRequest: [String: Any]) {
        Self.lock.lock()
        let listening = Self.hasListeners
        Self.lock.unlock()
        if listening { sendEvent(withName: "onEngineSubtitleRequest", body: subtitleRequest) }
    }

    /// A live burst frame just written, sent only while JS listens; the card shows it at once.
    private func publish(liveFrame: [String: Any]) {
        Self.lock.lock()
        let listening = Self.hasListeners
        Self.lock.unlock()
        if listening { sendEvent(withName: "onLiveFrame", body: liveFrame) }
    }

    // MARK: - Routing

    private static func route(_ path: String, query: [String: String]) -> LocalHTTPResponse {
        let parts = path.split(separator: "/").map(String.init)
        guard parts.count == 2 else { return .notFound }

        // The token in the path selects the session, so a player that is being
        // superseded keeps being served until it tears itself down.
        lock.lock()
        let shim = shims[parts[0]]
        let provider = frameProviders[parts[0]]
        let current = sessions[parts[0]]
        lock.unlock()
        if let shim {
            if parts[1] == "master.m3u8" { return shim.masterResponse() }
            if parts[1].hasPrefix("p"), parts[1].hasSuffix(".m3u8"),
               let n = Int(parts[1].dropFirst(1).dropLast(5)) {
                return shim.mediaResponse(n)
            }
            if parts[1].hasPrefix("i"), parts[1].hasSuffix(".mp4"),
               let n = Int(parts[1].dropFirst(1).dropLast(4)) {
                return shim.initResponse(n)
            }
            return .notFound
        }
        if let provider {
            if let response = provider.iframes?.route(parts[1]) { return response }
            if let ms = RemuxSession.frameMilliseconds(parts[1]), let url = provider.grabber.chapterFrame(atMilliseconds: ms) {
                return .file(url, contentType: "image/jpeg")
            }
            return .notFound
        }
        guard let current else { return .notFound }
        return current.route(parts[1], query: query)
    }

    // MARK: - JS API

    /// Start a remux session. Config keys:
    ///   inputUrl: String           : Jellyfin /stream?Static=true URL
    ///   audioTracks: [{index, name, language}] : preferred track first (the
    ///                                JS caller sorts: user selection, else
    ///                                Jellyfin default; position 0 becomes
    ///                                DEFAULT=YES); empty means "pick the best
    ///                                audio stream"
    ///   durationSeconds: Double    : item runtime from Jellyfin metadata
    ///   subtitles: [{index, name, language, vttUrl, isDefault, isForced, isImage, isEngineText}]
    ///   videoRange: String?        : HLS VIDEO-RANGE ("SDR"/"PQ"/"HLG");
    ///                                required for HDR content or AVFoundation
    ///                                rejects the variant (-12927)
    ///   codecs: String?            : RFC 6381 CODECS; empty omits the attribute
    ///   supplementalCodecs: String?: Dolby Vision SUPPLEMENTAL-CODECS, empty omits
    ///   width/height: Int?         : source video size, for RESOLUTION
    ///   frameRate: Double?         : source frame rate, for FRAME-RATE
    ///   bandwidth: Int?            : video plus served audio bit rate, for
    ///                                BANDWIDTH and AVERAGE-BANDWIDTH
    ///   isLive: Bool?              : Live TV, unbounded input on a sliding-window
    ///                                playlist; durationSeconds may be 0
    ///   liveSegmentSeconds: Double? : live segment target (default 6)
    ///   httpHeaders: [String: String]? : headers the input origin requires (a live manifest's User-Agent)
    ///   probeOrigin: Bool?         : live input is an origin's HLS playlist; a refusal fails the session
    ///   liveOriginKey: String?     : the provider whose connection budget the input spends: a live input's host when
    ///                                absent, and a file takes a lease only when this is given
    ///   inputConnections: Int?     : connections a file's input reads over (the reader's default when absent); under a
    ///                                provider key it opens as many as the budget spares, never fewer than one
    ///   fallbackInputUrl: String?  : the channel through the server, opened once when the input itself will not open
    ///   livePriority: String?      : "playback" (default), "ring" or "preview"; a higher one takes a full budget's slot from a lower
    ///   liveAudioLanguage: String? : live: the audio track made the default, by language; the source's default when absent
    ///   livePlaylist: Bool?        : live: the input is an HLS playlist whatever its URL's extension
    ///   liveBufferSeconds: Double? : live: seconds of output the media playlists wait for, the player's start buffer
    ///   liveCopyCutSeconds: Double? : live copy lane: the cut threshold past a segment's open keyframe (liveSegmentSeconds when absent)
    ///   liveTargetNearest: Bool?   : live: TARGETDURATION is the nearest integer of the longest allowed segment, not its ceiling
    ///   liveLowLatency: Bool?      : live: serve LL-HLS parts when the input is continuous (MPEG-TS)
    ///   livePartSeconds: Double?   : live LL-HLS: the PART-TARGET (default 0.5)
    ///   liveLowLatencyTargetSeconds: Int? : live LL-HLS: the least TARGETDURATION, fixed for the session (default 4)
    ///   describesInput: Bool?      : the open input names its own range, size, rate and bit rate, and the audio tracks,
    ///                                subtitles and durationSeconds the config leaves empty; the master waits for it
    ///
    /// Everything after durationSeconds comes from Jellyfin's metadata rather
    /// than from the file, because the master playlist is written before FFmpeg
    /// has opened the input.
    /// Resolves with the local master playlist URL for AVPlayer.
    @objc func startRemux(
        _ config: NSDictionary,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        let isLive = (config["isLive"] as? Bool) ?? false
        let describesInput = (config["describesInput"] as? Bool) ?? false
        let duration = (config["durationSeconds"] as? Double) ?? 0
        guard let inputUrl = config["inputUrl"] as? String, duration > 0 || isLive || describesInput else {
            reject("invalid_config", "startRemux needs inputUrl and a positive durationSeconds, isLive or describesInput", nil)
            return
        }
        // A ladder's grid and audio group are adopted before the input opens, so they cannot wait on what it describes.
        guard !describesInput || ((config["tiers"] as? [[String: Any]] ?? []).isEmpty && (config["serverVideoOnly"] as? Bool) != true) else {
            reject("invalid_config", "describesInput takes no tiers and no serverVideoOnly", nil)
            return
        }
        Self.cancelMeasuring()

        let rawAudioTracks = (config["audioTracks"] as? [[String: Any]]) ?? []
        let audioTracks: [RemuxAudioTrack] = rawAudioTracks.compactMap { raw in
            // A live channel's tracks carry Jellyfin's -1: the pipeline discovers them off the container.
            guard let index = raw["index"] as? Int, index >= 0 || isLive, index <= Int(Int32.max) else { return nil }
            var track = RemuxAudioTrack(
                index: index,
                name: raw["name"] as? String ?? TrackName.fallback(index),
                language: raw["language"] as? String ?? "",
                serverAudioUrl: raw["serverAudioUrl"] as? String ?? ""
            )
            track.serverAudioChannels = raw["serverAudioChannels"] as? Int ?? 0
            track.usesServerAudio = raw["usesServerAudio"] as? Bool ?? false
            track.codecs = raw["codecs"] as? String ?? ""
            track.bandwidth = raw["bandwidth"] as? Int ?? 0
            track.identity = raw["identity"] as? String ?? ""
            track.isDefault = raw["isDefault"] as? Bool ?? false
            track.source = SourcePosition(raw["source"])
            guard raw["source"] == nil || track.source != nil else { return nil }
            return track
        }
        guard audioTracks.count == rawAudioTracks.count,
              isLive || Set(audioTracks.map(\.index)).count == audioTracks.count,
              audioTracks.allSatisfy({ !$0.usesServerAudio || !$0.serverAudioUrl.isEmpty }) else {
            reject("invalid_audio_tracks", "Every audio track needs its own stream index and a configured producer", nil)
            return
        }
        let rawSubtitles = (config["subtitles"] as? [[String: Any]]) ?? []
        let subtitles = Self.parsedSubtitles(rawSubtitles)
        guard subtitles.count == rawSubtitles.count,
              Set(subtitles.map(\.index)).count == subtitles.count else {
            reject("invalid_subtitle_tracks", "Every subtitle track needs its own stream index and a configured producer", nil)
            return
        }

        Self.lock.lock()
        defer { Self.lock.unlock() }

        // Evict only past the cap, and oldest first. A new start no longer
        // stops the session a still-mounted player is reading from.
        while Self.sessionOrder.count >= Self.maxSessions, let oldest = Self.sessionOrder.first {
            Self.sessionOrder.removeFirst()
            Self.sessions.removeValue(forKey: oldest)?.stop()
            NSLog("[LocalRemuxer] evicted session %@ (cap %d)", oldest, Self.maxSessions)
        }
        Self.lastPlan = nil
        RemuxSession.sweepOrphans(keeping: Set(Self.sessions.keys).union(Self.frameProviders.keys))

        do {
            let port = try Self.ensureServer()

            let session = try RemuxSession(config: RemuxConfig(
                inputUrl: inputUrl,
                audioTracks: audioTracks,
                durationSeconds: duration,
                subtitles: subtitles,
                videoRange: (config["videoRange"] as? String) ?? "SDR",
                supplementalCodecs: (config["supplementalCodecs"] as? String) ?? "",
                codecs: (config["codecs"] as? String) ?? "",
                width: (config["width"] as? Int) ?? 0,
                height: (config["height"] as? Int) ?? 0,
                frameRate: (config["frameRate"] as? Double) ?? 0,
                bandwidth: (config["bandwidth"] as? Int) ?? 0,
                readAheadSegments: (config["readAheadSegments"] as? Int) ?? 0,
                idleReadAheadSegments: (config["idleReadAheadSegments"] as? Int) ?? 0,
                scrubThumbnails: (config["scrubThumbnails"] as? Bool) ?? true,
                tiers: (config["tiers"] as? [[String: Any]] ?? []).map { t in
                    TierConfig(
                        playlistUrl: (t["playlistUrl"] as? String) ?? "",
                        bandwidth: (t["bandwidth"] as? Int) ?? 0,
                        codecs: (t["codecs"] as? String) ?? "",
                        width: (t["width"] as? Int) ?? 0,
                        height: (t["height"] as? Int) ?? 0,
                        stopRequest: (t["stopRequest"] as? [String: Any]).flatMap { raw in
                            guard let url = raw["url"] as? String, !url.isEmpty else { return nil }
                            return StopRequest(url: url, method: (raw["method"] as? String) ?? "DELETE")
                        }
                    )
                }.filter { !$0.playlistUrl.isEmpty },
                startOffsetSeconds: (config["startOffsetSeconds"] as? Double) ?? 0,
                itemId: (config["itemId"] as? String) ?? "",
                isLive: isLive,
                liveSegmentSeconds: (config["liveSegmentSeconds"] as? Double) ?? 6.0,
                liveWindowSeconds: (config["liveWindowSeconds"] as? Double) ?? 300.0,
                httpHeaders: (config["httpHeaders"] as? [String: String]) ?? [:],
                probeOrigin: (config["probeOrigin"] as? Bool) ?? false,
                liveOriginKey: config["liveOriginKey"] as? String,
                liveRelayToken: config["liveRelayToken"] as? String,
                inputConnections: (config["inputConnections"] as? Int) ?? 0,
                fallbackInputUrl: config["fallbackInputUrl"] as? String,
                livePriority: LiveConnectionBroker.Priority(name: (config["livePriority"] as? String) ?? "playback"),
                liveAudioLanguage: (config["liveAudioLanguage"] as? String) ?? "",
                livePlaylist: (config["livePlaylist"] as? Bool) ?? false,
                liveBufferSeconds: (config["liveBufferSeconds"] as? Double) ?? 0,
                liveCopyCutSeconds: (config["liveCopyCutSeconds"] as? Double) ?? 0,
                liveTargetNearest: (config["liveTargetNearest"] as? Bool) ?? false,
                liveLowLatency: (config["liveLowLatency"] as? Bool) ?? false,
                livePartSeconds: (config["livePartSeconds"] as? Double) ?? 0.5,
                liveLowLatencyTargetSeconds: (config["liveLowLatencyTargetSeconds"] as? Int) ?? 4,
                primaryVideoCodecs: (config["primaryVideoCodecs"] as? String) ?? "",
                primaryVideoBandwidth: (config["primaryVideoBandwidth"] as? Int) ?? 0,
                videoRateEstimated: (config["videoRateEstimated"] as? Bool) ?? false,
                sourceBandwidth: (config["sourceBandwidth"] as? Int) ?? 0,
                serverVideoOnly: (config["serverVideoOnly"] as? Bool) ?? false,
                stopRequests: (config["stopRequests"] as? [[String: Any]] ?? []).compactMap { raw in
                    guard let url = raw["url"] as? String, !url.isEmpty else { return nil }
                    return StopRequest(url: url, method: (raw["method"] as? String) ?? "GET")
                },
                describesInput: describesInput
            ))
            session.onPlan = { [weak self] plan in self?.publish(plan: plan) }
            session.onThroughput = { [weak self] sample in self?.publish(throughput: sample) }
            session.onTier = { [weak self] report in self?.publish(tier: report) }
            session.onFailed = { [weak self] failure in self?.publish(failure: failure) }
            session.onStage = { [weak self] stage in self?.publish(stage: stage) }
            session.onLink = { [weak self] link in self?.publish(link: link) }
            session.onSubtitleRequest = { [weak self] request in self?.publish(subtitleRequest: request) }
            session.imageSubtitleChanges.emit = { [weak self, token = session.token] index in
                Self.lock.lock()
                let listening = Self.hasListeners && Self.sessions[token] != nil
                Self.lock.unlock()
                if listening { self?.sendEvent(withName: "onEngineImageSubtitlesChanged", body: ["token": token, "streamIndex": index]) }
            }
            session.onLive = { [weak self] live in self?.publish(live: live) }
            session.loopbackBase = "http://127.0.0.1:\(port)/\(session.token)"
            session.start()
            Self.sessions[session.token] = session
            Self.sessionOrder.append(session.token)
            ownedTokens.insert(session.token)

            NSLog("[LocalRemuxer] Session started on 127.0.0.1:%d (%@)", port, isLive ? "live" : duration > 0 ? "\(session.segmentCount) segments" : "length off the input")
            resolve("http://127.0.0.1:\(port)/\(session.token)/master.m3u8")
        } catch {
            reject("start_failed", "Failed to start remux session: \(error.localizedDescription)", error)
        }
    }

    /// The subtitle tracks a JS dictionary list describes; an entry with no index or nothing to serve is left out.
    static func parsedSubtitles(_ rawSubtitles: [[String: Any]]) -> [RemuxSubtitle] {
        rawSubtitles.compactMap { raw in
            guard let index = raw["index"] as? Int, index >= 0, index <= Int(Int32.max) else { return nil }
            let isImage = raw["isImage"] as? Bool ?? false
            let isEngineText = raw["isEngineText"] as? Bool ?? false
            // A track with nowhere to read from has nothing to serve. An image
            // or engine-decoded one comes out of the source file, so needs no URL.
            let localVtt = raw["localVtt"] as? String ?? ""
            guard let vttUrl = raw["vttUrl"] as? String, isImage || isEngineText || !vttUrl.isEmpty || !localVtt.isEmpty else { return nil }
            var subtitle = RemuxSubtitle(
                index: index,
                name: raw["name"] as? String ?? TrackName.fallback(index),
                language: raw["language"] as? String ?? "",
                vttUrl: vttUrl,
                localVtt: localVtt,
                isDefault: raw["isDefault"] as? Bool ?? false,
                isForced: raw["isForced"] as? Bool ?? false,
                isImage: isImage,
                isEngineText: isEngineText
            )
            subtitle.serverSupUrl = raw["serverSupUrl"] as? String ?? ""
            subtitle.serverTrackUrl = raw["serverTrackUrl"] as? String ?? ""
            subtitle.isExternal = raw["isExternal"] as? Bool ?? false
            subtitle.isSelected = raw["isSelected"] as? Bool ?? false
            subtitle.isHearingImpaired = raw["isHearingImpaired"] as? Bool ?? false
            subtitle.timeOffsetMs = raw["timeOffsetMs"] as? Int ?? 0
            subtitle.source = SourcePosition(raw["source"])
            guard raw["source"] == nil || subtitle.source != nil else { return nil }
            return subtitle
        }
    }

    /// Replaces the subtitle tracks the session behind `token` serves, re-anchored at `resumeAt`.
    /// Resolves the fresh master URL the player swaps to, or null without a session to update.
    @objc func updateSubtitles(
        _ token: NSString,
        subtitles: NSArray,
        resumeAt: NSNumber,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter _: @escaping RCTPromiseRejectBlock
    ) {
        Self.lock.lock()
        let session = Self.sessions[token as String]
        Self.lock.unlock()
        let parsed = Self.parsedSubtitles((subtitles as? [[String: Any]]) ?? [])
        guard let session, let base = session.loopbackBase,
              let name = session.updateSubtitles(parsed, resumeAt: resumeAt.doubleValue) else {
            resolve(NSNull())
            return
        }
        NSLog("[LocalRemuxer] session %@ swaps to %d subtitle tracks, resuming at %.1fs", session.token, parsed.count, resumeAt.doubleValue)
        resolve("\(base)/\(name)")
    }

    enum ServerError: Error { case noPort }

    /// Loopback server, started on demand. Call with `Self.lock` held.
    ///
    /// A dead listener (the OS tears the socket down on app suspension) means
    /// every session URL points at a port nobody answers: the player fails
    /// with -1004 and the engine looks broken until relaunch. The sessions
    /// and shims embed that port in their URLs, so they die with it.
    ///
    /// Reuse is decided by asking the server whether it still answers, not by asking whether
    /// anything told us it stopped. Nothing does: the socket the OS reclaims is announced by
    /// no state transition, and a listener that reached `.ready` never reports its way back.
    private static func ensureServer() throws -> UInt16 {
        if let server, let port = reusablePort(of: server) { return port }

        // Bound before anything is torn down. The old sessions are unreachable either way, but
        // a bind that throws here used to take them with it and leave no server behind: a
        // second player reading its own session lost it to another player's failed start.
        let fresh = LocalHTTPServer(route: route(_:query:))
        let freshPort = try fresh.start()

        if let server {
            NSLog("[LocalRemuxer] loopback server no longer answers, replacing it")
            server.stop()
            for (token, session) in sessions {
                session.stop()
                NSLog("[LocalRemuxer] dropped session %@ (dead server port)", token)
            }
            sessions.removeAll()
            sessionOrder.removeAll()
            shims.removeAll()
            shimOrder.removeAll()
            for provider in frameProviders.values { provider.stop() }
            frameProviders.removeAll()
            frameOrder.removeAll()
        }

        server = fresh
        return freshPort
    }

    /// The port of a server still worth handing out, or nil when it has to be replaced.
    private static func reusablePort(of server: LocalHTTPServer) -> UInt16? {
        guard server.isListening, server.answers() else { return nil }
        return server.port
    }

    /// Starts a playlist shim (PlaylistShim.swift): the server transcode's playlists re-served
    /// through the loopback, with EXT-X-START injected for a positive `startOffsetSeconds` and,
    /// with `sdrInit`, every avc1 init segment retagged BT.709. Resolves with the local master
    /// URL; the path's token stops it.
    @objc func startPlaylistShim(
        _ config: NSDictionary,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        let sdrInit = config["sdrInit"] as? Bool ?? false
        let iframeStreamInf = config["iframeStreamInf"] as? String ?? ""
        guard let raw = config["masterUrl"] as? String, let masterUrl = URL(string: raw),
              let offset = config["startOffsetSeconds"] as? Double, offset >= 0, offset > 0 || sdrInit || !iframeStreamInf.isEmpty else {
            reject("invalid_config", "startPlaylistShim needs masterUrl and a positive startOffsetSeconds, sdrInit or iframeStreamInf", nil)
            return
        }
        Self.lock.lock()
        defer { Self.lock.unlock() }
        while Self.shimOrder.count >= Self.maxShims, let oldest = Self.shimOrder.first {
            Self.shimOrder.removeFirst()
            Self.shims.removeValue(forKey: oldest)
        }
        do {
            let port = try Self.ensureServer()
            let shim = PlaylistShim(masterUrl: masterUrl, startOffsetSeconds: offset, sdrInit: sdrInit, iframeStreamInf: iframeStreamInf)
            Self.shims[shim.token] = shim
            Self.shimOrder.append(shim.token)
            NSLog("[LocalRemuxer] Playlist shim started (offset %.1fs, sdr init %@)", offset, sdrInit ? "on" : "off")
            resolve("http://127.0.0.1:\(port)/\(shim.token)/master.m3u8")
        } catch {
            reject("start_failed", "Failed to start playlist shim: \(error.localizedDescription)", error)
        }
    }

    @objc func stopPlaylistShim(
        _ token: NSString,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        let key = token as String
        Self.lock.lock()
        Self.shims.removeValue(forKey: key)
        Self.shimOrder.removeAll { $0 == key }
        Self.lock.unlock()
        resolve(nil)
    }

    /// What the session behind `token` has pulled so far (RemuxSession.progress); null without one.
    @objc func engineProgress(
        _ token: NSString,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        Self.lock.lock()
        let session = Self.sessions[token as String]
        Self.lock.unlock()
        resolve(session?.progress())
    }

    /// A live or self-described session's subtitle tracks as its master publishes them, once the input has resolved.
    @objc func liveSubtitles(
        _ token: NSString,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter _: @escaping RCTPromiseRejectBlock
    ) {
        Self.lock.lock()
        let session = Self.sessions[token as String]
        Self.lock.unlock()
        guard let session else { return resolve(nil) }
        DispatchQueue.global(qos: .userInitiated).async {
            resolve(session.publishedSubtitles(waitSeconds: 40).map {
                ["index": $0.index, "name": $0.name, "language": $0.language, "isDefault": $0.isDefault, "isForced": $0.isForced, "isImage": $0.isImage,
                 "isEngineText": $0.isEngineText, "isHearingImpaired": $0.isHearingImpaired]
            })
        }
    }

    /// Starts a frame provider (FrameGrabber.swift) over `inputUrl`, the original file,
    /// for a player that runs no remux session. `itemId` keys the frame pool. Resolves with
    /// the base URL under which `frame-{ms}.jpg` answers; the path's token stops it. With
    /// `iframes: {transcode, durationSeconds}` it also serves the server lanes' I-frame
    /// rendition under that base (`iframes.m3u8`).
    @objc func startFrameProvider(
        _ config: NSDictionary,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        guard let inputUrl = config["inputUrl"] as? String, !inputUrl.isEmpty else {
            reject("invalid_config", "startFrameProvider needs inputUrl", nil)
            return
        }
        Self.lock.lock()
        defer { Self.lock.unlock() }
        while Self.frameOrder.count >= Self.maxFrameProviders, let oldest = Self.frameOrder.first {
            Self.frameOrder.removeFirst()
            Self.frameProviders.removeValue(forKey: oldest)?.stop()
        }
        do {
            let port = try Self.ensureServer()
            let iframes = (config["iframes"] as? NSDictionary).map {
                (transcode: $0["transcode"] as? Bool ?? false, durationSeconds: $0["durationSeconds"] as? Double ?? 0)
            }
            let provider = try FrameProvider(inputUrl: inputUrl, itemId: (config["itemId"] as? String) ?? "", iframes: iframes)
            Self.frameProviders[provider.token] = provider
            Self.frameOrder.append(provider.token)
            resolve("http://127.0.0.1:\(port)/\(provider.token)/")
        } catch {
            reject("start_failed", "Failed to start frame provider: \(error.localizedDescription)", error)
        }
    }

    @objc func stopFrameProvider(
        _ token: NSString,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        let key = token as String
        Self.lock.lock()
        let provider = Self.frameProviders.removeValue(forKey: key)
        Self.frameOrder.removeAll { $0 == key }
        Self.lock.unlock()
        // Outside the lock: stop() waits on no one, but it deletes a directory.
        provider?.stop()
        resolve(nil)
    }

    /// A keyframe as the poster for an item without artwork. Config: itemId, inputUrl, seconds into the file,
    /// and optionally httpHeaders and originKey, the provider whose budget the read spends (it waits for none:
    /// a full budget answers `open`). Resolves `{uri}` with a file URL, or a null uri with `cancelled`
    /// set when the card withdrew before its turn, else `reason`: `open` or `frame`.
    @objc func posterFrame(
        _ config: NSDictionary,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        guard let itemId = config["itemId"] as? String, !itemId.isEmpty,
              let inputUrl = config["inputUrl"] as? String, !inputUrl.isEmpty else {
            reject("invalid_config", "posterFrame needs itemId and inputUrl", nil)
            return
        }
        let seconds = max(0, (config["seconds"] as? Double) ?? 10)
        Self.posters.request(itemId: itemId, inputUrl: inputUrl, milliseconds: Int64(seconds * 1000),
                             headers: (config["httpHeaders"] as? [String: String]) ?? [:], originKey: config["originKey"] as? String) { outcome in
            switch outcome {
            case .poster(let url, let fresh): resolve(["uri": url.absoluteString, "cancelled": false, "fresh": fresh])
            case .none(let opened): resolve(["uri": NSNull(), "cancelled": false, "reason": opened ? "frame" : "open"])
            case .cancelled: resolve(["uri": NSNull(), "cancelled": true])
            }
        }
    }

    @objc func cancelPosterFrame(
        _ itemId: NSString,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        Self.posters.cancel(itemId: itemId as String)
        resolve(nil)
    }

    /// Paused while video plays: the backlog waits, the grab already running finishes.
    @objc func setPosterQueuePaused(
        _ paused: Bool,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        Self.posters.setPaused(paused)
        resolve(nil)
    }

    /// A live channel's burst now. Config: channelId, inputUrl, httpHeaders, deadline, span, interval, clipSpan (seconds),
    /// count, shownPts, shownUri. Each burst frame is announced as `onLiveFrame` while the burst is read.
    /// Resolves `{uris, clip, pts}`, `{unchanged, missing}` when shownPts is still the live edge, `{cancelled}`, else `reason`: `open`, `frame`,
    /// `empty` (opened, no streams) or `refused` (the provider turned the open away, retries included); `{cancelled, reason: "busy"}` when
    /// no connection was spare on the provider and nothing was asked of it.
    @objc func liveFrame(
        _ config: NSDictionary,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        guard let channelId = config["channelId"] as? String, !channelId.isEmpty,
              let inputUrl = config["inputUrl"] as? String, !inputUrl.isEmpty else {
            reject("invalid_config", "liveFrame needs channelId and inputUrl", nil)
            return
        }
        let headers = (config["httpHeaders"] as? [String: String]) ?? [:]
        let deadline = max(1, (config["deadline"] as? Double) ?? LiveFrameQueue.defaultDeadline)
        let span = max(1, (config["span"] as? Double) ?? LiveFrameQueue.defaultSpan)
        let interval = max(0.1, (config["interval"] as? Double) ?? LiveFrameQueue.defaultInterval)
        let count = max(1, (config["count"] as? Int) ?? LiveFrameQueue.defaultCount)
        let clipSpan = max(0, (config["clipSpan"] as? Double) ?? 0)
        let shownPts = (config["shownPts"] as? NSNumber)?.int64Value
        let shownFile = (config["shownUri"] as? String).flatMap(URL.init(string:))
        var originServed = false
        Self.liveFrames.request(channelId: channelId, inputUrl: inputUrl, headers: headers, deadline: deadline,
                                span: span, interval: interval, count: count, clipSpan: clipSpan,
                                originKey: config["originKey"] as? String, viaProxy: config["viaProxy"] as? Bool ?? false,
                                priority: LiveConnectionBroker.Priority(name: config["priority"] as? String),
                                fallbackUrl: config["fallbackUrl"] as? String,
                                shownPts: shownPts, shownFile: shownFile,
                                onOriginServed: { originServed = true },
                                frame: { [weak self] url, index in
                                    self?.publish(liveFrame: ["channelId": channelId, "uri": url.absoluteString, "index": index])
                                }) { outcome in
            func finish(_ payload: [String: Any]) {
                var answer = payload
                answer["originServed"] = originServed
                resolve(answer)
            }
            switch outcome {
            case .frames(let urls, let clip, let pts):
                let shown: Any = pts.map { NSNumber(value: $0) } ?? NSNull()
                let clipUri: Any = clip?.absoluteString ?? NSNull()
                finish(["uris": urls.map(\.absoluteString), "clip": clipUri, "cancelled": false, "pts": shown])
            case .unchanged(let onDisk): finish(["uris": [], "cancelled": false, "unchanged": true, "missing": !onDisk])
            case .none(let opened, let failure, let ended):
                let failed: NSObject = failure.map { $0 as NSString } ?? NSNull()
                finish(["uris": [], "cancelled": false, "reason": opened ? "frame" : "open", "failure": failed, "ended": ended])
            case .empty: finish(["uris": [], "cancelled": false, "reason": "empty"])
            case .refused(let failure):
                let failed: NSObject = failure.map { $0 as NSString } ?? NSNull()
                finish(["uris": [], "cancelled": false, "reason": "refused", "failure": failed])
            case .busy: finish(["uris": [], "cancelled": true, "reason": "busy"])
            case .cancelled: finish(["uris": [], "cancelled": true])
            }
        }
    }

    /// Whether this device reaches a live origin's host at all: "reachable", "refused" or "silent".
    @objc func probeOriginReach(
        _ url: NSString,
        timeoutMs: NSNumber,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        DispatchQueue.global(qos: .userInitiated).async {
            resolve(EndpointProbe.tcpReach(url as String, timeout: max(0.1, timeoutMs.doubleValue / 1000)).rawValue)
        }
    }

    /// Times the link to a URL with the engine's own probe: {bps, kind, seconds, low, high, samples}, or null when nothing flowed.
    @objc func measureLink(
        _ url: NSString,
        headers: NSDictionary,
        budgetMs: NSNumber,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        guard let target = URL(string: url as String) else { return resolve(NSNull()) }
        let budget = max(0.5, budgetMs.doubleValue / 1000)
        // The first byte gets the whole budget: the file sits on a disk that may be asleep, and one
        // answered after 3 s on a fast link (RemuxSession+LinkProbe.linkProbeStartSeconds).
        let firstByteWithin = budget
        var request = URLRequest(url: target, timeoutInterval: firstByteWithin + budget)
        for (name, value) in headers {
            if let name = name as? String, let value = value as? String { request.setValue(value, forHTTPHeaderField: name) }
        }
        // Registered on the module's queue, so a cancel sent after this call always finds it.
        let probe = RateProbe(request: request, budget: budget, firstByteWithin: firstByteWithin, repeats: true)
        // One probe at a time: a replaced one would share the link and escape the playback cancel.
        Self.lock.lock()
        let previous = Self.measuring
        Self.measuring = probe
        Self.lock.unlock()
        previous?.cancel()
        DispatchQueue.global(qos: .userInitiated).async {
            let outcome = probe.run()
            Self.lock.lock()
            if Self.measuring === probe { Self.measuring = nil }
            Self.lock.unlock()
            guard let reading = outcome.linkReading else { return resolve(NSNull()) }
            let kind: String
            switch reading.kind {
            case .full: kind = "full"
            case .short: kind = "short"
            }
            resolve(["bps": reading.bps, "kind": kind, "seconds": reading.seconds, "low": reading.lowBps, "high": reading.highBps, "samples": outcome.samples])
        }
    }

    /// Ends the library-file probe: playback has taken the link.
    @objc func cancelMeasureLink(
        _ resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        Self.cancelMeasuring()
        resolve(nil)
    }

    private static func cancelMeasuring() {
        lock.lock()
        let probe = measuring
        measuring = nil
        lock.unlock()
        probe?.cancel()
    }

    @objc func cancelLiveFrame(
        _ channelId: NSString,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        Self.liveFrames.cancel(channelId: channelId as String)
        resolve(nil)
    }

    /// The newest valid burst on disk per channel: `{ channelId: { uris, clip, at } }`, `at` the ms its validity counts from.
    @objc func liveFramesOnDisk(
        _ channelIds: NSArray,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        let ids = (channelIds as? [String]) ?? []
        Self.liveFrames.queue.async {
            let found = Self.liveFrames.latest(channelIds: ids)
            resolve(found.mapValues {
                ["uris": $0.urls.map(\.absoluteString), "clip": $0.clip?.absoluteString ?? NSNull(), "at": NSNumber(value: $0.at)] as [String: Any]
            })
        }
    }

    /// Empties the frame pool. Item ids repeat across servers, so a switch of server or
    /// account must leave no frame behind to answer for the next one's item of the same id.
    @objc func clearFramePool(
        _ resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        ChapterFramePool.purge()
        resolve(nil)
    }

    /// Stops the session identified by `token` (the path segment of the master URL
    /// startRemux resolved). Ownership guard: a caller can only stop the session it
    /// started: a late teardown from a replaced player must not kill a session a
    /// newer player owns.
    @objc func stopRemux(
        _ token: NSString,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        let key = token as String
        Self.lock.lock()
        let session = Self.sessions.removeValue(forKey: key)
        Self.sessionOrder.removeAll { $0 == key }
        Self.lock.unlock()
        // Outside the lock: stop() removes the session's directory, and there is
        // no reason to hold up a request for another session while it does.
        session?.stop()
        resolve(nil)
    }

    /// Resizes a live session's window from here on: a hot neighbour starts short and widens once
    /// a player adopts it. Resolves whether the session still exists.
    @objc func setLiveWindow(
        _ token: NSString,
        seconds: NSNumber,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter _: @escaping RCTPromiseRejectBlock
    ) {
        Self.lock.lock()
        let session = Self.sessions[token as String]
        Self.lock.unlock()
        session?.setLiveWindow(seconds: seconds.doubleValue)
        resolve(session != nil)
    }

    @objc func watchImageSubtitles(_ token: NSString, streamIndex: NSNumber, observing: Bool) {
        Self.lock.lock()
        let session = Self.sessions[token as String]
        Self.lock.unlock()
        session?.imageSubtitleChanges.watch(streamIndex.intValue, observing: observing)
    }

    /// Moves a subtitle track's cues in the running session: the next body served carries the offset.
    @objc func setSubtitleTimeOffset(
        _ token: NSString,
        streamIndex: NSNumber,
        offsetMs: NSNumber,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter _: @escaping RCTPromiseRejectBlock
    ) {
        Self.lock.lock()
        let session = Self.sessions[token as String]
        Self.lock.unlock()
        session?.setSubtitleTimeOffset(streamIndex: streamIndex.intValue, offsetMs: offsetMs.intValue)
        resolve(session != nil)
    }

    /// Lines a subtitle track up with the speech in the audio; `attempt` moves the window along the file.
    /// Answers `{ ok: true, offsetMs, confidence }` or `{ ok: false, reason }`.
    @objc func alignSubtitleTiming(
        _ token: NSString,
        streamIndex: NSNumber,
        attempt: NSNumber,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter _: @escaping RCTPromiseRejectBlock
    ) {
        Self.lock.lock()
        let session = Self.sessions[token as String]
        Self.lock.unlock()
        guard let session else {
            resolve(["ok": false, "reason": "noSession"])
            return
        }
        DispatchQueue.global(qos: .userInitiated).async {
            switch session.alignSubtitleTiming(streamIndex: streamIndex.intValue, attempt: attempt.intValue) {
            case let .aligned(offsetMs, confidence):
                resolve(["ok": true, "offsetMs": offsetMs, "confidence": confidence])
            case let .failed(reason):
                resolve(["ok": false, "reason": reason])
            }
        }
    }

    /// A session changing hands (a ring neighbour or a preview adopted by the player) takes the new owner's rank.
    @objc func setLivePriority(
        _ token: NSString,
        priority: NSString,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter _: @escaping RCTPromiseRejectBlock
    ) {
        Self.lock.lock()
        let session = Self.sessions[token as String]
        Self.lock.unlock()
        session?.setLivePriority(LiveConnectionBroker.Priority(name: priority as String))
        resolve(session != nil)
    }

    @objc func reserveRelay(_ key: NSString, resolver resolve: @escaping RCTPromiseResolveBlock, rejecter _: @escaping RCTPromiseRejectBlock) {
        // Keep the module queue free to stop the preview while the broker waits for its slot.
        DispatchQueue.global(qos: .userInitiated).async {
            resolve(LiveConnectionBroker.shared.reserveRelay(key: key as String))
        }
    }

    @objc func closeRelay(_ token: NSString, resolver resolve: @escaping RCTPromiseResolveBlock, rejecter _: @escaping RCTPromiseRejectBlock) {
        LiveConnectionBroker.shared.closeRelay(token as String)
        resolve(nil)
    }

    /// How many connections a provider allows this device at once, for the reads that name it as their
    /// origin key; 0 forgets the limit, leaving the provider's own refusals to teach it.
    @objc func setOriginBudget(
        _ key: NSString,
        budget: NSNumber,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter _: @escaping RCTPromiseRejectBlock
    ) {
        LiveConnectionBroker.shared.setBudget(budget.intValue, for: key as String)
        resolve(nil)
    }

    /// A provider's own limit read from its account, held like one its refusals taught; never above a lower one known.
    @objc func learnOriginBudget(
        _ key: NSString,
        budget: NSNumber,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter _: @escaping RCTPromiseRejectBlock
    ) {
        LiveConnectionBroker.shared.learnBudget(budget.intValue, for: key as String)
        resolve(nil)
    }

    /// The limit in force for a provider, set or learned from its refusals, and the connections held on it now:
    /// `{budget, active, held}`, budget null while nothing has set or shown one.
    @objc func originBudget(
        _ key: NSString,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter _: @escaping RCTPromiseRejectBlock
    ) {
        let budget: Any = LiveConnectionBroker.shared.budget(for: key as String).map { $0 as Any } ?? NSNull()
        resolve(["budget": budget, "active": LiveConnectionBroker.shared.activeCount(for: key as String), "held": LiveConnectionBroker.shared.isHeld(key as String)])
    }

    /// Whether a server recording reads the provider now; resolves whether that holds its only connection.
    @objc func setOriginRecording(
        _ key: NSString,
        active: Bool,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter _: @escaping RCTPromiseRejectBlock
    ) {
        LiveConnectionBroker.shared.setRecording(active, for: key as String)
        resolve(LiveConnectionBroker.shared.isHeld(key as String))
    }

    /// AVPlayer's buffer past the playhead. Resolves the variant-cap floor the copy needs (0 = none).
    @objc func setPlayerBuffer(
        _ token: NSString,
        aheadSeconds: NSNumber,
        sinceSeek: Bool,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter _: @escaping RCTPromiseRejectBlock
    ) {
        Self.lock.lock()
        let session = Self.sessions[token as String]
        Self.lock.unlock()
        guard let session else { return resolve(0) }
        session.notePlayerBuffer(aheadSeconds: aheadSeconds.doubleValue, sinceSeek: sinceSeek)
        resolve(session.copyCapFloor())
    }

    /// Playback has run long enough: the converted audio tracks not yet fed come up one per segment.
    @objc func prepareRemainingTracks(
        _ token: NSString,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter _: @escaping RCTPromiseRejectBlock
    ) {
        Self.lock.lock()
        let session = Self.sessions[token as String]
        Self.lock.unlock()
        session?.armTrackRamp()
        resolve(session != nil)
    }

    /// Cancellation flags for repackages in flight, keyed by item id.
    private static var repackCancels: Set<String> = []

    /// Joins a parallel download's ranged part files into the one file the
    /// repackager then reads; parts are removed as they are consumed.
    @objc func mergeDownloadParts(
        _ config: NSDictionary,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        guard let parts = config["parts"] as? [String], !parts.isEmpty,
              let outputPath = config["outputPath"] as? String else {
            reject("invalid_config", "mergeDownloadParts needs parts and outputPath", nil)
            return
        }
        DispatchQueue.global(qos: .utility).async {
            do {
                try DownloadRepackager.mergeParts(parts.map { URL(fileURLWithPath: $0) }, into: URL(fileURLWithPath: outputPath))
                resolve(nil)
            } catch {
                reject("merge_failed", error.localizedDescription, error)
            }
        }
    }

    /// Rewraps a finished download into MP4 so it direct-plays. Resolves either way:
    /// `repackaged: false` carries the reason and leaves the source file alone, which
    /// is the item continuing to play through the engine exactly as before.
    @objc func repackageDownload(
        _ config: NSDictionary,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        guard let itemId = config["itemId"] as? String,
              let inputPath = config["inputPath"] as? String,
              let outputPath = config["outputPath"] as? String else {
            reject("invalid_config", "repackageDownload needs itemId, inputPath and outputPath", nil)
            return
        }

        Self.lock.lock()
        Self.repackCancels.remove(itemId)
        Self.lock.unlock()

        // iOS suspends the app a few seconds after it leaves the screen, which would freeze
        // the pipeline thread mid-file. The assertion buys the pass a window to finish in;
        // when it runs out the run is cancelled and the download heals on a later launch.
        var backgroundTask = UIBackgroundTaskIdentifier.invalid
        backgroundTask = UIApplication.shared.beginBackgroundTask(withName: "repackage-\(itemId)") {
            Self.lock.lock()
            Self.repackCancels.insert(itemId)
            Self.lock.unlock()
            NSLog("[DownloadRepackager] %@ ran out of background time, cancelling", itemId)
        }
        let endBackgroundTask = {
            guard backgroundTask != .invalid else { return }
            UIApplication.shared.endBackgroundTask(backgroundTask)
            backgroundTask = .invalid
        }

        DispatchQueue.global(qos: .utility).async {
            let started = CFAbsoluteTimeGetCurrent()
            do {
                let report = try DownloadRepackager.run(
                    inputPath: inputPath,
                    outputPath: outputPath,
                    isCancelled: {
                        Self.lock.lock()
                        defer { Self.lock.unlock() }
                        return Self.repackCancels.contains(itemId)
                    },
                    progress: { _ in }
                )
                let elapsed = CFAbsoluteTimeGetCurrent() - started
                NSLog("[DownloadRepackager] %@ repackaged in %.2fs (%d subtitle tracks)",
                      itemId, elapsed, report.subtitleStreamIndices.count)
                resolve([
                    "repackaged": true,
                    "subtitleStreamIndices": report.subtitleStreamIndices,
                    "imageSubtitleIndices": report.imageSubtitleIndices,
                    "droppedAudioIndices": report.droppedAudioIndices,
                    "durationSeconds": report.durationSeconds,
                    "elapsedSeconds": elapsed,
                ])
            } catch let failure as DownloadRepackager.Failure {
                try? FileManager.default.removeItem(atPath: outputPath)
                switch failure {
                case .declined(let reason, let permanent):
                    NSLog("[DownloadRepackager] %@ declined%@: %@", itemId, permanent ? " for good" : "", reason)
                    resolve(["repackaged": false, "reason": reason, "permanent": permanent])
                case .failed(let reason):
                    NSLog("[DownloadRepackager] %@ failed: %@", itemId, reason)
                    resolve(["repackaged": false, "reason": reason, "failed": true, "permanent": false])
                }
            } catch {
                try? FileManager.default.removeItem(atPath: outputPath)
                resolve(["repackaged": false, "reason": error.localizedDescription, "failed": true, "permanent": false])
            }
            Self.lock.lock()
            Self.repackCancels.remove(itemId)
            Self.lock.unlock()
            endBackgroundTask()
        }
    }

    /// Aborts a repackage in flight; the half-written output is removed by the run itself.
    @objc func cancelRepackage(
        _ itemId: NSString,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        Self.lock.lock()
        Self.repackCancels.insert(itemId as String)
        Self.lock.unlock()
        resolve(nil)
    }

    /// What this device decodes (DeviceDecode). Off the module's method queue: the first
    /// answer opens VideoToolbox sessions.
    @objc func videoDecodeSupport(
        _ resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        DispatchQueue.global(qos: .userInitiated).async { resolve(DeviceDecode.summary()) }
    }

    /// Throughput of the software-decode lane on this hardware.
    /// Blocks a global queue for `wallSeconds`; never called by playback.
    @objc func benchmarkTranscode(
        _ config: NSDictionary,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        guard let inputUrl = config["inputUrl"] as? String else {
            reject("invalid_config", "benchmarkTranscode needs inputUrl", nil)
            return
        }
        let wallSeconds = config["wallSeconds"] as? Double ?? 45
        let encode = config["encode"] as? Bool ?? true
        DispatchQueue.global(qos: .userInitiated).async {
            var result = VideoTranscoder.benchmark(inputUrl: inputUrl, wallSeconds: wallSeconds, encode: encode)
            var system = utsname()
            uname(&system)
            result["device"] = withUnsafePointer(to: &system.machine) {
                $0.withMemoryRebound(to: CChar.self, capacity: Int(_SYS_NAMELEN)) { String(cString: $0) }
            }
            #if DEBUG
            result["build"] = "debug"
            #else
            result["build"] = "release"
            #endif
            result["cores"] = ProcessInfo.processInfo.activeProcessorCount
            resolve(result)
        }
    }

    /// What the demuxer finds in an input: container, duration and every stream's codec and shape.
    @objc func probeInput(
        _ config: NSDictionary,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        guard let url = config["url"] as? String, !url.isEmpty else {
            reject("invalid_config", "probeInput needs url", nil)
            return
        }
        let headers = (config["headers"] as? [String: String]) ?? [:]
        DispatchQueue.global(qos: .userInitiated).async {
            do {
                resolve(try InputProbe.probe(url: url, headers: headers))
            } catch {
                reject("probe_failed", error.localizedDescription, error)
            }
        }
    }
}
