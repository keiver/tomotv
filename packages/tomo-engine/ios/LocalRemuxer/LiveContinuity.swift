//
//  LiveContinuity.swift
//  TomoTV
//
//  Decides the 90 kHz offset that re-stamps each live segment onto one continuous timeline across
//  EXT-X-DISCONTINUITY resets. One offset per (playlist, discontinuity sequence): every segment of
//  a discontinuity shares it, so the segment's own timestamps are preserved inside it. The first
//  PROGRAM-DATE-TIME seen is the shared wall-clock anchor that keeps the video and audio playlists
//  aligned across splices; without a date, a discontinuity continues from the previous one.
//

import Foundation

final class LiveContinuity {
    private let lock = NSLock()
    private var anchorDate: Date?
    private var anchorOutput: Int64 = 0
    private var deltaByDisc: [String: [Int: Int64]] = [:]
    private var outputEnd: [String: Int64] = [:]

    /// Anchors the shared wall clock to the earliest date of the first playlist parsed, before any
    /// segment is offset, so concurrent out-of-order segment fetches cannot anchor on a later one.
    func setAnchorIfNeeded(_ date: Date?) {
        lock.lock()
        defer { lock.unlock() }
        if anchorDate == nil, let date { anchorDate = date }
    }

    /// A discontinuity FFmpeg already reads off the provider's clock is not moved; a dated segment of it anchors every later one.
    func carryOn(playlist: String, discontinuity: Int, firstPts: Int64, programDate: Date?) {
        lock.lock()
        defer { lock.unlock() }
        deltaByDisc[playlist, default: [:]][discontinuity] = 0
        if anchorDate == nil, let programDate {
            anchorDate = programDate
            anchorOutput = firstPts
        }
    }

    /// The offset for a segment, given its playlist, discontinuity sequence, the raw first and last
    /// PTS read from it, and its PROGRAM-DATE-TIME. Call segments of one playlist in playback order.
    func offset(playlist: String, discontinuity: Int, firstPts: Int64, lastPts: Int64, programDate: Date?) -> Int64 {
        lock.lock()
        defer { lock.unlock() }
        var byDisc = deltaByDisc[playlist] ?? [:]
        let delta: Int64
        if let existing = byDisc[discontinuity] {
            delta = existing
        } else {
            if let anchorDate, let programDate {
                delta = anchorOutput + Int64((programDate.timeIntervalSince(anchorDate) * 90_000).rounded()) - firstPts
            } else {
                delta = (outputEnd[playlist] ?? firstPts) - firstPts
            }
            byDisc[discontinuity] = delta
            deltaByDisc[playlist] = byDisc
        }
        outputEnd[playlist] = max(outputEnd[playlist] ?? Int64.min, lastPts + delta)
        return delta
    }

    /// The offset for a playlist's live edge: the delta of the highest discontinuity sequence seen,
    /// nil before any of its segments is offset.
    func currentOffset(_ playlist: String) -> Int64? {
        lock.lock()
        defer { lock.unlock() }
        guard let byDisc = deltaByDisc[playlist], let latest = byDisc.keys.max() else { return nil }
        return byDisc[latest]
    }
}
