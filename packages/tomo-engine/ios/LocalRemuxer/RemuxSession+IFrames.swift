//
//  RemuxSession+IFrames.swift
//  TomoTV
//
//  The session's side of its I-frame rendition for scrub previews, and the master's line for it.
//

import Foundation
import Libavcodec
import Libavutil

extension RemuxSession {
    /// How long the I-frame playlist waits for the first keyframe to fix the timeline.
    static let iframeAnchorWaitSeconds = 10.0
    /// How long a fragment request waits for its own frame before the nearest made one stands in:
    /// on a link that carries the copy it waits, under a server ladder the link belongs to playback.
    static let iframeWaitSeconds = (copyLink: 4.0, ladder: 0.6)

    /// Whether the I-frame rendition encodes SDR frames (true) or copies the source's keyframes (false):
    /// a copy only for an SDR picture inside 1920x1080 that playback copies (authoring spec 6.16, Apple's
    /// trick play tops out at 1080p). Nil for Dolby Vision with no HDR10 base layer (profile 5).
    static func iframeEncodes(par: UnsafeMutablePointer<AVCodecParameters>, playbackTranscodes: Bool) -> Bool? {
        let dolbyVision = DolbyVisionConverter.configuration(par)
        if let dolbyVision, dolbyVision.dv_bl_signal_compatibility_id == 0 { return nil }
        let hdr = dolbyVision != nil || par.pointee.color_trc == AVCOL_TRC_SMPTE2084 || par.pointee.color_trc == AVCOL_TRC_ARIB_STD_B67
        let box = FrameGrabber.iframeMaxSize
        return playbackTranscodes || hdr || par.pointee.width > box.width || par.pointee.height > box.height
    }

    func iframeStreamInf(copyPeak: Int, videoAverage: Int) -> String {
        stateLock.lock()
        let encodes = iframeTranscodes
        let size = iframeSize
        stateLock.unlock()
        guard !config.isLive, let encodes, durationSeconds > 0, let entries = iframeRenditionForRequest()?.entries() else { return "" }
        let codecs = encodes ? [FrameGrabber.iframeEncodedCodecs] : originalVideoCodecs()
        guard !codecs.isEmpty else { return "" }
        let rates = iframeBandwidth(entries: entries, encodes: encodes, copyPeak: copyPeak, videoAverage: videoAverage)
        var line = "#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=\(rates.peak),AVERAGE-BANDWIDTH=\(rates.average)"
        line += ",CODECS=\"\(codecs.joined(separator: ","))\""
        if let size, size.width > 0, size.height > 0 { line += ",RESOLUTION=\(size.width)x\(size.height)" }
        return line + ",VIDEO-RANGE=SDR,URI=\"iframes.m3u8\"\n"
    }

    /// BANDWIDTH is RFC 8216's peak and AVERAGE-BANDWIDTH its mean, both declared without reading a frame.
    private func iframeBandwidth(entries: IFrameEntries, encodes: Bool, copyPeak: Int, videoAverage: Int) -> IFrameBandwidth {
        if encodes {
            let rates = IFrameBandwidth(peak: FrameGrabber.iframePeakBitrate, average: FrameGrabber.iframeTargetBitrate)
            NSLog("[IFrames] master: encoded, BANDWIDTH %ld from the encoder's cap, AVERAGE-BANDWIDTH %ld from its target", rates.peak, rates.average)
            return rates
        }
        let durations = entries.durations(totalSeconds: durationSeconds)
        let target = Double(entries.targetDuration(durationSeconds: durationSeconds, floor: sessionTargetDuration()))
        if let sizes = entries.sizes, sizes.allSatisfy({ $0 > 0 }),
           let measured = IFrameBandwidth.measured(bytes: sizes.map { $0 + IFrameBandwidth.fragmentOverhead }, durations: durations, targetDuration: target) {
            NSLog("[IFrames] master: copied, BANDWIDTH %ld and AVERAGE-BANDWIDTH %ld from %ld index sizes", measured.peak, measured.average, sizes.count)
            return measured
        }
        stateLock.lock()
        let fileSize = iframeFileSize
        stateLock.unlock()
        let peak: Int
        let bound: String
        if let positions = entries.positions,
           let byPosition = IFrameBandwidth.positionBound(positions: positions, fileSize: fileSize, durations: durations, targetDuration: target) {
            (peak, bound) = (byPosition, "cluster positions")
        } else {
            (peak, bound) = (max(1, copyPeak), "the copy's peak")
        }
        let average = videoAverage > 0 ? min(peak, videoAverage) : peak
        NSLog("[IFrames] master: copied, BANDWIDTH %ld from %@, AVERAGE-BANDWIDTH %ld from %@", peak, bound, average,
              videoAverage > 0 ? "the video's mean" : "the same bound")
        return IFrameBandwidth(peak: peak, average: average)
    }

    /// The source's own keyframes when its demuxer indexed them, else one entry per segment.
    func iframeEntries(anchorSeconds: Double) -> IFrameEntries? {
        stateLock.lock()
        let index = keyframeIndex
        stateLock.unlock()
        if let index, let entries = IFrameEntries.indexed(index, anchorSeconds: anchorSeconds, durationSeconds: durationSeconds) {
            return entries
        }
        return IFrameEntries.grid(starts: (0..<segmentCount).map(segmentStartSeconds), anchorSeconds: anchorSeconds)
    }

    private func iframeTimeline() -> IFrameEntries? {
        _ = waitUntil(deadline: Self.iframeAnchorWaitSeconds) { [weak self] in
            guard let self else { return true }
            self.stateLock.lock()
            defer { self.stateLock.unlock() }
            return self.sessionAnchorSeconds != nil || self.failed || self.cancelled
        }
        stateLock.lock()
        guard !cancelled, !failed, iframeTranscodes != nil, let anchor = sessionAnchorSeconds else {
            stateLock.unlock()
            return nil
        }
        stateLock.unlock()
        return iframeEntries(anchorSeconds: anchor)
    }

    private func iframeSource() -> (grabber: FrameGrabber, transcode: Bool)? {
        stateLock.lock()
        defer { stateLock.unlock() }
        guard !cancelled, !failed, let transcode = iframeTranscodes else { return nil }
        return (iframeGrabberLocked(), transcode)
    }

    private func iframeFragmentWait() -> TimeInterval {
        stateLock.lock()
        defer { stateLock.unlock() }
        return ladderListed ? Self.iframeWaitSeconds.ladder : Self.iframeWaitSeconds.copyLink
    }

    private func iframeRenditionForRequest() -> IFrameRendition? {
        guard config.scrubThumbnails else { return nil }
        stateLock.lock()
        defer { stateLock.unlock() }
        if let iframeRendition { return iframeRendition }
        guard !cancelled else { return nil }
        let made = IFrameRendition(
            durationSeconds: { [weak self] in self?.durationSeconds ?? 0 },
            targetDuration: { [weak self] in self?.sessionTargetDuration() ?? 1 },
            fragmentWait: { [weak self] in self?.iframeFragmentWait() ?? Self.iframeWaitSeconds.ladder },
            timeline: { [weak self] in self?.iframeTimeline() },
            source: { [weak self] in self?.iframeSource() })
        iframeRendition = made
        return made
    }

    func iframeResponse(_ file: IFrameRendition.File) -> LocalHTTPResponse {
        iframeRenditionForRequest()?.response(file) ?? .notFound
    }
}
