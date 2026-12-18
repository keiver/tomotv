//
//  RNVideoPlugin.swift
//  TomoTV
//
//  Created on January 23, 2026.
//  react-native-video plugin for multi-audio resource loader integration
//

import Foundation
import AVFoundation
import react_native_video
import TomoEngine

/// Plugin for react-native-video that intercepts AVAsset creation
/// and attaches the MultiAudioResourceLoaderDelegate for custom protocol handling
@objc(MultiAudioVideoPlugin)
class MultiAudioVideoPlugin: RNVAVPlayerPlugin {
    #if os(tvOS)
    private var observers: [String: RemuxPlayerObserver] = [:]

    override func onInstanceCreated(id: String, player: AVPlayer) {
        DispatchQueue.main.async { [weak self, weak player] in
            guard let player else { return }
            self?.observers[id] = RemuxPlayerObserver(player, report: MultiAudioResourceLoader.reportItemFailure)
        }
    }

    func hasFailedItem(_ uri: String) -> Bool {
        observers.values.contains { $0.failedURL == uri }
    }

    override func onInstanceRemoved(id: String, player: AVPlayer) {
        DispatchQueue.main.async { [weak self] in
            self?.observers.removeValue(forKey: id)
        }
    }
    #endif

    // Do NOT set `appliesMediaSelectionCriteriaAutomatically = false` here. It
    // was tried to stop AVFoundation reverting a subtitle selection to Off, and
    // it disables the INITIAL selection too — including the playlist's
    // DEFAULT=YES — so the bitmap overlay, which draws from that selection, went
    // blank. Measured on the tvOS simulator 2026-08-12.

    override public func overridePlayerAsset(source: VideoSource, asset: AVAsset) async -> OverridePlayerAssetResult? {
        NSLog("[MultiAudioVideoPlugin] overridePlayerAsset called")

        // Check if this is a multi-audio video with custom URL
        guard let urlAsset = asset as? AVURLAsset else {
            NSLog("[MultiAudioVideoPlugin] Asset is not AVURLAsset")
            return nil
        }

        // An engine session serving LL-HLS parts: its playlists come through the asset's resource loader.
        if let lowLatency = LowLatencyPlayerAsset.asset(for: urlAsset.url) {
            NSLog("[MultiAudioVideoPlugin] LL-HLS session, playlists through the resource loader: \(lowLatency.url.absoluteString)")
            return OverridePlayerAssetResult(type: .partial, asset: lowLatency)
        }

        let url = urlAsset.url.absoluteString

        // Check for our custom protocol (jellyfin-multi://)
        guard url.starts(with: "jellyfin-multi://") else {
            NSLog("[MultiAudioVideoPlugin] Not our custom protocol, passing through")
            return nil
        }

        NSLog("[MultiAudioVideoPlugin] ✅ Detected multi-audio video: \(url)")

        // Create a new AVURLAsset with the same URL
        // (Can't modify existing asset, need to create new one)
        let customAsset = AVURLAsset(url: urlAsset.url)

        // Attach our resource loader delegate
        customAsset.resourceLoader.setDelegate(
            MultiAudioResourceLoaderDelegate.shared,
            queue: DispatchQueue.global(qos: .userInitiated)
        )

        NSLog("[MultiAudioVideoPlugin] Attached resource loader delegate")

        // Return the modified asset with type .partial
        // This allows react-native-video to continue its normal processing
        return OverridePlayerAssetResult(type: .partial, asset: customAsset)
    }
}

#if os(tvOS)
/// Observe the existing player. Its first item may arrive after creation, and
/// replacing the source can reuse the same player. All state lives on main.
private final class RemuxPlayerObserver {
    private weak var player: AVPlayer?
    private weak var item: AVPlayerItem?
    private var current: NSKeyValueObservation?
    private let report: ([String: Any]) -> Void
    private var status: NSKeyValueObservation?
    var failedURL: String? {
        guard let item = player?.currentItem, item.status == .failed else { return nil }
        return (item.asset as? AVURLAsset)?.url.absoluteString
    }

    #if DEBUG
    private var observations: [NSKeyValueObservation] = []
    private var notifications: [NSObjectProtocol] = []
    private var heartbeat: Timer?
    private var session = ""
    #endif

    init(_ player: AVPlayer, report: @escaping ([String: Any]) -> Void) {
        self.report = report
        self.player = player
        current = player.observe(\.currentItem, options: [.initial, .new]) { [weak self] _, _ in
            DispatchQueue.main.async { self?.bindCurrentItem() }
        }
    }

    deinit { detach() }

    private func detach() {
        status = nil
        #if DEBUG
        heartbeat?.invalidate()
        heartbeat = nil
        observations.removeAll()
        notifications.forEach { NotificationCenter.default.removeObserver($0) }
        notifications.removeAll()
        #endif
        item = nil
    }

    private func bindCurrentItem() {
        if let item, player?.currentItem === item { return }
        detach()
        guard let player, let item = player.currentItem,
              let url = (item.asset as? AVURLAsset)?.url, url.host == "127.0.0.1",
              url.lastPathComponent.range(of: #"^master[0-9]*\.m3u8$"#, options: .regularExpression) != nil,
              UUID(uuidString: url.deletingLastPathComponent().lastPathComponent) != nil else { return }
        self.item = item
        status = item.observe(\.status, options: [.initial, .new]) { [weak self, weak item] _, _ in
            DispatchQueue.main.async {
                guard let self, let item, self.item === item, self.player?.currentItem === item else { return }
                #if DEBUG
                self.snapshot("statusChanged")
                #endif
                guard item.status == .failed else { return }
                let error = item.error as NSError?
                self.report(["uri": url.absoluteString, "domain": error?.domain ?? "", "code": error?.code ?? 0,
                             "localizedDescription": error?.localizedDescription ?? "Player item failed"])
            }
        }
        #if DEBUG
        session = url.deletingLastPathComponent().lastPathComponent

        // KVO callbacks can arrive off main. Ignore late events from an old item.
        let record: (String) -> Void = { [weak self, weak item] event in
            DispatchQueue.main.async {
                guard let item, self?.item === item else { return }
                self?.snapshot(event)
            }
        }
        observations = [
            player.observe(\.timeControlStatus, options: [.new]) { _, change in
                record("controlChanged=\(change.newValue?.rawValue ?? -1)")
            },
            player.observe(\.reasonForWaitingToPlay, options: [.new]) { _, change in
                record("reasonChanged=\(change.newValue.flatMap { $0 }?.rawValue ?? "none")")
            },
            player.observe(\.rate) { _, _ in record("rateChanged") },
            item.observe(\.isPlaybackBufferEmpty) { _, _ in record("emptyChanged") },
            item.observe(\.isPlaybackLikelyToKeepUp) { _, _ in record("keepUpChanged") }
        ]
        for name in [AVPlayerItem.playbackStalledNotification, AVPlayerItem.failedToPlayToEndTimeNotification,
                     AVPlayerItem.timeJumpedNotification, AVPlayerItem.newErrorLogEntryNotification] {
            notifications.append(NotificationCenter.default.addObserver(forName: name, object: item, queue: nil) { note in
                let error = note.userInfo?[AVPlayerItemFailedToPlayToEndTimeErrorKey] as? NSError
                record(name.rawValue + (error.map { " error=\($0.domain)/\($0.code)" } ?? ""))
            })
        }
        // A media-time observer stops ticking during the very stall we're diagnosing.
        heartbeat = Timer.scheduledTimer(withTimeInterval: 5, repeats: true) { [weak self] _ in
            self?.snapshot("tick")
        }
        snapshot("attached")
        #endif
    }

    #if DEBUG
    private func snapshot(_ event: String) {
        guard let player, let item, player.currentItem === item else { return }
        let now = player.currentTime()
        let ranges = item.loadedTimeRanges.map(\.timeRangeValue)
        let ahead = ranges.first { CMTimeRangeContainsTime($0, time: now) }
            .map { $0.end.seconds - now.seconds } ?? 0
        let buffered = ranges.map { String(format: "%.3f-%.3f", $0.start.seconds, $0.end.seconds) }
        let error = (item.error as NSError?) ?? (player.error as NSError?)
        let ms = DispatchTime.now().uptimeNanoseconds / 1_000_000
        let reason = player.reasonForWaitingToPlay?.rawValue ?? "none"
        let control: String
        switch player.timeControlStatus {
        case .paused: control = "paused"
        case .playing: control = "playing"
        case .waitingToPlayAtSpecifiedRate: control = "waiting"
        @unknown default: control = "unknown"
        }
        NSLog("[RemuxPlayer] %@ tMs=%llu %@ pos=%.3f ahead=%.3f %@",
              session, ms, event, now.seconds, ahead,
              "control=\(control) reason=\(reason) rate=\(player.rate) playerStatus=\(player.status.rawValue) " +
              "itemStatus=\(item.status.rawValue) error=\(error.map { "\($0.domain)/\($0.code)" } ?? "none") " +
              "empty=\(item.isPlaybackBufferEmpty) full=\(item.isPlaybackBufferFull) " +
              "keepUp=\(item.isPlaybackLikelyToKeepUp) ranges=[\(buffered.joined(separator: ","))]")
    }
    #endif
}
#endif
