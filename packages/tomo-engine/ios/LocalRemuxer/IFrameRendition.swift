//
//  IFrameRendition.swift
//  TomoTV
//
//  The playlist, init segment and fragments of one I-frame rendition.
//

import Foundation

final class IFrameRendition {
    enum File {
        case playlist
        case initSegment
        case fragment(Int)
    }

    private let durationSeconds: () -> Double
    private let targetDuration: () -> Int
    private let fragmentWait: () -> TimeInterval
    private let timeline: () -> IFrameEntries?
    private let source: () -> (grabber: FrameGrabber, transcode: Bool)?
    private let lock = NSLock()
    private var fixedEntries: IFrameEntries?
    private var store: IFrameStore?
    private var track: IFrameTrack?
    private var stopped = false

    init(durationSeconds: @escaping () -> Double, targetDuration: @escaping () -> Int, fragmentWait: @escaping () -> TimeInterval,
         timeline: @escaping () -> IFrameEntries?, source: @escaping () -> (grabber: FrameGrabber, transcode: Bool)?) {
        self.durationSeconds = durationSeconds
        self.targetDuration = targetDuration
        self.fragmentWait = fragmentWait
        self.timeline = timeline
        self.source = source
    }

    convenience init(grabber: FrameGrabber, transcode: Bool, durationSeconds: Double) {
        self.init(
            durationSeconds: { durationSeconds },
            targetDuration: { Int(RemuxSession.segmentDuration) },
            fragmentWait: { RemuxSession.iframeWaitSeconds.ladder },
            timeline: {
                guard let timeline = grabber.iframeTimeline() else { return nil }
                return timeline.index.flatMap { IFrameEntries.indexed($0, anchorSeconds: timeline.startSeconds, durationSeconds: durationSeconds) }
                    ?? IFrameEntries.grid(starts: Array(stride(from: 0, to: durationSeconds, by: RemuxSession.segmentDuration)), anchorSeconds: timeline.startSeconds)
            },
            source: { (grabber, transcode) })
    }

    static func file(named name: String) -> File? {
        switch name {
        case "iframes.m3u8":
            return .playlist
        case "if-init.mp4":
            return .initSegment
        default:
            guard name.hasPrefix("kf"), name.hasSuffix(".m4s"), let k = Int(name.dropFirst(2).dropLast(4)) else { return nil }
            return .fragment(k)
        }
    }

    func stop() {
        lock.lock()
        stopped = true
        let current = store
        lock.unlock()
        current?.stop()
    }

    /// Fixed at the first answer, because the fragments are numbered by the playlist's entries.
    func entries() -> IFrameEntries? {
        lock.lock()
        if let fixedEntries {
            lock.unlock()
            return fixedEntries
        }
        lock.unlock()
        guard let placed = timeline() else { return nil }
        lock.lock()
        defer { lock.unlock() }
        if let fixedEntries { return fixedEntries }
        fixedEntries = placed
        return placed
    }

    private func storeForRequest() -> IFrameStore? {
        lock.lock()
        if let store {
            lock.unlock()
            return store
        }
        lock.unlock()
        guard let entries = entries(), let (grabber, transcode) = source(), let track = grabber.iframeInit(transcode: transcode) else { return nil }
        let seconds = durationSeconds()
        let samples = entries.sampleDurations(totalSeconds: seconds)
        let extinfs = entries.durations(totalSeconds: seconds)
        let made = IFrameStore(entries: entries, timescale: Double(track.timescale.den) / Double(max(1, track.timescale.num)),
                               sampleDurations: samples) { [weak grabber] k in
            // An encoded entry is re-encoded at lower rates while over the declared peak across its own EXTINF.
            let cap = transcode ? Int(Double(FrameGrabber.iframePeakBitrate) * extinfs[k] / 8) : Int.max
            return grabber?.iframeFragment(sourceSeconds: entries.sources[k], exact: entries.exact, stampSeconds: entries.stamps[k],
                                           sampleSeconds: samples[k], sequence: k + 1, capBytes: cap, transcode: transcode)
        }
        lock.lock()
        defer { lock.unlock() }
        if let store { return store }
        guard !stopped else { return nil }
        store = made
        self.track = track
        return made
    }

    func response(_ file: File) -> LocalHTTPResponse {
        switch file {
        case .playlist:
            guard let entries = entries() else { return .notFound }
            return .mediaPlaylist(entries.playlist(durationSeconds: durationSeconds(), targetDuration: targetDuration()))
        case .initSegment:
            guard storeForRequest() != nil else { return .notFound }
            lock.lock()
            let segment = stopped ? nil : track?.initSegment
            lock.unlock()
            return segment.map { .data($0, contentType: "video/mp4") } ?? .notFound
        case .fragment(let k):
            guard let store = storeForRequest(), let data = store.fragment(k, budget: fragmentWait()) else { return .notFound }
            return .data(data, contentType: "video/iso.segment")
        }
    }

    func route(_ name: String) -> LocalHTTPResponse? {
        Self.file(named: name).map(response)
    }
}
