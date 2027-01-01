//
//  RemuxSession+ServerImageSubtitles.swift
//  TomoTV
//
//  Cues the server supplies when the source is not being read: the raw copy of an image sidecar,
//  read whole, or one track read around the playhead from a stream that has a picture beside it.
//

import Foundation
import Libavcodec
import Libavformat
import Libavutil

// FFmpeg's constant macros don't survive the Clang importer.
private let SWIFT_AV_NOPTS_VALUE = Int64(bitPattern: 0x8000_0000_0000_0000)
private let SWIFT_AVERROR_EOF: Int32 = -541_478_725 // FFERRTAG('E','O','F',' ')

struct ServerSubtitleRead {
    var spans: [(from: Double, upTo: Double)] = []
    var running: (from: Double, upTo: Double)?
    var wanted: (from: Double, to: Double)
    var text: TextSubtitleDecoder?
    /// `running` was moved and the thread has not opened it yet.
    var moved = false
    var hasThread = false
    var failures = 0
    var retryAt = Date.distantPast

    init(wanted: (from: Double, to: Double)) { self.wanted = wanted }
}

private final class ServerSubtitleInterrupt {
    let check: () -> Bool
    init(_ check: @escaping () -> Bool) { self.check = check }

    static let callback: @convention(c) (UnsafeMutableRawPointer?) -> Int32 = { opaque in
        guard let opaque else { return 0 }
        return Unmanaged<ServerSubtitleInterrupt>.fromOpaque(opaque).takeUnretainedValue().check() ? 1 : 0
    }
}

extension RemuxSession {
    static let serverSubtitleWaitSeconds = 5.0
    /// How far past the wanted window a read runs, and how close to its end the next one opens.
    static let serverSubtitleAheadSeconds = 120.0
    static let serverSubtitleRefillSeconds = 45.0
    static let serverSubtitleLeadSeconds = 12.0
    static let serverSubtitleReachSeconds = 30.0
    /// A read that carries on overlaps the last one, so a display set showing at the join is read again.
    static let serverSubtitleOverlapSeconds = 2.0
    /// How far the picture's timestamps may run ahead of the cues muxed beside them.
    static let serverSubtitleSettleSeconds = 0.5
    static let originalSubtitleSettleSeconds = 2.0

    static func serverTrackUrl(_ template: String, from start: Double) -> String {
        template.replacingOccurrences(of: "{startTicks}", with: String(Int64(start * 10_000_000)))
            .replacingOccurrences(of: "{playSessionId}", with: UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased())
    }

    func serverCarries(_ sub: RemuxSubtitle) -> Bool {
        !sub.serverTrackUrl.isEmpty && (sub.isExternal || sourceNotReading)
    }

    /// Where the carried reads of a track reach from `start`. Caller holds stateLock.
    func serverSubtitleCoverageLocked(_ index: Int, from start: Double) -> Double? {
        guard let read = serverSubtitleReads[index] else { return nil }
        return Self.coverageEnd(read.spans + (read.running.map { [$0] } ?? []), from: start)
    }

    func serverSubtitleDecoder(streamIndex: Int, from start: Double, to end: Double) -> TextSubtitleDecoder? {
        stateLock.lock()
        defer { stateLock.unlock() }
        guard let upTo = serverSubtitleCoverageLocked(streamIndex, from: start), upTo >= min(end, durationSeconds) else { return nil }
        return serverSubtitleReads[streamIndex]?.text
    }

    static func readsOriginal(_ sub: RemuxSubtitle) -> Bool { !sub.serverTrackUrl.contains("{startTicks}") }

    func requestServerSubtitles(_ sub: RemuxSubtitle, at segment: Int?, from start: Double?) {
        stateLock.lock()
        let n = segment ?? playheadSegmentLocked()
        let from = start ?? segmentStartSeconds(n)
        let wanted = (from: from, to: from + segmentDurationSeconds(n))
        let anchor = sessionAnchorSeconds ?? 0
        let decodedHere = imageSubtitles[Int32(sub.index)] != nil || textSubtitles[Int32(sub.index)] != nil
        if decodedHere, readCoversLocked(from: wanted.from + anchor, to: wanted.to + anchor, streamIndex: sub.index) { return stateLock.unlock() }
        serverSubtitleReads[sub.index, default: ServerSubtitleRead(wanted: wanted)].wanted = wanted
        stateLock.unlock()
        steerServerSubtitles(sub)
    }

    /// Opens or moves the track's read when nothing is bringing the wanted window and the stretch after it.
    func steerServerSubtitles(_ sub: RemuxSubtitle) {
        stateLock.lock()
        defer { stateLock.unlock() }
        guard !cancelled, !failed, var read = serverSubtitleReads[sub.index], Date() >= read.retryAt else { return }
        let wire = testLinkBps ?? wireLinkBps ?? 0
        if Self.readsOriginal(sub), wire > 0, sourceBandwidth > 0, wire < Double(sourceBandwidth) * 1.2 { return }
        let start: Double
        if let end = serverSubtitleCoverageLocked(sub.index, from: read.wanted.from) {
            let served = read.running.map { $0.from <= end && end - $0.upTo <= Self.serverSubtitleReachSeconds } ?? false
            guard !served, end < min(durationSeconds, read.wanted.to + Self.serverSubtitleRefillSeconds) else { return }
            start = max(0, end - Self.serverSubtitleOverlapSeconds)
        } else {
            let coming = read.running.map { $0.from <= read.wanted.from && read.wanted.from - $0.upTo <= Self.serverSubtitleReachSeconds } ?? false
            guard !coming else { return }
            start = max(0, read.wanted.from - Self.serverSubtitleLeadSeconds)
        }
        if let running = read.running, running.upTo > running.from { read.spans.append(running) }
        read.running = (from: start, upTo: start)
        read.moved = true
        let starts = !read.hasThread
        read.hasThread = true
        serverSubtitleReads[sub.index] = read
        guard starts else { return }
        let thread = Thread { self.followServerSubtitles(sub) }
        thread.name = "tv.tomo.localremux.sup"
        thread.qualityOfService = .userInitiated
        thread.start()
    }

    private func followServerSubtitles(_ track: RemuxSubtitle) {
        while true {
            stateLock.lock()
            guard !cancelled, !failed, let read = serverSubtitleReads[track.index], read.moved, let start = read.running?.from else {
                serverSubtitleReads[track.index]?.hasThread = false
                stateLock.unlock()
                return
            }
            serverSubtitleReads[track.index]?.moved = false
            stateLock.unlock()
            let done = readServerSubtitlesOnce(track, from: start)
            stateLock.lock()
            if var read = serverSubtitleReads[track.index], !read.moved {
                if let running = read.running, running.upTo > running.from { read.spans.append(running) }
                read.running = nil
                if !done {
                    read.failures += 1
                    read.retryAt = Date().addingTimeInterval(Double(min(15, read.failures)))
                }
                serverSubtitleReads[track.index] = read
            }
            stateLock.unlock()
        }
    }

    private func serverSubtitlesMoved(_ index: Int) -> Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        return serverSubtitleReads[index]?.moved ?? true
    }

    /// The picture reached `time`, so the cues before it are here. False once the read has gone far enough ahead.
    private func advanceServerSubtitles(_ index: Int, to time: Double, settle: Double) -> Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        guard let read = serverSubtitleReads[index], !read.moved, let running = read.running else { return false }
        let upTo = max(running.upTo, time - settle)
        serverSubtitleReads[index]?.running = (from: running.from, upTo: upTo)
        serverSubtitleReads[index]?.failures = 0
        return time < read.wanted.to + Self.serverSubtitleAheadSeconds
    }

    /// One decoder for every read of a carried track: cues already read stay, and a re-read adds none twice.
    private func prepareServerDecoder(_ track: RemuxSubtitle, stream: UnsafeMutablePointer<AVStream>, from start: Double) -> ((UnsafeMutablePointer<AVPacket>) -> Void)? {
        let index = Int32(track.index)
        stateLock.lock()
        let text = serverSubtitleReads[track.index]?.text
        let image = serverImageSubtitles[index]
        let last = serverSubtitleReads[track.index]?.spans.last
        stateLock.unlock()
        if let text {
            text.flush()
            return { text.handle(packet: $0) }
        }
        if let image {
            // A read that carries on reads the erase of the display set showing at the join itself.
            let carriesOn = last.map { $0.from <= start && start <= $0.upTo } ?? true
            image.flush(demuxedUpTo: carriesOn ? 0 : last?.upTo ?? 0)
            return { image.handle(packet: $0) }
        }
        if track.isImage {
            guard let made = ImageSubtitleDecoder(stream: stream, fallbackWidth: config.width, fallbackHeight: config.height, dir: dir,
                                                  reportedIndex: index, namePrefix: "pgs\(track.index)s", changes: imageSubtitleChanges) else { return nil }
            stateLock.lock()
            serverImageSubtitles[index] = made
            stateLock.unlock()
            return { made.handle(packet: $0) }
        }
        guard let made = TextSubtitleDecoder(stream: stream) else { return nil }
        stateLock.lock()
        serverSubtitleReads[track.index]?.text = made
        stateLock.unlock()
        return { made.handle(packet: $0) }
    }

    /// False when the stream broke off.
    private func readCarriedTrack(_ track: RemuxSubtitle, input: UnsafeMutablePointer<AVFormatContext>, stream: UnsafeMutablePointer<AVStream>, from start: Double) -> Bool {
        let picture = (0..<Int(input.pointee.nb_streams)).compactMap { input.pointee.streams[$0] }.first {
            $0.pointee.codecpar.pointee.codec_type == AVMEDIA_TYPE_VIDEO
        }
        guard let picture, let handle = prepareServerDecoder(track, stream: stream, from: start) else {
            NSLog("[LocalRemuxer] server subtitle stream %d came without a picture or a decoder", track.index)
            return false
        }
        var packet = av_packet_alloc()
        guard packet != nil else { return false }
        defer { av_packet_free(&packet) }
        let pictureBase = av_q2d(picture.pointee.time_base)
        let original = Self.readsOriginal(track)
        // An MPEG-TS stream counts from its muxer's own zero: the first picture, cut at `start`, gives the shift.
        var shift: Double? = 0
        if original {
            shift = input.pointee.start_time != SWIFT_AV_NOPTS_VALUE ? Double(input.pointee.start_time) / Double(AV_TIME_BASE) : 0
        } else if String(cString: input.pointee.iformat.pointee.name).contains("mpegts") {
            shift = nil
        }
        while true {
            let status = av_read_frame(input, packet)
            if isCancelled || hasFailed || serverSubtitlesMoved(track.index) { return true }
            guard status >= 0 else {
                stateLock.lock()
                let running = serverSubtitleReads[track.index]?.running
                let ended = status == SWIFT_AVERROR_EOF && (running?.upTo ?? 0) >= durationSeconds - 15
                if ended, let running { serverSubtitleReads[track.index]?.running = (from: running.from, upTo: max(running.upTo, durationSeconds)) }
                stateLock.unlock()
                if !ended { NSLog("[LocalRemuxer] server subtitle stream %d broke off mid-read", track.index) }
                return ended
            }
            defer { av_packet_unref(packet) }
            transfers.add(Int64(packet!.pointee.size))
            if packet!.pointee.stream_index == stream.pointee.index {
                guard let shift else { continue }
                if shift != 0, packet!.pointee.pts != SWIFT_AV_NOPTS_VALUE {
                    packet!.pointee.pts -= Int64(shift / av_q2d(stream.pointee.time_base))
                }
                handle(packet!)
            } else if packet!.pointee.stream_index == picture.pointee.index {
                let stamp = packet!.pointee.pts != SWIFT_AV_NOPTS_VALUE ? packet!.pointee.pts : packet!.pointee.dts
                guard stamp != SWIFT_AV_NOPTS_VALUE else { continue }
                let time = Double(stamp) * pictureBase
                if shift == nil { shift = time - start }
                let settle = original ? Self.originalSubtitleSettleSeconds : Self.serverSubtitleSettleSeconds
                if !advanceServerSubtitles(track.index, to: time - (shift ?? 0), settle: settle) { return true }
            }
        }
    }

    /// Starts a reader for each image track that names a server stream, once per track: every track when
    /// the rungs carry the session, or only `index`, a track the demuxer cannot feed itself.
    func startServerImageSubtitles(only index: Int? = nil) {
        stateLock.lock()
        let tracks = config.subtitles.filter { track in
            track.isImage && !track.serverSupUrl.isEmpty && (index == nil || track.index == index) && !serverImageSubtitleTracks.contains(track.index)
        }
        for track in tracks { serverImageSubtitleTracks.insert(track.index) }
        stateLock.unlock()
        for track in tracks {
            let thread = Thread { self.readServerImageSubtitles(track) }
            thread.name = "tv.tomo.localremux.sup"
            thread.qualityOfService = .utility
            thread.start()
        }
    }

    static func serverImageRetryDelay(attempt: Int) -> Double {
        Double(min(15, max(1, attempt))) * 2
    }

    func reportUnavailableServerImageSubtitle(_ track: RemuxSubtitle, reason: String) {
        stateLock.lock()
        guard !failed, !cancelled else { return stateLock.unlock() }
        failed = true
        stateLock.unlock()
        let message = "server image subtitle \(track.index) unavailable: \(reason)"
        NSLog("[LocalRemuxer] %@", message)
        onFailed?(["token": token, "message": message, "streamIndex": track.index])
    }

    /// A stream that did not open or broke off is read again from its start: nothing else will
    /// ever serve these cues. The wait grows with each try and ends with the session.
    private func readServerImageSubtitles(_ track: RemuxSubtitle) {
        var attempt = 1
        while !isCancelled, !hasFailed {
            if readServerSubtitlesOnce(track) { return }
            let over = waitUntil(deadline: Self.serverImageRetryDelay(attempt: attempt)) { [weak self] in self.map { $0.isCancelled || $0.hasFailed } ?? true }
            if over { return }
            attempt = min(15, attempt + 1)
        }
    }

    /// `start` is nil for a sidecar read whole.
    /// True when there is nothing left to try: read to its end, the session over, or a stream no try will decode.
    private func readServerSubtitlesOnce(_ track: RemuxSubtitle, from start: Double? = nil) -> Bool {
        let interrupt = ServerSubtitleInterrupt { [weak self] in
            guard let self, !self.isCancelled, !self.hasFailed else { return true }
            return start != nil && self.serverSubtitlesMoved(track.index)
        }
        return withExtendedLifetime(interrupt) { readServerSubtitles(track, from: start, interrupt: interrupt) }
    }

    private func readServerSubtitles(_ track: RemuxSubtitle, from start: Double?, interrupt: ServerSubtitleInterrupt) -> Bool {
        var ctx: UnsafeMutablePointer<AVFormatContext>? = avformat_alloc_context()
        guard ctx != nil else { return false }
        ctx!.pointee.interrupt_callback = AVIOInterruptCB(callback: ServerSubtitleInterrupt.callback, opaque: Unmanaged.passUnretained(interrupt).toOpaque())
        var opts: OpaquePointer? = nil
        av_dict_set(&opts, "rw_timeout", start == nil ? "600000000" : "30000000", 0)
        av_dict_set(&opts, "tls_verify", "0", 0)
        // A PGS stream is named, not probed: its URL ends in .pgssub, which no demuxer claims. A DVD
        // track arrives in Matroska, which is found by its content.
        let url = start.map { Self.serverTrackUrl(track.serverTrackUrl, from: $0) } ?? track.serverSupUrl
        let isPgs = URL(string: url)?.pathExtension == "pgssub"
        let opened = avformat_open_input(&ctx, url, isPgs ? av_find_input_format("sup") : nil, &opts)
        av_dict_free(&opts)
        guard opened >= 0, let input = ctx else {
            NSLog("[LocalRemuxer] server subtitle stream %d did not open", track.index)
            return isCancelled || hasFailed
        }
        defer { avformat_close_input(&ctx) }
        func subtitleStream() -> UnsafeMutablePointer<AVStream>? {
            (0..<Int(input.pointee.nb_streams)).compactMap { input.pointee.streams[$0] }.first {
                $0.pointee.codecpar.pointee.codec_type == AVMEDIA_TYPE_SUBTITLE
            }
        }
        if subtitleStream() == nil || subtitleStream()?.pointee.codecpar.pointee.codec_id == AV_CODEC_ID_NONE {
            guard avformat_find_stream_info(input, nil) >= 0 else {
                NSLog("[LocalRemuxer] server subtitle stream %d could not be probed, will retry", track.index)
                return isCancelled || hasFailed
            }
        }
        if let start {
            var stream = subtitleStream()
            if Self.readsOriginal(track) {
                guard avformat_find_stream_info(input, nil) >= 0 else { return false }
                let zero = input.pointee.start_time != SWIFT_AV_NOPTS_VALUE ? input.pointee.start_time : 0
                if start > 0, av_seek_frame(input, -1, zero + Int64(start * Double(AV_TIME_BASE)), AVSEEK_FLAG_BACKWARD) < 0 { return false }
                stream = sourceStream(input, index: track.index, source: track.source, type: AVMEDIA_TYPE_SUBTITLE).stream.flatMap { input.pointee.streams[Int($0)] }
            }
            guard let stream else {
                NSLog("[LocalRemuxer] server subtitle stream %d came without its track", track.index)
                return false
            }
            return readCarriedTrack(track, input: input, stream: stream, from: start)
        }
        guard let stream = subtitleStream() else {
            reportUnavailableServerImageSubtitle(track, reason: "the response contains no subtitle stream")
            return true
        }
        let codec = stream.pointee.codecpar.pointee.codec_id
        guard codec != AV_CODEC_ID_NONE else { return false }
        guard ImageSubtitleDecoder.handles(codec), avcodec_find_decoder(codec) != nil else {
            reportUnavailableServerImageSubtitle(track, reason: "unsupported codec \(codec.rawValue)")
            return true
        }
        stateLock.lock()
        let previous = serverImageSubtitles[Int32(track.index)]
        let previousReadUpTo = serverImageReadUpTo[Int32(track.index)] ?? 0
        stateLock.unlock()
        let namePrefix = previous == nil ? "pgs\(track.index)s" : "pgs\(track.index)s-\(UUID().uuidString)"
        guard let decoder = ImageSubtitleDecoder(stream: stream, fallbackWidth: config.width, fallbackHeight: config.height, dir: dir,
                                                 reportedIndex: Int32(track.index), namePrefix: namePrefix, changes: imageSubtitleChanges) else {
            NSLog("[LocalRemuxer] server subtitle stream %d decoder initialization failed, will retry", track.index)
            return isCancelled || hasFailed
        }
        var packet = av_packet_alloc()
        guard packet != nil else { return false }
        defer { av_packet_free(&packet) }
        if previous == nil {
            stateLock.lock()
            serverImageSubtitles[Int32(track.index)] = decoder
            serverImageReadUpTo[Int32(track.index)] = 0
            stateLock.unlock()
        }
        let timeBase = av_q2d(stream.pointee.time_base)
        var readUpTo = 0.0
        var read = av_read_frame(input, packet)
        while read >= 0 {
            if isCancelled { return true }
            if packet!.pointee.stream_index != stream.pointee.index {
                av_packet_unref(packet)
                read = av_read_frame(input, packet)
                continue
            }
            if packet!.pointee.pts != SWIFT_AV_NOPTS_VALUE {
                readUpTo = max(readUpTo, Double(packet!.pointee.pts) * timeBase)
            }
            decoder.handle(packet: packet!)
            if readUpTo >= previousReadUpTo {
                stateLock.lock()
                let replaced = serverImageSubtitles[Int32(track.index)] !== decoder
                serverImageSubtitles[Int32(track.index)] = decoder
                serverImageReadUpTo[Int32(track.index)] = readUpTo
                stateLock.unlock()
                if replaced { imageSubtitleChanges.changed(track.index) }
            }
            av_packet_unref(packet)
            read = av_read_frame(input, packet)
        }
        // Only the end of the stream completes the track: a read that broke off holds some of the cues.
        guard read == SWIFT_AVERROR_EOF else {
            NSLog("[LocalRemuxer] server subtitle stream %d broke off mid-read", track.index)
            return isCancelled || hasFailed
        }
        decoder.finish(at: durationSeconds)
        stateLock.lock()
        serverImageSubtitles[Int32(track.index)] = decoder
        serverImageReadUpTo[Int32(track.index)] = durationSeconds
        stateLock.unlock()
        imageSubtitleChanges.changed(track.index)
        NSLog("[LocalRemuxer] server subtitle stream %d read to its end", track.index)
        return true
    }
}
