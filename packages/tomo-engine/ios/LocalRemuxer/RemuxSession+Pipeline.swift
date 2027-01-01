//
//  RemuxSession+Pipeline.swift
//  TomoTV
//
//  The FFmpeg pipeline: input open, stream-copy / VideoToolbox transcode,
//  fragment segmentation, seek-restart, and the per-rendition muxers. Split
//  out of Remuxer.swift for readability; behaviour is unchanged. The FFmpeg
//  macro constants below are file-private here because other engine files keep
//  their own copies.
//

import Foundation
import Libavcodec
import Libavformat
import Libavutil

// FFmpeg's error/constant macros don't survive the Clang importer.
private let SWIFT_AVERROR_EOF: Int32 = -541_478_725 // FFERRTAG('E','O','F',' ')
private let SWIFT_AVERROR_EXIT: Int32 = -1_414_092_869 // FFERRTAG('E','X','I','T')
private let SWIFT_AV_NOPTS_VALUE = Int64(bitPattern: 0x8000_0000_0000_0000)
private let SWIFT_AV_TIME_BASE: Int32 = 1_000_000
private let SWIFT_AVSEEK_FLAG_BACKWARD: Int32 = 1
private let SWIFT_AVSEEK_FLAG_BYTE: Int32 = 2
private let SWIFT_AVSEEK_FLAG_ANY: Int32 = 4
private let SWIFT_AVSEEK_SIZE: Int32 = 0x10000
private let SWIFT_AVFMT_FLAG_CUSTOM_IO: Int32 = 0x0080
private let SWIFT_AVERROR_EIO: Int32 = -5

/// Carries the parallel reader across the AVIO C boundary.
private final class RangeReaderBox {
    let reader: ParallelRangeReader
    /// Custom IO never pumps FFmpeg's interrupt callback, so the read callback
    /// publishes the pulled bytes itself; it runs on the pipeline thread.
    weak var session: RemuxSession?
    init(_ reader: ParallelRangeReader, session: RemuxSession) {
        self.reader = reader
        self.session = session
    }
}

private func rangeReadPacket(_ opaque: UnsafeMutableRawPointer?, _ buffer: UnsafeMutablePointer<UInt8>?, _ count: Int32) -> Int32 {
    guard let opaque, let buffer, count > 0 else { return SWIFT_AVERROR_EIO }
    let box = Unmanaged<RangeReaderBox>.fromOpaque(opaque).takeUnretainedValue()
    let got = box.reader.read(into: buffer, count: Int(count))
    box.session?.publishInputBytes()
    if got > 0 { return Int32(got) }
    return got == 0 ? SWIFT_AVERROR_EOF : SWIFT_AVERROR_EIO
}

private func rangeSeek(_ opaque: UnsafeMutableRawPointer?, _ offset: Int64, _ whence: Int32) -> Int64 {
    guard let opaque else { return Int64(SWIFT_AVERROR_EIO) }
    let reader = Unmanaged<RangeReaderBox>.fromOpaque(opaque).takeUnretainedValue().reader
    if whence & SWIFT_AVSEEK_SIZE != 0 { return reader.size }
    switch whence & 3 {
    case SEEK_SET: return reader.seek(to: offset)
    case SEEK_END: return reader.seek(to: reader.size + offset)
    default: return Int64(SWIFT_AVERROR_EIO) // SEEK_CUR never arrives: avio tracks position itself
    }
}

private func averr(_ code: Int32) -> String {
    var buf = [CChar](repeating: 0, count: 128)
    av_strerror(code, &buf, buf.count)
    return String(cString: buf)
}

extension RemuxSession {
    // MARK: - FFmpeg pipeline

    /// Open and probe errors no retry fixes: no demuxer, protocol or decoder, and the HTTP 4xx a
    /// server answers for good.
    static let permanentInputErrors: Set<Int32> = errorTags(["DEM", "PRO", "DEC", "400", "401", "403", "404", "4XX"])

    static func isPermanentInputError(_ code: Int32) -> Bool { permanentInputErrors.contains(code) }

    /// FFERRTAG(0xF8, a, b, c) for each tag, since the macros do not import.
    private static func errorTags(_ tags: [String]) -> Set<Int32> {
        Set(tags.map { tag in
            let bytes = Array(tag.utf8)
            return -(0xF8 | Int32(bytes[0]) << 8 | Int32(bytes[1]) << 16 | Int32(bytes[2]) << 24)
        })
    }

    /// A live input that dropped may have been kicked by its origin for another read this device just opened.
    /// Whether the session ends instead of reopening: a read below playback its origin kicked, or the server's copy.
    func noteLiveInputLost() -> Bool {
        stateLock.lock()
        // A drop on the server's copy says nothing of the origin the lease counts.
        let fallback = inputIsFallback
        let lease = fallback ? nil : inputLease
        stateLock.unlock()
        guard let lease else { return fallback }
        return LiveConnectionBroker.shared.noteLost(lease) && lease.priority < .playback
    }

    /// A quiet live read is kept, not reopened, on a provider of one or two connections that are all held.
    static func keepsQuietLiveRead(budget: Int?, hasSpare: Bool) -> Bool {
        guard let budget, budget <= 2 else { return false }
        return !hasSpare
    }

    func keepsQuietLiveRead() -> Bool {
        stateLock.lock()
        let lease = inputIsFallback ? nil : inputLease
        stateLock.unlock()
        guard let lease else { return false }
        let broker = LiveConnectionBroker.shared
        return Self.keepsQuietLiveRead(budget: broker.budget(for: lease.key), hasSpare: broker.hasSpare(for: lease.key))
    }

    /// The 4xx a provider gives a connection over its cap (429 has its own tag; 458 and the rest are 4XX): teaches its limit.
    static let limitErrors: Set<Int32> = errorTags(["401", "403", "429", "4XX"])
    /// Any HTTP answer but a 404 to an open: the reads below make room and the open retries. A 5xx teaches no
    /// number, since an origin answers 503 both for a full account and for a channel restarting.
    static let httpOpenErrors: Set<Int32> = errorTags(["400", "401", "403", "429", "4XX", "5XX"])
    /// An open the origin may have admitted and counted with no answer yet: it opened, ran out of time, was cut by us, or the origin closed it.
    static func openMayBeCounted(_ code: Int32) -> Bool {
        code >= 0 || [-ETIMEDOUT, SWIFT_AVERROR_EXIT, SWIFT_AVERROR_EOF, SWIFT_AVERROR_EIO, -ECONNRESET, -EPIPE].contains(code)
    }

    /// Interrupt callback: aborts blocking network I/O when the session dies. It runs on the pipeline
    /// thread inside the open, the probe and every read, so it is also where the bytes the input has
    /// pulled before the read loop get published (`progress()` runs on the module's method queue and may not
    /// touch the input context itself).
    static let interruptCallback: @convention(c) (UnsafeMutableRawPointer?) -> Int32 = { opaque in
        guard let opaque else { return 0 }
        let session = Unmanaged<RemuxSession>.fromOpaque(opaque).takeUnretainedValue()
        session.publishInputBytes()
        if let deadline = session.liveReadDeadline, Date() > deadline {
            session.liveReadStalled = true
            return 1
        }
        return session.isCancelled || session.hasFailed ? 1 : 0
    }

    /// Interrupt callback for a reader on its own thread: the flags alone, since `openingInput` is the
    /// pipeline thread's.
    static let cancelCallback: @convention(c) (UnsafeMutableRawPointer?) -> Int32 = { opaque in
        guard let opaque else { return 0 }
        let session = Unmanaged<RemuxSession>.fromOpaque(opaque).takeUnretainedValue()
        return session.isCancelled || session.hasFailed ? 1 : 0
    }

    /// Bytes the open input's IO has read so far, under the state lock; once a second at most.
    func publishInputBytes(force: Bool = false) {
        guard let input = openingInput, let pb = input.pointee.pb else { return }
        let now = CFAbsoluteTimeGetCurrent()
        guard force || now - lastInputBytesPublish >= 1 else { return }
        lastInputBytesPublish = now
        let read = pulledBase + pb.pointee.bytes_read
        stateLock.lock()
        if read > pulledBytes { pulledBytes = read }
        stateLock.unlock()
    }

    /// Muxer output goes to the rendition that owns the AVIO context, so the
    /// opaque pointer is the Rendition rather than the session. Touched only
    /// from the pipeline thread (every av_* output call happens there).
    static let writeCallback: @convention(c) (UnsafeMutableRawPointer?, UnsafePointer<UInt8>?, Int32) -> Int32 = { opaque, buf, size in
        guard let opaque, let buf, size > 0 else { return size }
        let rendition = Unmanaged<Rendition>.fromOpaque(opaque).takeUnretainedValue()
        rendition.pending.append(buf, count: Int(size))
        return size
    }

    /// This process's phys_footprint, what jetsam weighs it by; -1 when the kernel declines.
    static func footprintMB() -> Int {
        var info = task_vm_info_data_t()
        var count = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<natural_t>.size)
        let result = withUnsafeMutablePointer(to: &info) {
            $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) { task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count) }
        }
        return result == KERN_SUCCESS ? Int(info.phys_footprint / 1_048_576) : -1
    }

    /// Byte offset of the first `moof` box, walking the ISO-BMFF box chain
    /// rather than scanning for the literal, so payload bytes can never be
    /// mistaken for a box header. Returns 0 when the data already starts with
    /// a fragment, nil when no `moof` is present.
    static func firstFragmentOffset(in data: Data) -> Int? {
        var offset = 0
        while offset + 8 <= data.count {
            let size = data.withUnsafeBytes { raw -> UInt64 in
                let b = raw.baseAddress!.advanced(by: offset).assumingMemoryBound(to: UInt8.self)
                return (UInt64(b[0]) << 24) | (UInt64(b[1]) << 16) | (UInt64(b[2]) << 8) | UInt64(b[3])
            }
            let type = String(decoding: data[(offset + 4)..<(offset + 8)], as: UTF8.self)
            if type == "moof" { return offset }

            var boxSize = size
            if boxSize == 1 {
                // 64-bit largesize follows the header
                guard offset + 16 <= data.count else { return nil }
                boxSize = data.withUnsafeBytes { raw -> UInt64 in
                    let b = raw.baseAddress!.advanced(by: offset + 8).assumingMemoryBound(to: UInt8.self)
                    return (0..<8).reduce(UInt64(0)) { ($0 << 8) | UInt64(b[$1]) }
                }
            }
            // Upper bound as well as lower: boxSize is a UInt64 read straight out
            // of the box header, and Int(_:) traps above Int.max. Anything past
            // the buffer ends the walk regardless, so clamping to count is enough.
            guard boxSize >= 8, boxSize <= UInt64(data.count) else { return nil }
            offset += Int(boxSize)
        }
        return nil
    }

    /// Add each track's generation-start DTS back onto every tfdt in the
    /// segment, making baseMediaDecodeTime absolute. The mov muxer normalizes
    /// a track's timeline to the first packet it sees, so without this every
    /// seek-restart produces fragments claiming the file starts over at t=0.
    /// `offsets` maps mp4 track_id (1-based, stream order) to the value to
    /// add, already in that track's timescale (the muxer rewrites the output
    /// stream time base to 1/timescale at write_header, so recorded DTS
    /// values are in the right units).
    static func patchTfdtToAbsolute(in data: inout Data, offsets: [UInt32: Int64]) {
        func u32(_ at: Int) -> UInt32 {
            (UInt32(data[at]) << 24) | (UInt32(data[at + 1]) << 16) | (UInt32(data[at + 2]) << 8) | UInt32(data[at + 3])
        }
        func u64(_ at: Int) -> UInt64 {
            (0..<8).reduce(UInt64(0)) { ($0 << 8) | UInt64(data[at + $1]) }
        }
        func put(_ value: UInt64, at: Int, bytes: Int) {
            for i in 0..<bytes {
                data[at + i] = UInt8((value >> (8 * (bytes - 1 - i))) & 0xFF)
            }
        }
        func boxType(_ at: Int) -> String { String(decoding: data[(at + 4)..<(at + 8)], as: UTF8.self) }

        var offset = 0
        while offset + 8 <= data.count {
            let size = Int(u32(offset))
            guard size >= 8, offset + size <= data.count else { return }
            if boxType(offset) == "moof" {
                var trafOffset = offset + 8
                while trafOffset + 8 <= offset + size {
                    let trafSize = Int(u32(trafOffset))
                    guard trafSize >= 8, trafOffset + trafSize <= offset + size else { break }
                    if boxType(trafOffset) == "traf" {
                        var trackId: UInt32 = 0
                        var child = trafOffset + 8
                        while child + 8 <= trafOffset + trafSize {
                            let childSize = Int(u32(child))
                            guard childSize >= 8, child + childSize <= trafOffset + trafSize else { break }
                            // The size checks below are per-box minimums, not the
                            // `>= 8` bare header the loop guarantees: Data's
                            // subscript is bounds-checked, so reading a field a
                            // short box does not contain traps and kills the
                            // pipeline thread rather than skipping the box.
                            switch boxType(child) {
                            case "tfhd":
                                // 8 header + 4 version/flags + 4 track_ID.
                                guard childSize >= 16 else { break }
                                trackId = u32(child + 12)
                            case "tfdt":
                                guard let add = offsets[trackId], add != 0 else { break }
                                // 8 header + 4 version/flags + 4 (v0) or 8 (v1)
                                // baseMediaDecodeTime.
                                guard childSize >= 16 else { break }
                                // Clamped at 0: an AAC encoder's priming makes a
                                // generation's first audio DTS slightly negative,
                                // and 0 + (-1024) must not wrap around.
                                let version = data[child + 8]
                                if version == 1 {
                                    guard childSize >= 20 else { break }
                                    let absolute = Int64(bitPattern: u64(child + 12)) &+ add
                                    put(UInt64(max(0, absolute)), at: child + 12, bytes: 8)
                                } else {
                                    let absolute = Int64(u32(child + 12)) &+ add
                                    put(UInt64(max(0, absolute)), at: child + 12, bytes: 4)
                                }
                            default:
                                break
                            }
                            child += childSize
                        }
                    }
                    trafOffset += trafSize
                }
            }
            offset += size
        }
    }

    /// Segment type box every HLS fMP4 media segment must start with
    /// (major brand "msdh", compatible with "msdh"/"msix"). AVFoundation
    /// refuses to decode segments that lack it, even though the fragments
    /// themselves are valid.
    static let stypBox: Data = {
        var box = Data()
        box.append(contentsOf: [0, 0, 0, 24])
        box.append(contentsOf: Array("styp".utf8))
        box.append(contentsOf: Array("msdh".utf8))
        box.append(contentsOf: [0, 0, 0, 0])
        box.append(contentsOf: Array("msdh".utf8))
        box.append(contentsOf: Array("msix".utf8))
        return box
    }()

    /// Writes `lead` then `body` to a temporary file renamed over `url`, so a reader sees the whole
    /// segment or none, and a 67 MB body is never copied to be prefixed.
    static func writeSegment(_ body: Data, lead: Data, to url: URL) throws {
        let temporary = url.deletingLastPathComponent().appendingPathComponent(".\(url.lastPathComponent).\(UUID().uuidString)")
        guard FileManager.default.createFile(atPath: temporary.path, contents: nil) else {
            throw CocoaError(.fileWriteUnknown, userInfo: [NSFilePathErrorKey: temporary.path])
        }
        do {
            let handle = try FileHandle(forWritingTo: temporary)
            do {
                try handle.write(contentsOf: lead)
                try handle.write(contentsOf: body)
            } catch {
                try? handle.close()
                throw error
            }
            try handle.close()
            guard rename(temporary.path, url.path) == 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
        } catch {
            try? FileManager.default.removeItem(at: temporary)
            throw error
        }
    }

    /// 'hvc1' for HEVC, the muxer's default for everything else (see buildMuxer).
    static func mp4VideoTag(_ codecId: AVCodecID) -> UInt32 {
        codecId == AV_CODEC_ID_HEVC
            ? (UInt32(UInt8(ascii: "h")) | UInt32(UInt8(ascii: "v")) << 8 | UInt32(UInt8(ascii: "c")) << 16 | UInt32(UInt8(ascii: "1")) << 24)
            : 0
    }

    /// An empty free box: legal anywhere between a segment's boxes, and skipped by every parser.
    static let freeBox = Data([0, 0, 0, 8] + Array("free".utf8))

    /// Restarts for one segment that each opened past its start before it is published short instead.
    static let partialOpenLookback = 3

    /// Where a restart for `segment` seeks: its own start, then one segment earlier per opening that
    /// landed past it. MPEG-TS starts a segment early: its seek lands on a packet, not a keyframe.
    /// A byte-estimated TS seek aims this far before its target, each retry this much further.
    static let byteSeekLead = 1.0
    /// A landing further than this before the target seeks again rather than reading forward to it.
    static let byteSeekSlack = 18.0
    static let byteSeekTries = 3
    /// A seek that landed short reads from this far before its target for the last keyframe at or
    /// before it, then this far past it for the first one after, before the session fails.
    static let keyframeScanBackSeconds = 15.0
    static let keyframeScanSeconds = 30.0

    static func restartSeekSegment(for segment: Int, partialOpens: Int, prerolls: Bool = false) -> Int {
        max(0, segment - min(partialOpens + (prerolls ? 1 : 0), partialOpenLookback))
    }

    /// A segment opened past its start is withheld until the lookback is spent, never forever.
    static func withholdsPartialOpen(partialOpens: Int) -> Bool {
        partialOpens <= partialOpenLookback
    }

    /// Streams that end closer together than this end together: a frame or an AAC packet apart.
    static let trackEndSlack = 0.25
    /// The grid moves to the picture's end only this far short of the runtime. Further than that, the
    /// container's track length is the suspect, not the runtime.
    static let pictureEndReach = 60.0
    /// A track that stopped is padded at a cut only this far past its end, so packets still in
    /// flight behind the picture land first.
    static let silenceLead = 1.0

    /// Where a track ends on the source timeline, from a container that records it per track: MP4
    /// and MOV track durations, Matroska's DURATION tag. Other containers only estimate it: nil.
    static func trackEndSeconds(_ stream: UnsafeMutablePointer<AVStream>, format: String) -> Double? {
        let timeBase = av_q2d(stream.pointee.time_base)
        let start = stream.pointee.start_time == SWIFT_AV_NOPTS_VALUE ? 0 : Double(stream.pointee.start_time) * timeBase
        if format.hasPrefix("mov,mp4") {
            guard stream.pointee.duration > 0, stream.pointee.duration != SWIFT_AV_NOPTS_VALUE else { return nil }
            return start + Double(stream.pointee.duration) * timeBase
        }
        if format.hasPrefix("matroska") {
            // "HH:MM:SS.nnnnnnnnn", the track's length.
            guard let tag = av_dict_get(stream.pointee.metadata, "DURATION", nil, 0) else { return nil }
            let fields = String(cString: tag.pointee.value).split(separator: ":")
            guard fields.count == 3, let h = Double(fields[0]), let m = Double(fields[1]), let s = Double(fields[2]) else { return nil }
            return start + h * 3600 + m * 60 + s
        }
        return nil
    }

    /// A source that will not open or cannot be planned, before any master has named the copy: a
    /// session whose rungs can carry it alone lets the source go instead of dying.
    func failStartup(_ message: String, retryable: Bool = false) {
        if retryable, !config.isLive {
            retrySource(because: message)
            return
        }
        guard releaseSource(because: message, unusable: true) else { return fail(message) }
        onStage?(["token": token, "stage": "source_released", "elapsed": Date().timeIntervalSince(startedAt)])
    }

    /// The profile, sample rate and channel fields of an ADTS frame's header (ISO/IEC 13818-7 6.2.1); nil off a frame start.
    static func adtsHeaderSetup(_ pkt: UnsafeMutablePointer<AVPacket>) -> UInt16? {
        guard pkt.pointee.size > 7, let data = pkt.pointee.data, data[0] == 0xFF, data[1] & 0xF0 == 0xF0 else { return nil }
        return UInt16(data[2] & 0xFD) << 8 | UInt16(data[3] & 0xC0)
    }

    /// How far apart the renditions' segments may start and still end one hole.
    static let liveHoleSlackUs: Int64 = 500_000
    /// A timing step of this much or more is lost media, not a pause between packets.
    static let liveHoleUs: Int64 = 1_000_000
    /// How long after an audio stream's last packet the keyframes still read ahead for it.
    static let liveAudioLookUs: Int64 = 30_000_000

    /// Whether a video keyframe reads ahead for an audio stream that ended at `endUs`: it can hold the end of a hole, and the stream has not been gone for long.
    static func looksAheadForAudio(endedAtUs endUs: Int64, keyframeUs: Int64) -> Bool {
        let gone = keyframeUs - endUs
        return gone >= liveHoleUs - liveHoleSlackUs && gone < liveAudioLookUs
    }

    /// The live timing step that splices: past the longest segment cut, never under one segment.
    static func liveGapLimitUs(longestCut: Double, segmentSeconds: Double) -> Int64 {
        Int64(max(longestCut, segmentSeconds) * Double(SWIFT_AV_TIME_BASE))
    }

    /// The longest live cut after one more: a cut that carried a timing step of a second or more is a hole, not counted.
    static func longestLiveCut(_ longest: Double, cut: Double, largestStepUs: Int64) -> Double {
        largestStepUs < liveHoleUs ? max(longest, cut) : longest
    }

    func fail(_ message: String) {
        if handOverToRungs(because: message) { return }
        NSLog("[LocalRemuxer] Pipeline failed: %@", message)
        stateLock.lock()
        let first = !failed
        failed = true
        stateLock.unlock()
        if first { onFailed?(["token": token, "message": message]) }
        signalParts()
    }

    /// One output rendition has its own mp4 muxer, byte buffer and segment files.
    /// With split audio the primary carries video alone, and every audio track has its own rendition.
    ///
    /// The muxer is rebuilt from scratch on every seek-restart because it
    /// requires monotonic DTS across fragments, but the box itself (and its
    /// file naming and completed-segment bookkeeping) outlives that.
    final class Rendition {
        /// "" for the primary, "a1"/"a2"… for alternate audio. Also the file
        /// prefix, so the primary keeps the plain init.mp4/segN.m4s names.
        let prefix: String
        /// Input stream indices this rendition carries.
        let inputStreams: [Int32]
        /// Present when this rendition's audio has to be re-encoded (FLAC where
        /// the source allows it, AAC otherwise); nil means the audio is copied.
        var transcoder: AudioTranscoder?
        /// Present when the video codec needs re-encoding to H.264. Primary
        /// rendition only; alternates are audio-only.
        var videoTranscoder: VideoTranscoder?
        /// Present when the copied video is Dolby Vision profile 7, which Apple cannot decode
        /// dual layer. Mutually exclusive with videoTranscoder: a re-encode drops the RPU.
        var dolbyVision: DolbyVisionConverter?

        var ctx: UnsafeMutablePointer<AVFormatContext>?
        var avio: UnsafeMutablePointer<AVIOContext>?
        /// Fed packets. An inactive rendition keeps its muxer and init, writes no segment, and comes
        /// up when picked or on the ramp. Written on the pipeline thread under the session lock.
        var active = true
        /// Open split VOD audio fragment. The producer updates it under stateLock for seek decisions.
        var audioSegment: Int?
        /// One split audio fragment may queue behind the picture without blocking demux.
        lazy var audioWriteSlot = DispatchSemaphore(value: 1)
        /// input stream index -> output stream index, for the current muxer.
        var streamMap: [Int32: Int32] = [:]
        /// Muxer output accumulates here; the pipeline drains it into files at
        /// fragment boundaries. Per rendition, since each has its own muxer.
        var pending = Data()
        /// LL-HLS parts of each segment in the window, in order; a landed segment's keep only their sizes. Under the session lock.
        var liveParts: [Int: [LivePart]] = [:]
        /// The open part on its clock stream, output seconds, and whether a packet went in since the last flush. Pipeline thread only.
        var partStartSeconds: Double?
        var partEndSeconds = 0.0
        var partIndependent = false
        var wroteSincePartFlush = false
        /// Segments this rendition has written. Guarded by the session lock.
        var completed = Set<Int>()
        /// Segments handed to the writer and not yet on disk, and those the prune doomed while in flight:
        /// the writer drops such a file instead of completing it. Under the session lock.
        var writing = Set<Int>()
        var prunedWhileWriting = Set<Int>()
        /// Segments cut while this rendition was fed but held none of its samples: its stream had
        /// ended (or paused) there. Nothing will ever fill them, so a request is answered with a stand-in
        /// (segmentURL). Under the session lock.
        var empty = Set<Int>()
        /// The last segment a packet of this rendition was dropped from because the rendition already
        /// held it: a cut there that finds no data (the held copy pruned meanwhile) is not an empty
        /// span. Pipeline thread only.
        var heldIn = -1
        /// Segments that answer for empty ones (standInURL). The prune keeps them: audio that ends
        /// minutes before the picture is asked for long after its last segment left the window.
        /// Under the session lock.
        var standIns = Set<Int>()
        /// Where this generation's written audio ends, output seconds; and whether silence carries the
        /// track on past its end (padSilence), after which no late packet of it is written, since the
        /// muxer takes no sample behind one already written. Pipeline thread only.
        var audioEndSeconds: Double?
        var silenced = false
        /// First DTS written per output stream since the last muxer rebuild,
        /// in that stream's time base. The mov muxer normalizes every track's
        /// timeline to its first packet, so a generation restarted at 60s
        /// writes fragments claiming t=0; flushRenditions() adds these back so
        /// tfdt really is absolute. Without this, a buffer mixing segments
        /// from two generations (early segments surviving the prune window, a
        /// seek regenerating later ones) jumps the playhead by the restart
        /// offset, found by the harness as decode positions +20s off on an
        /// Xvid AVI whose early segments escaped pruning.
        var baseDts: [Int32: Int64] = [:]

        /// Record the first DTS a stream writes in the current generation.
        func noteBaseDts(streamIndex: Int32, dts: Int64) {
            if baseDts[streamIndex] == nil, dts != Int64(bitPattern: 0x8000_0000_0000_0000) {
                baseDts[streamIndex] = dts
            }
        }

        func prepareVideoPacket(_ encoded: UnsafeMutablePointer<AVPacket>, from: AVRational, to: AVRational, index: Int32) {
            av_packet_rescale_ts(encoded, from, to)
            encoded.pointee.stream_index = index
            encoded.pointee.pos = -1
            repairTimestamps(encoded, streamIndex: index)
            noteMuxZero(encoded, timeBase: to)
            noteBaseDts(streamIndex: index, dts: encoded.pointee.dts)
        }

        /// movenc rebases each track on its first DTS. Restore absolute tfdt across seeks.
        func restoreTimeline(_ data: inout Data) {
            var offsets: [UInt32: Int64] = [:]
            for (_, index) in streamMap {
                if let base = baseDts[index], base != 0 { offsets[UInt32(index) + 1] = base }
            }
            if !offsets.isEmpty { RemuxSession.patchTfdtToAbsolute(in: &data, offsets: offsets) }
        }

        /// Last DTS written per output stream since the muxer was built.
        var lastDts: [Int32: Int64] = [:]
        /// Output streams fed ADTS AAC (a TS source): each packet loses its 7 or 9 byte header at the write.
        var adtsStreams: Set<Int32> = []

        /// The mov muxer rejects a DTS at or below the previous one. The first packets a
        /// seek lands on can carry none, or run backwards by a tick (the demuxer's
        /// reorder buffer is cold), so they are nudged past the last one instead.
        func repairTimestamps(_ pkt: UnsafeMutablePointer<AVPacket>, streamIndex: Int32) {
            let none = Int64(bitPattern: 0x8000_0000_0000_0000)
            if let last = lastDts[streamIndex] {
                if pkt.pointee.dts == none || pkt.pointee.dts <= last { pkt.pointee.dts = last + 1 }
            } else if pkt.pointee.dts == none, pkt.pointee.pts != none {
                pkt.pointee.dts = pkt.pointee.pts
            }
            if pkt.pointee.dts != none {
                if pkt.pointee.pts != none, pkt.pointee.pts < pkt.pointee.dts { pkt.pointee.pts = pkt.pointee.dts }
                lastDts[streamIndex] = pkt.pointee.dts
            }
        }

        /// The first DTS this muxer wrote: mux.c shifts every stream by it (avoid_negative_ts make_zero).
        var muxZero: (dts: Int64, timeBase: AVRational)?

        func noteMuxZero(_ pkt: UnsafeMutablePointer<AVPacket>, timeBase: AVRational) {
            if muxZero == nil, pkt.pointee.dts != Int64(bitPattern: 0x8000_0000_0000_0000) { muxZero = (pkt.pointee.dts, timeBase) }
        }

        /// Copied audio before the muxer's zero turns negative there, and movenc aborts flushing a
        /// fragment where that sample is the track's only one.
        func precedesMuxZero(_ pkt: UnsafeMutablePointer<AVPacket>, timeBase: AVRational) -> Bool {
            guard let zero = muxZero, pkt.pointee.dts != Int64(bitPattern: 0x8000_0000_0000_0000) else { return false }
            return av_compare_ts(pkt.pointee.dts, timeBase, zero.dts, zero.timeBase) < 0
        }

        init(prefix: String, inputStreams: [Int32], transcoder: AudioTranscoder?, videoTranscoder: VideoTranscoder? = nil,
             dolbyVision: DolbyVisionConverter? = nil) {
            self.prefix = prefix
            self.inputStreams = inputStreams
            self.transcoder = transcoder
            self.videoTranscoder = videoTranscoder
            self.dolbyVision = dolbyVision
        }

        /// Live generation this muxer writes for; each splice gets its own init segment.
        var initGeneration = 0
        var initName: String { RemuxSession.liveInitName(prefix: prefix, generation: initGeneration) }
        func segmentName(_ n: Int) -> String { prefix.isEmpty ? "seg\(n).m4s" : "\(prefix)-seg\(n).m4s" }

        /// Set when the muxer runs with delay_moov (Dolby passthrough), where the
        /// init segment does not exist until the first fragment is cut. Cleared
        /// by flushRenditions() once it has written it.
        var awaitingDeferredInit = false

        func takePending() -> Data {
            let data = pending
            pending.removeAll(keepingCapacity: true)
            return data
        }

        /// Tear down just the muxer, keeping identity and bookkeeping.
        func freeMuxer() {
            if let avio {
                av_free(avio.pointee.buffer)
                var freeingIO: UnsafeMutablePointer<AVIOContext>? = avio
                avio_context_free(&freeingIO)
            }
            if let ctx { avformat_free_context(ctx) }
            avio = nil
            ctx = nil
            streamMap = [:]
            baseDts = [:]
            lastDts = [:]
            muxZero = nil
            adtsStreams = []
            partStartSeconds = nil
            wroteSincePartFlush = false
        }
    }

    /// The same declaration must survive a seek, including when Dolby audio delays the init until the first cut.
    private func publishInit(_ data: Data, for rendition: Rendition, expectedVideo: VideoCodecDeclaration.Configuration?,
                             onFailure: (String) -> Void) -> Bool {
        let video = VideoCodecDeclaration.configuration(in: data)
        if let expectedVideo, video != expectedVideo {
            onFailure("\(rendition.initName) declaration changed (\(video?.codecs ?? "no codec"), expected \(expectedVideo.codecs))")
            return false
        }
        do {
            try data.write(to: dir.appendingPathComponent(rendition.initName),
                           options: rendition.videoTranscoder != nil && !rendition.prefix.isEmpty ? .atomic : [])
        } catch {
            onFailure("write \(rendition.initName): \(error.localizedDescription)")
            return false
        }
        if rendition.prefix.isEmpty {
            stateLock.lock()
            if let video { resolvedVideoCodecs = video.codecs }
            primaryInitWritten = true
            stateLock.unlock()
        }
        return true
    }

    /// Build (or rebuild) the muxer for one rendition and write its init
    /// segment. Returns false on a fatal error.
    func buildMuxer(for rendition: Rendition, input: UnsafeMutablePointer<AVFormatContext>,
                    expectedVideo: VideoCodecDeclaration.Configuration? = nil, captureInit: ((Data) -> Void)? = nil,
                    onFailure: ((String) -> Void)? = nil) -> Bool {
        let fail = onFailure ?? self.fail
        var outputCtx: UnsafeMutablePointer<AVFormatContext>? = nil
        var ret = avformat_alloc_output_context2(&outputCtx, nil, "mp4", nil)
        guard ret >= 0, let output = outputCtx else {
            fail("alloc_output: \(averr(ret))")
            return false
        }
        // The Dolby Vision configuration record rides the copied HEVC stream, and the mp4
        // muxer refuses to write dvcC/dvvC at the default compliance level, which silently
        // downgrades a DV source to plain HDR10.
        output.pointee.strict_std_compliance = FF_COMPLIANCE_UNOFFICIAL

        let ioBufSize = 1 << 16
        guard let ioBuf = av_malloc(ioBufSize) else {
            avformat_free_context(output)
            fail("av_malloc io buffer")
            return false
        }
        let opaque = Unmanaged.passUnretained(rendition).toOpaque()
        guard let avio = avio_alloc_context(
            ioBuf.assumingMemoryBound(to: UInt8.self), Int32(ioBufSize), 1, opaque, nil, Self.writeCallback, nil
        ) else {
            av_free(ioBuf)
            avformat_free_context(output)
            fail("avio_alloc_context")
            return false
        }
        output.pointee.pb = avio

        // Every failure path from here on must free what the two guards above already
        // handle inline: the muxer context, the custom AVIO context, and its buffer.
        // Ownership only transfers to the rendition at the very end (freeMuxer takes
        // over from there); until then this defer is the single cleanup path.
        var committed = false
        defer {
            if !committed {
                var freeingIO: UnsafeMutablePointer<AVIOContext>? = avio
                av_free(avio.pointee.buffer)
                avio_context_free(&freeingIO)
                avformat_free_context(output)
            }
        }

        var streamMap = [Int32: Int32]()
        for inIndex in rendition.inputStreams {
            guard let inStream = input.pointee.streams[Int(inIndex)],
                  let outStream = avformat_new_stream(output, nil) else {
                fail("avformat_new_stream")
                return false
            }

            // A transcoded track is described by its encoder, not the source:
            // AAC on the audio encoder's clock, H.264 on the video encoder's.
            let codecType = inStream.pointee.codecpar.pointee.codec_type
            if codecType == AVMEDIA_TYPE_AUDIO, let transcoder = rendition.transcoder, let encParams = transcoder.encoderParameters {
                ret = avcodec_parameters_copy(outStream.pointee.codecpar, encParams)
                guard ret >= 0 else {
                    fail("parameters_copy (encoder): \(averr(ret))")
                    return false
                }
                outStream.pointee.time_base = transcoder.encoderTimeBase
            } else if codecType == AVMEDIA_TYPE_VIDEO, let videoTranscoder = rendition.videoTranscoder, let encParams = videoTranscoder.encoderParameters {
                ret = avcodec_parameters_copy(outStream.pointee.codecpar, encParams)
                guard ret >= 0 else {
                    fail("parameters_copy (video encoder): \(averr(ret))")
                    return false
                }
                outStream.pointee.time_base = videoTranscoder.encoderTimeBase
            } else {
                ret = avcodec_parameters_copy(outStream.pointee.codecpar, inStream.pointee.codecpar)
                guard ret >= 0 else {
                    fail("parameters_copy: \(averr(ret))")
                    return false
                }
                outStream.pointee.time_base = inStream.pointee.time_base
                // ADTS AAC from a TS demux: movenc needs an AudioSpecificConfig in the esds and
                // raw frames in the samples (its ADTS check returns -1 on the first packet).
                if outStream.pointee.codecpar.pointee.codec_id == AV_CODEC_ID_AAC,
                   outStream.pointee.codecpar.pointee.extradata_size == 0,
                   let adts = adtsConfigs[inIndex],
                   let buf = av_mallocz(adts.audioSpecificConfig.count + SWIFT_AV_INPUT_BUFFER_PADDING_SIZE) {
                    adts.audioSpecificConfig.withUnsafeBytes { raw in buf.copyMemory(from: raw.baseAddress!, byteCount: adts.audioSpecificConfig.count) }
                    outStream.pointee.codecpar.pointee.extradata = buf.assumingMemoryBound(to: UInt8.self)
                    outStream.pointee.codecpar.pointee.extradata_size = Int32(adts.audioSpecificConfig.count)
                    // The sample entry carries the core rate, as Apple's encoder writes it; SBR's output rate is in the config.
                    outStream.pointee.codecpar.pointee.sample_rate = adts.coreSampleRate
                    rendition.adtsStreams.insert(Int32(output.pointee.nb_streams - 1))
                }
            }
            // Default tag for everything except HEVC: FFmpeg's mp4 muxer
            // defaults HEVC to the 'hev1' sample entry, which AVFoundation
            // refuses in HLS: a bare -12927 on EVERY HEVC file through the
            // copy path (found by the HDR10 harness run; H.264 was fine
            // because the default there is 'avc1'). Apple requires 'hvc1'
            // (parameter sets in the sample entry), which is valid here
            // because demuxed MKV/MP4 sources always carry hvcC extradata.
            outStream.pointee.codecpar.pointee.codec_tag = Self.mp4VideoTag(outStream.pointee.codecpar.pointee.codec_id)
            // The record was copied from the source and still says profile 7. The packets this
            // rendition writes will not.
            if codecType == AVMEDIA_TYPE_VIDEO, rendition.dolbyVision != nil {
                DolbyVisionConverter.rewriteConfiguration(outStream.pointee.codecpar)
            }
            streamMap[inIndex] = Int32(output.pointee.nb_streams - 1)
            if codecType == AVMEDIA_TYPE_AUDIO {
                let parameters = outStream.pointee.codecpar.pointee
                let codec: String?
                switch parameters.codec_id {
                case AV_CODEC_ID_AAC:
                    codec = adtsConfigs[inIndex]?.codecs ?? (parameters.profile >= 0 ? "mp4a.40.\(parameters.profile + 1)" : nil)
                case AV_CODEC_ID_FLAC: codec = "fLaC"
                case AV_CODEC_ID_ALAC: codec = "alac"
                case AV_CODEC_ID_AC3: codec = "ac-3"
                case AV_CODEC_ID_EAC3: codec = "ec-3"
                case AV_CODEC_ID_OPUS: codec = "Opus"
                default: codec = nil
                }
                stateLock.lock()
                resolvedAudioCodecs[rendition.prefix] = codec
                resolvedAudioChannels[rendition.prefix] = Int(parameters.ch_layout.nb_channels)
                stateLock.unlock()
            }
        }

        var muxOpts: OpaquePointer? = nil
        // One moof per segment holding a traf per track. Deliberately without
        // separate_moof (splits video and audio into two moof/mdat pairs) and
        // without dash (prepends per-track sidx boxes); both make AVFoundation
        // reject the segment in an HLS context. The styp box Apple requires is
        // prepended in flushRenditions(), since the plain mp4 muxer never emits
        // one.
        //
        // delay_moov is set ONLY when this rendition copies Dolby through. AC-3
        // and E-AC-3 carry their configuration in a dac3/dec3 sample-entry box
        // built from bitstream fields the muxer cannot know until it has seen a
        // packet, so without the flag write_header fails outright with "Cannot
        // write moov atom before AC3 packets".
        //
        // With it, the moov is deferred and the box order shifts by one flush:
        // write_header emits nothing, the first cut emits ftyp+moov and no
        // media, and every cut after that is a clean moof+mdat. flushRenditions()
        // handles that first cut. Measured against this exact FFmpeg build, not
        // assumed; an earlier note here claimed the flag folded the first
        // fragment into the moov as a bare mdat, which is what a single flush
        // looks like if you stop before the second one.
        //
        // Scoped to Dolby renditions on purpose. It is a muxer-wide flag, and
        // every other codec already writes a complete moov up front, so leaving
        // them alone keeps their init-segment timing exactly as it was.
        let carriesDolbyCopy =
            rendition.transcoder == nil
                && rendition.inputStreams.contains { index in
                    guard let stream = input.pointee.streams[Int(index)] else { return false }
                    let id = stream.pointee.codecpar.pointee.codec_id
                    return id == AV_CODEC_ID_AC3 || id == AV_CODEC_ID_EAC3
                }

        var movflags = "empty_moov+default_base_moof+frag_custom"
        if carriesDolbyCopy { movflags += "+delay_moov" }
        av_dict_set(&muxOpts, "movflags", movflags, 0)
        ret = avformat_write_header(output, &muxOpts)
        av_dict_free(&muxOpts)
        guard ret >= 0 else {
            // Named rendition and video size, so a refusal in the field is attributable.
            let dims = rendition.inputStreams.compactMap { index -> String? in
                guard let par = input.pointee.streams[Int(index)]?.pointee.codecpar, par.pointee.codec_type == AVMEDIA_TYPE_VIDEO else { return nil }
                return "\(par.pointee.width)x\(par.pointee.height)"
            }.first ?? "no video"
            fail("write_header (\(rendition.prefix.isEmpty ? "primary" : rendition.prefix), video \(dims)): \(averr(ret))")
            return false
        }

        avio_flush(avio)
        if carriesDolbyCopy {
            // Nothing was emitted; the init segment arrives at the first cut.
            rendition.awaitingDeferredInit = true
            _ = rendition.takePending()
        } else {
            let initialization = rendition.takePending()
            if let captureInit {
                captureInit(initialization)
            } else if !publishInit(initialization, for: rendition, expectedVideo: expectedVideo, onFailure: fail) {
                return false
            }
        }

        rendition.ctx = output
        rendition.avio = avio
        rendition.streamMap = streamMap
        committed = true
        return true
    }

    /// Closes the display set still showing when the read stops feeding the decoders, at the current
    /// generation's read head: left open, it would stay on screen for as long as the source is held
    /// or let go. Pipeline thread only: the decoder is flushed beside its own decode.
    func closeImageSubtitlesAtReadPoint() {
        stateLock.lock()
        let readHead = readSpanUpTo
        let decoders = Array(imageSubtitles.values)
        stateLock.unlock()
        for decoder in decoders { decoder.flush(demuxedUpTo: readHead) }
    }

    /// Preflight waits for a retained segment before AVPlayer can request one.
    /// Call once under stateLock after the source origin and segment grid are known.
    func scheduleResumeLocked() -> Bool {
        guard !config.isLive, config.startOffsetSeconds > 0, !firstMediaRequestSeen,
              pendingSeekSegment == nil, activationSeekSegment == nil else { return false }
        let target = min(segmentCount - 1, lastRequestedSegmentLocked())
        guard target > seekAheadWindow else { return false }
        pendingSeekSegment = target
        return true
    }

    /// Count a prewarm's idle budget from the resume point, even after a seek.
    func idleBudgetReachedLocked() -> Bool {
        config.idleReadAheadSegments > 0 && !firstMediaRequestSeen
            && producingSegment - lastRequestedSegmentLocked() >= config.idleReadAheadSegments
    }

    /// Wall time of the segment just closed against its media duration, with the
    /// cushion ahead of the playhead. The generation's first segment reports no
    /// time: it carries the input seek.
    func reportThroughput(segment n: Int, cushion: Int, activating: Bool = false) {
        let now = Date()
        let produced = now.timeIntervalSince(segmentClock)
        segmentClock = now
        let first = segmentsInGeneration == 0
        segmentsInGeneration += 1
        var sample: [String: Any] = [
            "token": token,
            "generation": generation,
            "segment": n,
            "segmentSeconds": segmentDurationSeconds(n),
            "cushion": cushion,
            "throttled": sleptOnCap,
            "activating": activating,
            "thermal": VideoTranscoder.thermalName(),
        ]
        if !(first && generation > 0) {
            sample["produceSeconds"] = produced
            sample["readSeconds"] = readSecondsInSegment
        }
        stateLock.lock()
        let fileSeconds = fileSecondsInSegment
        fileSecondsInSegment = 0
        stateLock.unlock()
        NSLog("[LocalRemuxer] segment %d took %.2fs for %.2fs (read %.2fs of %.1f MB, dolby vision %.2fs, audio %.2fs, subtitles %.2fs, mux %.2fs, flush %.2fs, file %.2fs off thread)%@",
              n, produced, segmentDurationSeconds(n), readSecondsInSegment, Double(bytesInSegment) / 1_000_000,
              doviSecondsInSegment, audioSecondsInSegment, subtitleSecondsInSegment, muxSecondsInSegment, flushSecondsInSegment, fileSeconds,
              sleptOnCap ? ", held" : activating ? ", first with a track brought up" : first ? ", after a restart" : "")
        bytesInSegment = 0
        readSecondsInSegment = 0
        doviSecondsInSegment = 0
        audioSecondsInSegment = 0
        subtitleSecondsInSegment = 0
        muxSecondsInSegment = 0
        flushSecondsInSegment = 0
        sleptOnCap = false
        guard let report = onThroughput else { return }
        if config.isLive {
            report(sample)
            return
        }
        // VOD preflight consumes the first sample as readiness. Preserve the
        // producer timing but deliver samples in publication order, off the reader.
        segmentWriter.async { [weak self, sample] in
            guard let self else { return }
            self.stateLock.lock()
            let ready = !self.failed && !self.cancelled &&
                self.renditions.contains { $0.prefix.isEmpty && $0.completed.contains(n) }
            self.stateLock.unlock()
            if ready { report(sample) }
        }
    }

    /// The subtitle tracks the master publishes: a live or self-described session's once its input has resolved.
    func publishedSubtitles(waitSeconds: Double) -> [RemuxSubtitle] {
        if config.isLive || config.describesInput {
            _ = waitUntil(deadline: waitSeconds) { [weak self] in
                guard let self else { return true }
                self.stateLock.lock()
                defer { self.stateLock.unlock() }
                return self.inputStreamsResolved || self.failed || self.cancelled
            }
        }
        return sessionSubtitles()
    }

    struct InputBitrates {
        let video: Int
        let total: Int

        init(_ input: UnsafeMutablePointer<AVFormatContext>, videoIn: Int32, config: RemuxConfig,
             programRate: Int = 0, programStreams: [Int32]? = nil) {
            let format = input.pointee
            let container = programRate > 0 ? programRate : Int(clamping: format.bit_rate)
            total = container > 0 ? container : config.sourceBandwidth
            guard videoIn >= 0, videoIn < format.nb_streams, let stream = format.streams[Int(videoIn)] else {
                video = 0
                return
            }
            let direct = InputProbe.streamBitrate(stream.pointee)
            if direct > 0 {
                video = direct
            } else if !config.videoRateEstimated && config.primaryVideoBandwidth > 0 {
                video = config.primaryVideoBandwidth
            } else if total > 0 {
                // A program's bitrate covers only its streams. A file's total covers every track.
                let indices = programRate > 0 ? programStreams : nil
                var remaining = total
                for index in indices ?? Array(0..<Int32(format.nb_streams)) where index != videoIn {
                    guard let other = format.streams[Int(index)] else { continue }
                    remaining -= InputProbe.streamBitrate(other.pointee)
                    if remaining <= 0 { break }
                }
                // For the same total, keep the estimate that accounts for more tracks.
                if total == config.sourceBandwidth && config.primaryVideoBandwidth > 0 {
                    remaining = min(remaining, config.primaryVideoBandwidth)
                }
                video = max(0, remaining)
            } else {
                video = config.primaryVideoBandwidth
            }
        }
    }

    /// The variant attributes of a self-described session, read where the muxers were built: the
    /// picture that leaves (an encode's size), the source's range unless an 8-bit encode flattens it.
    func describeInput(_ input: UnsafeMutablePointer<AVFormatContext>, videoIn: Int32, transcoder: VideoTranscoder?, output: Rendition?) -> InputDescription {
        var description = InputDescription()
        guard videoIn >= 0, let stream = input.pointee.streams[Int(videoIn)], let source = stream.pointee.codecpar else { return description }
        let written = output.flatMap { rendition in rendition.streamMap[videoIn].flatMap { rendition.ctx?.pointee.streams[Int($0)]?.pointee.codecpar } } ?? source
        description.width = Int(written.pointee.width)
        description.height = Int(written.pointee.height)
        let rate = av_guess_frame_rate(input, stream, nil)
        if rate.num > 0, rate.den > 0 { description.frameRate = Double(rate.num) / Double(rate.den) }
        let record = DolbyVisionConverter.configuration(source)
        let keepsRange = transcoder == nil || written.pointee.codec_id == AV_CODEC_ID_HEVC
        description.videoRange = keepsRange ? Self.videoRange(transfer: source.pointee.color_trc, dolbyVision: record) : "SDR"
        if transcoder == nil { description.supplementalCodecs = Self.dolbyVisionSupplementalCodecs(record) }
        return description
    }

    /// HLS VIDEO-RANGE from the stream's transfer; Dolby Vision is PQ unless its base layer is HLG.
    static func videoRange(transfer: AVColorTransferCharacteristic, dolbyVision: AVDOVIDecoderConfigurationRecord?) -> String {
        if transfer == AVCOL_TRC_ARIB_STD_B67 { return "HLG" }
        if transfer == AVCOL_TRC_SMPTE2084 { return "PQ" }
        guard let dolbyVision, dolbyVision.rpu_present_flag == 1 else { return "SDR" }
        return dolbyVision.dv_bl_signal_compatibility_id == 4 ? "HLG" : "PQ"
    }

    /// SUPPLEMENTAL-CODECS for a copied Dolby Vision source, "" otherwise: the rule of src/tags.ts.
    static func dolbyVisionSupplementalCodecs(_ record: AVDOVIDecoderConfigurationRecord?) -> String {
        guard let record, record.rpu_present_flag == 1 else { return "" }
        let level = String(format: "%02d", record.dv_level > 0 ? Int(record.dv_level) : 6)
        // A converted profile 7 leaves as 8.1 whatever compatibility id it carried.
        if record.dv_profile == 7 { return "dvh1.08.\(level)/db1p" }
        guard record.dv_profile == 8, record.el_present_flag == 0 else { return "" }
        switch record.dv_bl_signal_compatibility_id {
        case 1: return "dvh1.08.\(level)/db1p"
        case 4: return "dvh1.08.\(level)/db4h"
        default: return ""
        }
    }

    /// What the pipeline has pulled so far: alive, bytes, seconds blocked on the input, wall seconds.
    func progress() -> [String: Any] {
        stateLock.lock()
        defer { stateLock.unlock() }
        // Rungs a copy-only master never listed are no supplier AVPlayer can reach.
        let serverAvailable = !copyOnlyMaster && !adoptedStarts.isEmpty && config.tiers.indices.contains { !rungsUnavailable.contains($0) }
        let now = Date()
        return [
            "alive": !cancelled && !failed,
            "bytesRead": max(pulledBytes, liveHlsFeed?.segmentBytesRead ?? 0),
            "readSeconds": pulledReadSeconds,
            "elapsedSeconds": now.timeIntervalSince(startedAt),
            "readWindowSeconds": readWindowStartedAt.map { now.timeIntervalSince($0) } ?? 0,
            "sourceState": sourceState.rawValue,
            "recovering": recovering,
            "hasPlayableSupplier": !cancelled && !failed && (sourceReady || serverAvailable),
            "hasSdrVariant": sdrSelection != nil || sdrPipeline != nil,
            "sourceRetryAfterSeconds": sourceState == .retryWait ? max(0, sourceRetryAt.timeIntervalSinceNow) : 0,
            "bufferedSeconds": liveBufferedSecondsLocked(),
            "lowLatency": lowLatencyInput,
        ]
    }

    /// The input stream a configured track names. A sourced track is the nth stream of its type, held to
    /// the count and codec the server probed; a mismatch is refused, never re-guessed.
    func sourceStream(_ input: UnsafeMutablePointer<AVFormatContext>, index: Int, source: SourcePosition?, type: AVMediaType) -> (stream: Int32?, refusal: String) {
        let ofType = (0..<Int32(input.pointee.nb_streams)).filter { input.pointee.streams[Int($0)]?.pointee.codecpar.pointee.codec_type == type }
        guard let source else {
            return ofType.contains(where: { Int($0) == index }) ? (Int32(index), "") : (nil, "stream \(index) is not present in the input")
        }
        guard ofType.count == source.count else {
            return (nil, "stream \(index) expects \(source.count) of its type, the input has \(ofType.count)")
        }
        let stream = ofType[source.ordinal]
        let codec = input.pointee.streams[Int(stream)].map { String(cString: avcodec_get_name($0.pointee.codecpar.pointee.codec_id)) } ?? ""
        guard codec == source.codec else {
            return (nil, "stream \(index) expects \(source.codec) at position \(source.ordinal), the input has \(codec)")
        }
        return (stream, "")
    }

    /// Publish what the engine decided for every stream, once the renditions
    /// exist and before a single packet moves. Goes to the device console and,
    /// through `onPlan`, to JS, which is the only channel that reaches a
    /// physical Apple TV.
    ///
    /// Deliberately built from the live objects rather than from the same
    /// conditions restated: `action` is "copy" exactly when the rendition holds
    /// no transcoder, so the report cannot claim a copy the pipeline is not
    /// doing.
    ///
    /// Called again after every seek-restart, because `restart(at:)` rebuilds
    /// each rendition's transcoders from scratch and a rebuild could in
    /// principle open a different encoder than the first attempt did (the
    /// candidate ladder tries FLAC before AAC and takes whichever opens). A
    /// stale plan would be worse than no plan, since the suite asserts against
    /// it. Identical plans are dropped rather than re-emitted, so a normal seek
    /// costs nothing and a genuine change is impossible to miss.
    func reportPlan(
        input: UnsafeMutablePointer<AVFormatContext>,
        videoIn: Int32,
        audioIndices: [Int32],
        audioIdentity: [Int32: Int],
        renditions: [Rendition]
    ) {
        // Read the video transcoder off the renditions rather than taking it as
        // an argument: after a restart the caller's copy is the pre-seek object,
        // and reporting that would defeat the point of reporting at all.
        let videoTranscoder = renditions.first { $0.videoTranscoder != nil }?.videoTranscoder

        // An audio-only session has no video track to report. The key is left
        // out entirely rather than filled with a placeholder, so a reader can
        // tell "no video" from "video we failed to describe".
        var video: [String: Any] = ["streamIndex": Int(videoIn)]
        if videoIn >= 0, let stream = input.pointee.streams[Int(videoIn)] {
            video["source"] = EnginePlan.describe(stream.pointee.codecpar)
            if let dovi = EnginePlan.dolbyVision(stream.pointee.codecpar) { video["dolbyVision"] = dovi }
        }
        if let encoded = videoTranscoder?.encoderParameters {
            video["action"] = "encode"
            video["output"] = EnginePlan.describe(encoded)
        } else {
            video["action"] = "copy"
            // "dolbyVision" above describes the source, which is dual layer. Say what leaves.
            if renditions.contains(where: { $0.dolbyVision != nil }) {
                video["dolbyVisionOutput"] = "profile 8.1, RPU, single layer"
            }
        }

        var audio: [[String: Any]] = []
        for index in audioIndices {
            guard let stream = input.pointee.streams[Int(index)] else { continue }
            let rendition = renditions.first { $0.inputStreams.contains(index) }
            var entry: [String: Any] = [
                "streamIndex": Int(index),
                "rendition": (rendition?.prefix).flatMap { $0.isEmpty ? nil : $0 } ?? "primary",
                "source": EnginePlan.describe(stream.pointee.codecpar),
            ]
            if let transcoder = rendition?.transcoder, let encoded = transcoder.encoderParameters {
                entry["action"] = "encode"
                entry["encoder"] = transcoder.encoderName
                entry["output"] = EnginePlan.describe(encoded)
            } else {
                entry["action"] = "copy"
            }
            entry["active"] = rendition?.active ?? true
            audio.append(entry)
        }
        for (position, track) in config.audioTracks.enumerated() where track.usesServerAudio {
            var entry: [String: Any] = [
                "streamIndex": track.index,
                "identity": track.identity,
                "rendition": serverAudioPrefix(position),
                "action": "encode",
                "encoder": "server:aac",
                "output": ["codec": "aac", "channels": track.serverAudioChannels, "bitRate": 96_000],
            ]
            if let index = sourceStream(input, index: track.index, source: track.source, type: AVMEDIA_TYPE_AUDIO).stream,
               let stream = input.pointee.streams[Int(index)] {
                entry["source"] = EnginePlan.describe(stream.pointee.codecpar)
            }
            audio.append(entry)
        }
        if !config.isLive, !config.audioTracks.isEmpty {
            let positions = Dictionary(uniqueKeysWithValues: config.audioTracks.enumerated().map { ($0.element.index, $0.offset) })
            // A local entry reports the input stream it read; the track list is keyed by Index.
            let position = { (entry: [String: Any]) -> Int in
                let reported = entry["streamIndex"] as? Int ?? -1
                let identity = entry["identity"] == nil ? audioIdentity[Int32(reported)] ?? reported : reported
                return positions[identity] ?? Int.max
            }
            audio.sort { position($0) < position($1) }
        }

        // One line per stream, keyed on what the report actually claims, so an
        // unchanged plan after a seek is silent and a changed one is loud.
        let signature = ([videoIn >= 0 ? EnginePlan.summary(video) : "no video"] + audio.map { entry in
            "\(entry["streamIndex"] as? Int ?? -1):\(entry["encoder"] as? String ?? "-"):\(EnginePlan.summary(entry))"
        }).joined(separator: "|")
        if signature == lastPlanSignature { return }
        let isRevision = lastPlanSignature != nil
        lastPlanSignature = signature

        if isRevision {
            NSLog("[LocalRemuxer] plan CHANGED after restart, re-reporting")
        }
        if videoIn >= 0 {
            NSLog("[LocalRemuxer] plan video: %@", EnginePlan.summary(video))
            // Only a copy carries the RPU; an encode drops it and the source line says so.
            if let dovi = EnginePlan.dolbyVisionSummary(video["dolbyVision"] as? [String: Any]) {
                NSLog("[LocalRemuxer] plan Dolby Vision: %@, action %@", dovi, (video["action"] as? String) ?? "?")
            }
        } else {
            NSLog("[LocalRemuxer] plan: audio-only session, no video track")
        }
        for entry in audio {
            NSLog("[LocalRemuxer] plan audio %d: %@", entry["streamIndex"] as? Int ?? -1, EnginePlan.summary(entry))
        }

        var payload: [String: Any] = ["token": token, "audio": audio]
        if videoIn >= 0 { payload["video"] = video }
        stateLock.lock()
        let sdr = sdrSelection?.configuration
        let primaryCodecs = primarySelection?.configuration.codecs
        let rejections = sdrRejections
        stateLock.unlock()
        if let primaryCodecs { payload["primaryCodecs"] = primaryCodecs }
        if !rejections.isEmpty { payload["sdrRejections"] = rejections }
        if let sdr {
            payload["localSdr"] = ["codecs": sdr.codecs, "width": Int(sdr.width), "height": Int(sdr.height)]
        }
        onPlan?(payload)
    }

    func declineAdoption(_ reason: String) {
        NSLog("[LocalRemuxer] Slipstream: %@, staying on the fixed grid", reason)
        stateLock.lock()
        tierUnavailableReason = reason
        stateLock.unlock()
    }

    /// Fetch a rung's media playlist and parse its segment list (durations +
    /// verbatim URLs). nil = fetch/parse failed.
    func fetchTierSegments(_ urlString: String, timeout: Double = 8) -> [TierSegment]? {
        guard let url = URL(string: urlString) else { return nil }
        let request = URLRequest(url: url, timeoutInterval: timeout)
        let semaphore = DispatchSemaphore(value: 0)
        let resultLock = NSLock()
        var body: String? = nil
        let meter = TransferMeter()
        let task = URLSession.shared.dataTask(with: request) { data, response, error in
            resultLock.lock()
            if error == nil, let data, let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) {
                body = String(decoding: data, as: UTF8.self)
            }
            resultLock.unlock()
            semaphore.signal()
        }
        task.delegate = meter
        transfers.begin(task)
        task.resume()
        let timedOut = semaphore.wait(timeout: .now() + timeout) == .timedOut
        if timedOut { task.cancel() }
        transfers.end(task)
        resultLock.lock()
        let text = timedOut ? nil : body
        resultLock.unlock()
        guard let text, text.trimmingCharacters(in: .whitespacesAndNewlines).hasPrefix("#EXTM3U") else { return nil }
        // A playlist is written before it is sent, so its body moves at the wire's pace.
        if let transfer = meter.read() {
            notePlaylistTransfer(bytes: transfer.bytes, from: transfer.start, to: transfer.end)
        }
        var segments: [TierSegment] = []
        var pendingDuration: Double? = nil
        for raw in text.split(separator: "\n") {
            let line = raw.trimmingCharacters(in: .whitespaces)
            if line.hasPrefix("#EXTINF:") {
                pendingDuration = Double(line.dropFirst(8).split(separator: ",").first ?? "")
            } else if !line.hasPrefix("#"), !line.isEmpty, let duration = pendingDuration {
                segments.append(TierSegment(duration: duration, url: line))
                pendingDuration = nil
            }
        }
        guard !segments.isEmpty, segments.allSatisfy({ $0.duration.isFinite && $0.duration > 0 }) else { return nil }
        return segments
    }

    /// Slipstream: fetch the ladder's playlists and adopt the canonical rung's
    /// segment list as the session grid. Higher rungs are validated against it
    /// (same count = same source-keyframe grid, M1) and dropped on a mismatch.
    /// Soft failure: the session continues on the fixed grid with no ladder.
    func adoptTierGrid() {
        guard !config.tiers.isEmpty else { return }
        // Every exit below must mark the grid decided or awaitGrid stalls its
        // full deadline on the serving queue.
        defer {
            stateLock.lock()
            gridResolved = true
            stateLock.unlock()
        }
        // The tier variants are video-only and lean on the audio GROUP; a
        // config with no explicit track list can't build one (see
        // masterPlaylist), so the session stays on the fixed grid.
        guard !config.audioTracks.isEmpty || config.serverVideoOnly else {
            return declineAdoption("no explicit audio tracks")
        }
        let deadline = openedAt.addingTimeInterval(Self.masterBudgetSeconds)
        var canonicalRung = 0
        var adopted: [TierSegment]?
        var attempt = 0
        var failedRungs = Set<Int>()
        while adopted == nil && !isCancelled && !hasFailed && deadline.timeIntervalSinceNow > 0.1 {
            canonicalRung = attempt % config.tiers.count
            adopted = fetchTierSegments(config.tiers[canonicalRung].playlistUrl, timeout: min(8, deadline.timeIntervalSinceNow))
            if adopted == nil {
                recordSupplierFailure(.rung(canonicalRung), failure: .transport)
                failedRungs.insert(canonicalRung)
            } else if failedRungs.contains(canonicalRung) {
                // The rung answered on a later try: its opening segment must not wait out the backoff.
                recordSupplierSuccess(.rung(canonicalRung))
            }
            attempt += 1
            if adopted == nil { usleep(100_000) }
        }
        guard let canonical = adopted else {
            return declineAdoption("playlist fetch failed")
        }
        guard canonical.count > 1 else {
            return declineAdoption("playlist held \(canonical.count) segments")
        }
        var starts: [Double] = []
        var durations: [Double] = []
        var acc = 0.0
        for seg in canonical {
            starts.append(acc)
            durations.append(seg.duration)
            acc += seg.duration
        }
        stateLock.lock()
        guard !gridResolved, !cancelled, !failed else { return stateLock.unlock() }
        tierSegments = [canonicalRung: canonical]
        adoptedStarts = starts
        adoptedDurations = durations
        gridResolved = true
        stateLock.unlock()
        // The other rungs are adopted when AVPlayer asks for them (adoptRung): each playlist is 48 KB,
        // and on a 0.6 Mb/s link two of them are 1.3s the first video segment needs. A rung whose
        // playlist then fails answers 404, which AVPlayer steps over (measured: -12938 in its error
        // log, the next rung up played, no stall).
        NSLog("[LocalRemuxer] Slipstream: adopted the server grid, %d segments, %.1fs total, %d rungs offered", canonical.count, acc, config.tiers.count)
    }

    /// A rung's own playlist, fetched the first time anything asks for it and held to the adopted
    /// grid: the same segment count is the same source-keyframe grid (M1).
    func adoptRung(_ k: Int) -> Bool {
        guard k >= 0, k < config.tiers.count else { return false }
        return dedupedMaterialization("adopt-t\(k)") { () -> Bool? in
            stateLock.lock()
            let known = !(tierSegments[k]?.isEmpty ?? true)
            let retired = rungsUnavailable.contains(k)
            let durations = adoptedDurations
            stateLock.unlock()
            if known { return true }
            if retired || durations.isEmpty { return false }
            guard awaitSupplierRetry(.rung(k)) else { return false }
            // A fetch that failed is the link or the server having a moment, and is asked again
            // on the next request; only a playlist that arrived on another grid retires the rung.
            guard let segments = fetchTierSegments(config.tiers[k].playlistUrl) else {
                NSLog("[LocalRemuxer] Slipstream: rung %d playlist fetch failed", k)
                recordSupplierFailure(.rung(k), failure: .transport)
                return false
            }
            let fits = segments.count == durations.count && zip(segments, durations).allSatisfy { abs($0.0.duration - $0.1) <= 0.001 }
            if !fits { NSLog("[LocalRemuxer] Slipstream: rung %d grid mismatch (%d vs %d), retiring it", k, segments.count, durations.count) }
            stateLock.lock()
            if fits { tierSegments[k] = segments } else { rungsUnavailable.insert(k) }
            stateLock.unlock()
            if !fits { recordSupplierFailure(.rung(k), failure: .unsupported) }
            return fits
        } ?? false
    }

    func runPipeline() {
        // Startup breakdown. Nothing between startRemux resolving and the plan was
        // timed, and that window is 6-8s on the first session of a process.
        let tStart = CFAbsoluteTimeGetCurrent()
        func mark(_ stage: String) {
            let elapsed = CFAbsoluteTimeGetCurrent() - tStart
            publishInputBytes(force: true)
            NSLog("[LocalRemuxer] startup %@ +%.3fs", stage, elapsed)
            onStage?(["token": token, "stage": stage, "elapsed": elapsed])
        }

        // Slipstream grid adoption runs concurrent with the input open: on a
        // WAN server both are long round-trips and stacking them delays the
        // first frame. Playlist serving waits on awaitGrid, never on this
        // thread, and adoptTierGrid guards its state under stateLock.
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            self?.adoptTierGrid()
            self?.probeTier()
        }
        if !config.tiers.isEmpty {
            DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                self?.probeLink()
                self?.watchLinkWhileRidingTier()
            }
        }

        if config.serverVideoOnly {
            awaitGrid()
            guard !config.isLive, tierOffered, config.audioTracks.isEmpty || audioLoActive,
                  releaseSource(because: "server-video fallback", unusable: true) else {
                return fail("server-video fallback cannot serve the complete track catalogue")
            }
            mark("source_released")
            config.subtitles.filter(\.isSelected).forEach { requestSubtitleActivation($0) }
            return
        }
        let verdictLists = decideCopy()
        stateLock.lock()
        let refused = sourceProbeFailure != nil
        stateLock.unlock()
        if !verdictLists, releaseSource(because: refused ? "the source request failed" : "the link cannot carry the copy") {
            mark("source_released")
        }
        while !isCancelled && !hasFailed {
            stateLock.lock()
            let state = sourceState
            stateLock.unlock()
            if state == .unavailable { break }
            if state == .dormant || state == .retryWait {
                guard wakeSourceIfAffordable() else {
                    usleep(100_000)
                    continue
                }
                mark("source_warming")
            }
            runSourcePipeline(mark: mark)
            stateLock.lock()
            let retrying = sourceState == .retryWait || sourceState == .dormant
            stateLock.unlock()
            if !retrying { break }
        }
    }

    /// The options every open of the pipeline's input takes, the first and a live reopen alike.
    func inputOpenOptions(headers: [String: String], reconnects: Bool) -> OpaquePointer? {
        var openOpts: OpaquePointer? = nil
        av_dict_set(&openOpts, "reconnect", reconnects ? "1" : "0", 0)
        av_dict_set(&openOpts, "reconnect_streamed", reconnects ? "1" : "0", 0)
        av_dict_set(&openOpts, "reconnect_delay_max", "5", 0)
        // A silently wedged read (TCP stall with no RST) otherwise blocks
        // av_read_frame forever: the interrupt callback only fires on session
        // cancel, `failed` never gets set, and every segment request starves
        // out its 20s deadline with the producer looking alive. A bounded wait per I/O
        // operation turns the stall into an error the reconnect options above
        // can retry, or a clean fail() the player recovers from.
        av_dict_set(&openOpts, "rw_timeout", config.isLive ? "15000000" : fileSourceReadTimeoutMicros, 0)
        // Pinned, not inherited: FFmpeg's default flips to 1 at avformat 63 and
        // tvOS has no trust store to verify against until we ship a CA file.
        av_dict_set(&openOpts, "tls_verify", "0", 0)
        for (name, value) in headers {
            if name.caseInsensitiveCompare("User-Agent") == .orderedSame {
                av_dict_set(&openOpts, "user_agent", value, 0)
            } else {
                av_dict_set(&openOpts, "headers", "\(name): \(value)\r\n", AV_DICT_APPEND)
            }
        }
        // FAST channels serve segments from extension-less URLs (measured on amagi.tv);
        // the HLS demuxer refuses those unless told not to be picky.
        if config.isLive {
            av_dict_set(&openOpts, "extension_picky", "0", 0)
            av_dict_set(&openOpts, "seg_max_retry", "0", 0)
            av_dict_set(&openOpts, "live_start_index", "-6", 0)
        }
        return openOpts
    }

    /// Input stream signatures (type and codec) a reopened live input must repeat, in index order.
    static func streamLayout(_ ctx: UnsafeMutablePointer<AVFormatContext>, indices: [Int32]) -> [String] {
        indices.map { index in
            guard index < ctx.pointee.nb_streams, let par = ctx.pointee.streams[Int(index)]?.pointee.codecpar else { return "missing" }
            return "\(par.pointee.codec_type.rawValue):\(par.pointee.codec_id.rawValue)"
        }
    }

    func archiveReadSpanLocked() {
        if let from = readSpanFrom { readSpans.append((from: from, upTo: readSpanUpTo)) }
        readSpanFrom = nil
        readSpanUpTo = 0
    }

    /// A decoder opened now holds no cue of what was read before it: its spans start with the next packet. Caller holds stateLock.
    func startSubtitleSpansLocked(_ index: Int32) {
        archiveReadSpanLocked()
        subtitleSpanFloor[index] = readSpans.count
    }

    private func sourceIndexPeak(input: UnsafeMutablePointer<AVFormatContext>, streamIndex: Int32) -> Int? {
        sourceIndexPoints(input: input, streamIndex: streamIndex).flatMap { indexedPeak(points: $0.points, size: $0.size) }
    }

    /// The source's indexed byte positions against time, read before the loop (the read seeks the input).
    private func sourceIndexPoints(input: UnsafeMutablePointer<AVFormatContext>, streamIndex: Int32) -> (points: [SegmentBitrates.IndexPoint], size: Int64)? {
        guard let stream = input.pointee.streams[Int(streamIndex)],
              let io = input.pointee.pb, io.pointee.seekable & 1 != 0 else { return nil }
        let format = input.pointee.iformat.map { String(cString: $0.pointee.name) } ?? ""
        guard format.contains("matroska") || format.contains("webm") || format.split(separator: ",").contains("mov") else { return nil }
        if format.contains("matroska") || format.contains("webm") {
            let start = input.pointee.start_time == SWIFT_AV_NOPTS_VALUE ? 0 : input.pointee.start_time
            guard seekBackward(input, stream: -1, to: start) >= 0 else { return nil }
        }
        let count = avformat_index_get_entries_count(stream)
        guard count > 1, let first = avformat_index_get_entry(stream, 0) else { return nil }
        let timeBase = stream.pointee.time_base
        let microTb = AVRational(num: 1, den: SWIFT_AV_TIME_BASE)
        let origin = av_rescale_q(first.pointee.timestamp, timeBase, microTb)
        var points: [SegmentBitrates.IndexPoint] = []
        for index in 0..<count {
            guard let entry = avformat_index_get_entry(stream, index), entry.pointee.pos >= 0 else { return nil }
            if points.last?.position == entry.pointee.pos { continue }
            let us = av_rescale_q(entry.pointee.timestamp, timeBase, microTb)
            let seconds = Double(us - origin) / Double(SWIFT_AV_TIME_BASE)
            points.append(.init(seconds: seconds, position: entry.pointee.pos))
        }
        return (points, avio_size(io))
    }

    /// An index that stops more than a gap and a segment short of the runtime lists only what the
    /// probe read (Matroska without Cues), not every keyframe of the file.
    static func indexListsEveryKeyframe(_ entries: KeyframeIndex.Entries, durationSeconds: Double) -> Bool {
        guard entries.timestamps.count >= 2, durationSeconds.isFinite, durationSeconds > 0, let first = entries.timestamps.first else { return false }
        let seconds = entries.timestamps.map { Double($0 - first) * av_q2d(entries.timeBase) }
        let largestGap = zip(seconds.dropFirst(), seconds).map { $0 - $1 }.max() ?? 0
        guard let last = seconds.last, last < durationSeconds else { return false }
        return durationSeconds - last <= largestGap + Self.segmentDuration
    }

    /// The copy's keyframe grid, from the index and the opening keyframe's anchor (pipeline thread, before any cut).
    /// A playlist that already named a grid keeps it. A session with rungs lets their grid go and lists the copy
    /// alone from then on. True when the session is on the keyframe grid.
    func adoptKeyframeGrid(_ entries: KeyframeIndex.Entries, anchorUs: Int64,
                           indexPoints: (points: [SegmentBitrates.IndexPoint], size: Int64)?) -> Bool {
        let microTb = AVRational(num: 1, den: SWIFT_AV_TIME_BASE)
        let seconds = entries.timestamps.map { Double(av_rescale_q($0, entries.timeBase, microTb) - anchorUs) / Double(SWIFT_AV_TIME_BASE) }
        stateLock.lock()
        let published = gridPublished
        let picked = published ? nil : Self.keyframeGridStarts(keyframes: seconds, durationSeconds: durationSeconds)
        if let picked {
            if !config.tiers.isEmpty {
                adoptedStarts = []
                adoptedDurations = []
                tierSegments = [:]
                copyLatched = true
            }
            keyframeStarts = [0] + picked.dropFirst().map { seconds[$0] }
            keyframeSeekTimestamps = picked.map { entries.seekTimestamps[$0] }
            // The windows keep the seconds they cover on the fixed grid, so long segments read no further ahead.
            let mean = durationSeconds / Double(keyframeStarts.count)
            func rescaled(_ segments: Int) -> Int { max(1, Int((Double(segments) * Self.segmentDuration / mean).rounded(.up))) }
            aheadWindow = rescaled(aheadWindow)
            keepWindow = max(aheadWindow * 2, rescaled(keepWindow))
            seekAheadWindow = rescaled(Self.seekAheadSegments)
        }
        stateLock.unlock()
        let peak = indexPoints.flatMap { index in
            if let picked, entries.positions.count == seconds.count {
                let cuts = picked.enumerated().map { offset, i in
                    SegmentBitrates.IndexPoint(seconds: offset == 0 ? 0 : seconds[i], position: entries.positions[i])
                }
                if let peak = indexedPeak(points: cuts, size: index.size) { return peak }
            }
            return indexedPeak(points: index.points, size: index.size)
        }
        stateLock.lock()
        indexedSourcePeak = peak
        copyGridDecided = true
        let count = keyframeStarts.count
        stateLock.unlock()
        if picked != nil {
            let longest = (0..<count).map { segmentDurationSeconds($0) }.max() ?? 0
            NSLog("[LocalRemuxer] Keyframe grid: %d segments, longest %.2fs", count, longest)
        } else {
            NSLog("[LocalRemuxer] Keyframe grid not used (%@): fixed grid", published ? "a playlist named the grid first" : "too few keyframes")
        }
        return picked != nil
    }

    /// The peak segment bitrate on the session grid as it stands.
    private func indexedPeak(points: [SegmentBitrates.IndexPoint], size: Int64) -> Int? {
        var points = points
        let durations = (0..<segmentCount).map { segmentDurationSeconds($0) }
        let duration = durations.reduce(0, +)
        guard let last = points.last, last.seconds < duration, last.position < size else { return nil }
        guard duration - last.seconds <= Double(sessionTargetDuration()) * 1.5 else { return nil }
        points.append(.init(seconds: duration, position: size))
        return SegmentBitrates.indexedPeak(points: points, durations: durations, targetDuration: Double(sessionTargetDuration()))
    }

    private func runSourcePipeline(mark: (String) -> Void) {
        stateLock.lock()
        archiveReadSpanLocked()
        stateLock.unlock()
        let opaque = Unmanaged.passUnretained(self).toOpaque()

        // ---- Input: opened once; seeks reuse the same context ----
        EngineLog.configure()
        // A live input holds one of its provider's connections for the session; it goes back once the input closes.
        var lease: LiveConnectionBroker.Lease?
        // A file's ranged connections past its first, one lease each; they go back with the input.
        var rangedLeases: [LiveConnectionBroker.Lease] = []
        let originRead = SourceReadEvidence()
        var rangedServedBody = false
        // An open of the origin it may have admitted (openMayBeCounted): an origin that admits a read before its first byte still counts it.
        var askedUnrefused = false
        let originKey = config.liveOriginKey ?? LiveConnectionBroker.key(forURL: config.inputUrl)
        // A file read over ranged connections: remote, and not a playlist the demuxer reads itself.
        let rangedInput: URL? = config.isLive ? nil : URL(string: config.inputUrl).flatMap { remote in
            (remote.scheme == "http" || remote.scheme == "https") && !remote.path.hasSuffix(".m3u8") && !remote.path.hasSuffix(".mpd") ? remote : nil
        }
        var inputConnections = rangedInput == nil ? 1 : config.inputConnections > 0 ? config.inputConnections : ParallelRangeReader.defaultConnections
        if config.isLive || config.liveOriginKey != nil {
            let key = originKey
            let subject = config.isLive ? "live input" : "input"
            let yielded: () -> Void = { [weak self] in
                self?.fail(LiveConnectionBroker.shared.isHeld(key) ? LiveConnectionBroker.heldMessage : "\(subject) yielded its connection to a higher-priority read")
            }
            let broker = LiveConnectionBroker.shared
            let slot: LiveConnectionBroker.Lease?
            if let token = config.liveRelayToken {
                slot = broker.attachRelay(token, key: key, priority: config.livePriority, onRevoke: yielded)
            } else {
                slot = broker.acquire(key: key, priority: config.livePriority, timeout: 10, onRevoke: yielded)
            }
            guard let held = slot else {
                if LiveConnectionBroker.shared.isHeld(key) { return fail(LiveConnectionBroker.heldMessage) }
                return fail(config.isLive ? "no connection left on the live origin" : "no connection left on the origin")
            }
            lease = held
            // Every further connection is one the provider counts: taken only where its budget has room, never from another read.
            while rangedLeases.count < inputConnections - 1,
                  let further = LiveConnectionBroker.shared.tryAcquire(key: key, priority: config.livePriority, onRevoke: yielded) {
                rangedLeases.append(further)
            }
            inputConnections = 1 + rangedLeases.count
            stateLock.lock()
            inputLease = held
            stateLock.unlock()
            mark("lease")
        }
        defer {
            stateLock.lock()
            inputLease = nil
            inputIsFallback = false
            stateLock.unlock()
            rangedLeases.forEach { $0.release() }
            // A rejected open (or only a served fallback) leaves no origin connection behind to count.
            lease?.release(counted: originRead.served || rangedServedBody || askedUnrefused)
        }
        var inputCtx: UnsafeMutablePointer<AVFormatContext>?
        var ret: Int32 = 0
        var attempt = 0
        var firstRefusalAt: Date?
        var inputUrl = config.inputUrl
        var inputHeaders = config.httpHeaders

        // A remote VOD source reads through a few ranged connections at once when the
        // server honours Range (Jellyfin Static answers 206): aggregate bandwidth where
        // a link caps each connection. Any refusal falls back to the single-connection
        // path below unchanged.
        var parallelBox: Unmanaged<RangeReaderBox>? = nil
        var parallelAvio: UnsafeMutablePointer<AVIOContext>? = nil
        // The interrupt callback's condition: custom IO has no other way to end a blocked probe or read.
        let readerCancelled: () -> Bool = { [weak self] in self.map { $0.isCancelled || $0.hasFailed } ?? true }
        // One connection reads through the reader too: read by FFmpeg's own HTTP, a one-connection origin
        // served two bodies at once (measured); the reader holds no more requests than its count.
        func openRanged(connections: Int) {
            guard let remote = rangedInput,
                  let reader = ParallelRangeReader.open(url: remote, headers: config.httpHeaders, connections: connections, isCancelled: readerCancelled) else { return }
            let ctx = avformat_alloc_context()
            let bufferSize = 1 << 16
            let buffer = av_malloc(bufferSize)
            let box = Unmanaged.passRetained(RangeReaderBox(reader, session: self))
            let avio = buffer.flatMap { raw in
                avio_alloc_context(raw.assumingMemoryBound(to: UInt8.self), Int32(bufferSize), 0, box.toOpaque(), rangeReadPacket, nil, rangeSeek)
            }
            if let ctx, let avio {
                ctx.pointee.pb = avio
                ctx.pointee.flags |= SWIFT_AVFMT_FLAG_CUSTOM_IO
                ctx.pointee.interrupt_callback = AVIOInterruptCB(callback: Self.interruptCallback, opaque: opaque)
                var opening: UnsafeMutablePointer<AVFormatContext>? = ctx
                openingInput = ctx
                ret = avformat_open_input(&opening, config.inputUrl, nil, nil)
                if ret >= 0 {
                    inputCtx = opening
                    parallelBox = box
                    parallelAvio = avio
                    NSLog("[LocalRemuxer] Input reads over %d ranged connections", reader.connections)
                } else {
                    // A failed open frees the context but never a CUSTOM_IO pb.
                    openingInput = nil
                    var freeingIO: UnsafeMutablePointer<AVIOContext>? = avio
                    av_free(avio.pointee.buffer)
                    avio_context_free(&freeingIO)
                    box.release()
                    reader.close()
                    rangedServedBody = rangedServedBody || reader.servedBody
                    NSLog("[LocalRemuxer] Parallel input open failed (%@), using one connection", averr(ret))
                }
            } else {
                if let buffer { av_free(buffer) }
                avformat_free_context(ctx)
                box.release()
                reader.close()
                rangedServedBody = rangedServedBody || reader.servedBody
            }
        }
        openRanged(connections: inputConnections)

        if parallelBox == nil {
        // Unused reservations are no recent close; only a body the origin served can still count there.
        rangedLeases.forEach { $0.release(counted: rangedServedBody) }
        rangedLeases = []
        let probeOrigin = config.isLive && config.probeOrigin
        let trimmedSource = trimmedLiveSource(config.inputUrl, headers: config.httpHeaders, probeOrigin: probeOrigin)
        if hasFailed { return }
        if trimmedSource != nil { originRead.ignoredPrefix = loopbackBase }
        while true {
            inputCtx = avformat_alloc_context()
            guard inputCtx != nil else { return fail("avformat_alloc_context") }
            if lease != nil, inputUrl == config.inputUrl { originRead.install(on: inputCtx!) }
            inputCtx!.pointee.interrupt_callback = AVIOInterruptCB(callback: Self.interruptCallback, opaque: opaque)
            stateLock.lock()
            pulledBase = pulledBytes
            stateLock.unlock()
            openingInput = inputCtx

            var openOpts = inputOpenOptions(headers: inputHeaders, reconnects: lease.map { !LiveConnectionBroker.shared.sharesUnknownOrigin($0) } ?? true)
            // An origin refusing its segments answers in milliseconds while the open sits on it (measured:
            // CBC held a session 49s). The check runs beside the open, so a live origin costs no startup.
            // A trimmed master already checks the selected path alongside its DRM read.
            if probeOrigin && attempt == 0 && inputUrl == config.inputUrl && heldTrimmedSource() == nil {
                let probedUrl = config.inputUrl
                let headers = config.httpHeaders
                DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                    let stopped = { [weak self] in self?.isCancelled ?? true }
                    guard let refusal = EndpointProbe.hlsOriginRefusal(probedUrl, headers: headers, timeout: 5, cancelled: stopped) else { return }
                    self?.fail(refusal)
                }
            }
            ret = avformat_open_input(&inputCtx, inputUrl == config.inputUrl ? trimmedSource ?? inputUrl : inputUrl, nil, &openOpts)
            av_dict_free(&openOpts)
            if inputUrl == config.inputUrl, Self.openMayBeCounted(ret) { askedUnrefused = true }
            // A failed open freed the context itself.
            if ret < 0 { openingInput = nil }
            // Only a read on a provider's budget retries its open: a live input, or a file that names its provider.
            if ret >= 0 || lease == nil || isCancelled || hasFailed { break }
            // A refusal by the origin while this device holds other connections to it: the reads below this one
            // yield, and a 4xx shows its limit unless a read on the origin just closed (it is still counting that
            // one, so no number). Four tries, then one a second while the origin is within its close window.
            var retry = false
            if Self.httpOpenErrors.contains(ret), inputUrl == config.inputUrl, let held = lease {
                if firstRefusalAt == nil { firstRefusalAt = Date() }
                let closing = LiveConnectionBroker.shared.recentlyClosed(key: originKey, within: 15)
                let room = LiveConnectionBroker.shared.noteRefusal(of: held, learn: Self.limitErrors.contains(ret) && !closing)
                retry = attempt < 4 ? room || closing : closing && Date().timeIntervalSince(firstRefusalAt!) < 15
            }
            // The refusal can end this read itself: a preview left no slot spare beside it.
            if hasFailed { break }
            if retry {
                Thread.sleep(forTimeInterval: attempt < 4 ? 0.5 * pow(2, Double(attempt)) : 1)
                attempt += 1
                // A file goes back to the reader on the one connection its lease covers.
                openRanged(connections: 1)
                if parallelBox != nil { break }
                continue
            }
            if let fallback = config.fallbackInputUrl, !fallback.isEmpty, inputUrl != fallback {
                NSLog("[LocalRemuxer] Live input unopenable (%@), reading it through the server", averr(ret))
                inputUrl = fallback
                inputHeaders = [:]
                attempt = 0
                stateLock.lock()
                inputIsFallback = true
                stateLock.unlock()
                continue
            }
            break
        }
        }
        guard ret >= 0, let opened = inputCtx else {
            return failStartup("open_input: \(averr(ret))", retryable: !Self.isPermanentInputError(ret))
        }
        // A live input is replaced in place when it is lost (reopenLiveInput); nothing to close while the next one opens.
        var input = opened
        var inputOpen = true
        mark("open_input")
        // The origin admitted this read; the server's copy says nothing of the origin's room.
        if let held = lease, inputUrl == config.inputUrl { LiveConnectionBroker.shared.noteOpened(held) }
        defer {
            openingInput = nil
            var closing: UnsafeMutablePointer<AVFormatContext>? = inputOpen ? input : nil
            if closing != nil { avformat_close_input(&closing) }
            // CUSTOM_IO: the pb and its reader are ours to free, after the demuxer is gone.
            if let avio = parallelAvio {
                av_free(avio.pointee.buffer)
                var freeing: UnsafeMutablePointer<AVIOContext>? = avio
                avio_context_free(&freeing)
            }
            if let box = parallelBox {
                let reader = box.takeUnretainedValue().reader
                reader.close()
                rangedServedBody = rangedServedBody || reader.servedBody
                box.release()
            }
        }

        let inputFormat = input.pointee.iformat.map { String(cString: $0.pointee.name) } ?? ""
        let playlistInput = inputFormat == "hls" || inputFormat == "dash"
        let lowLatency = config.isLive && config.liveLowLatency && Self.continuousLiveInput(format: inputFormat)
        if lowLatency {
            stateLock.lock()
            lowLatencyInput = true
            stateLock.unlock()
            LowLatencyPlayerAsset.register(token: token)
        }
        if let bound = liveProbeBound(format: inputFormat, isLive: config.isLive) {
            input.pointee.max_analyze_duration = bound
        }
        ret = probeStreamInfo(input)
        guard ret >= 0 else { return failStartup("find_stream_info: \(averr(ret))", retryable: !Self.isPermanentInputError(ret)) }
        mark("find_stream_info")
        // The grid is cut from the length, so a file left to describe itself names it before anything reads the grid.
        if config.describesInput, !config.isLive, config.durationSeconds <= 0, containerDurationSeconds <= 0 {
            let seconds = input.pointee.duration == SWIFT_AV_NOPTS_VALUE ? 0 : Double(input.pointee.duration) / Double(SWIFT_AV_TIME_BASE)
            guard seconds > 0 else { return failStartup("the input reports no duration") }
            containerDurationSeconds = seconds
        }

        // Audio-only sources run this same pipeline with no video track at all,
        // so a music file AVPlayer cannot open (Vorbis in Ogg, APE, TTA) is
        // rewrapped here instead of being handed to the server. Everything
        // downstream that assumed a video stream is guarded on `hasVideo`.
        // Off-thread: the probe costs 11.1s on an iPhone (measured), all of it in
        // VTDecompressionSessionCreate, and it decides nothing.
        DispatchQueue.global(qos: .utility).async { VideoTranscoder.logDecodeSupport() }
        mark("vt_decode_probe")

        var videoIn = av_find_best_stream(input, AVMEDIA_TYPE_VIDEO, -1, -1, nil, 0)
        // Live: a manifest exposes every variant as a program tagged with its bandwidth;
        // carry the top one and confine audio discovery to it.
        var carriedProgram: UnsafeMutablePointer<AVProgram>? = nil
        var programRate = 0
        if config.isLive, videoIn >= 0 {
            var bestBitrate: Int64 = -1
            for p in 0..<Int(input.pointee.nb_programs) {
                guard let program = input.pointee.programs[p],
                      let tag = av_dict_get(program.pointee.metadata, "variant_bitrate", nil, 0),
                      let bitrate = Int64(String(cString: tag.pointee.value)), bitrate > bestBitrate else { continue }
                for s in 0..<Int(program.pointee.nb_stream_indexes) {
                    let index = Int32(program.pointee.stream_index[s])
                    guard input.pointee.streams[Int(index)]?.pointee.codecpar.pointee.codec_type == AVMEDIA_TYPE_VIDEO else { continue }
                    bestBitrate = bitrate
                    videoIn = index
                    carriedProgram = program
                    break
                }
            }
            if carriedProgram == nil { carriedProgram = av_find_program_from_stream(input, nil, videoIn) }
            if bestBitrate > 0 {
                programRate = Int(clamping: bestBitrate)
                NSLog("[LocalRemuxer] live variant: %lld bps of %d program(s)", bestBitrate, input.pointee.nb_programs)
            }
        }
        let hasVideo = videoIn >= 0
        if !config.isLive, hasVideo, let map = ByteTimeMap.forInput(input) {
            stateLock.lock()
            if byteMap == nil { byteMap = map }
            frameGrabber?.byteMap = byteMap
            iframeGrabber?.byteMap = byteMap
            stateLock.unlock()
        }

        // Packets read before the loop, which replays them in order: the late-audio read and the ADTS setup
        // read keep every packet they scanned, the parameter-set read adds the opening keyframe, and a seek drops them.
        var queuedPackets: [UnsafeMutablePointer<AVPacket>] = []
        func dropQueuedPackets() {
            for packet in queuedPackets {
                var freeing: UnsafeMutablePointer<AVPacket>? = packet
                av_packet_free(&freeing)
            }
            queuedPackets = []
        }
        defer { dropQueuedPackets() }

        // A bounded live TS probe ends before an audio stream whose first packet is muxed late, and an audio
        // stream with no rate or layout is left out below: read on for it instead of opening a silent channel.
        if hasVideo, liveProbeBound(format: inputFormat, isLive: config.isLive) != nil {
            let carried = carriedProgram.map { program in
                (0..<Int(program.pointee.nb_stream_indexes)).map { Int32(program.pointee.stream_index[$0]) }
            } ?? Array(0..<Int32(input.pointee.nb_streams))
            let audio: [(index: Int32, described: Bool)] = carried.compactMap { index in
                guard let par = input.pointee.streams[Int(index)]?.pointee.codecpar, par.pointee.codec_type == AVMEDIA_TYPE_AUDIO else { return nil }
                return (index, par.pointee.sample_rate > 0 && par.pointee.ch_layout.nb_channels > 0)
            }
            let undescribed = LiveLateAudio.streamsToReadOn(audio)
            if !undescribed.isEmpty {
                let read = LiveLateAudio.readOn(input, for: undescribed, videoIn: videoIn) { queuedPackets.append($0) }
                NSLog("[LocalRemuxer] live audio read on past the probe: %d packet(s), %.2f s of video, described %@, still undescribed %@",
                      read.packets, read.videoSeconds, read.described.map(String.init).joined(separator: ","),
                      undescribed.filter { !read.described.contains($0) }.map(String.init).joined(separator: ","))
            }
        }

        // Resolve the audio tracks to carry, in the order the playlist will
        // advertise them. Several tracks: each becomes an audio-only rendition
        // ("a0", "a1", …) and the variant is video-only; see masterPlaylist()
        // for why (picker labels). A lone track is muxed with the video.
        let streamCount = Int32(input.pointee.nb_streams)
        let localAudioTracks = config.audioTracks.filter { !$0.usesServerAudio }
        // Input stream to the configured track's Index, which names it everywhere outside the demuxer.
        var audioIdentity: [Int32: Int] = [:]
        var audioIndices: [Int32] = []
        for track in localAudioTracks {
            let found = sourceStream(input, index: track.index, source: track.source, type: AVMEDIA_TYPE_AUDIO)
            guard let stream = found.stream else {
                if config.isLive { continue }
                return failStartup("configured audio \(found.refusal)")
            }
            audioIdentity[stream] = track.index
            audioIndices.append(stream)
        }
        // Live tracks are configured with the server's Index -1 and match no stream; the demuxer's best audio stands in.
        if audioIndices.isEmpty && (config.audioTracks.isEmpty || config.isLive) {
            let best = av_find_best_stream(input, AVMEDIA_TYPE_AUDIO, -1, videoIn, nil, 0)
            if best >= 0 { audioIndices = [best] }
        }
        guard hasVideo || !audioIndices.isEmpty else { return failStartup("no video or audio stream") }
        var subtitleTracks = config.subtitles
        let candidates: [Int32] = carriedProgram.map { program in
            (0..<Int(program.pointee.nb_stream_indexes)).map { Int32(program.pointee.stream_index[$0]) }
        } ?? Array(0..<streamCount)
        // Live: carry every audio stream the demuxer sees. The server's probe of a channel can
        // list fewer tracks than the stream carries (measured: one of two AAC tracks). A file left
        // to describe itself with no track list carries them the same way.
        var discoveredOpeningAudio: Int32? = nil
        if hasVideo, config.isLive || (config.describesInput && config.audioTracks.isEmpty) {
            audioIndices = audioIndices.filter { candidates.contains($0) }
            for i in candidates where !audioIndices.contains(i) {
                guard let par = input.pointee.streams[Int(i)]?.pointee.codecpar, par.pointee.codec_type == AVMEDIA_TYPE_AUDIO else { continue }
                // A PID the PMT declares but that carried no packet in the probe (a silent audio
                // description track, measured on BBC One) has no rate or layout to build a transcoder from.
                guard par.pointee.sample_rate > 0, par.pointee.ch_layout.nb_channels > 0 else {
                    NSLog("[LocalRemuxer] live audio stream %d carries no parameters yet, left out", i)
                    continue
                }
                audioIndices.append(i)
            }
            if audioIndices.isEmpty {
                let best = av_find_best_stream(input, AVMEDIA_TYPE_AUDIO, -1, videoIn, nil, 0)
                if best >= 0 { audioIndices = [best] }
            }
            // The master's default: the rendition a trimmed master marked DEFAULT=YES.
            let defaults = audioIndices.filter { (input.pointee.streams[Int($0)]?.pointee.disposition ?? 0) & AV_DISPOSITION_DEFAULT != 0 }
            var opening: Int32? = config.isLive && defaults.count == 1 ? defaults.first : audioIndices.first
            // An input opened with no trimmed master (raw TS) makes the asked language the default itself, never a described track.
            let wanted = LiveVariantPicker.baseLanguage(config.liveAudioLanguage)
            if config.isLive, !wanted.isEmpty, heldTrimmedSource() == nil, let asked = audioIndices.first(where: { index in
                guard let stream = input.pointee.streams[Int(index)],
                      stream.pointee.disposition & (AV_DISPOSITION_VISUAL_IMPAIRED | AV_DISPOSITION_HEARING_IMPAIRED) == 0 else { return false }
                let tag = av_dict_get(stream.pointee.metadata, "language", nil, 0).map { String(cString: $0.pointee.value) } ?? ""
                return LiveVariantPicker.baseLanguage(tag) == wanted
            }) {
                opening = asked
            }
            if config.isLive { audioIndices = candidates.filter { audioIndices.contains($0) } + audioIndices.filter { !candidates.contains($0) } }
            discoveredOpeningAudio = opening
            let tracks: [RemuxAudioTrack] = audioIndices.enumerated().map { position, index in
                if var known = config.audioTracks.first(where: { $0.index == Int(index) }) {
                    known.isDefault = index == opening
                    return known
                }
                let metadata = input.pointee.streams[Int(index)]?.pointee.metadata
                let language = av_dict_get(metadata, "language", nil, 0).map { String(cString: $0.pointee.value) } ?? ""
                let title = av_dict_get(metadata, "title", nil, 0).map { String(cString: $0.pointee.value) } ?? ""
                let name = !title.isEmpty ? title : !language.isEmpty ? language : TrackName.fallback(position + 1)
                var track = RemuxAudioTrack(index: Int(index), name: name, language: language, serverAudioUrl: "")
                if let stream = input.pointee.streams[Int(index)] { track.bandwidth = InputProbe.streamBitrate(stream.pointee) }
                track.isDefault = index == opening
                return track
            }
            stateLock.lock()
            inputAudioTracks = tracks
            stateLock.unlock()
        }
        // A channel has no server probe: its image tracks come off the stream, its text tracks from the renditions the engine reads.
        let discoversFileSubtitles = config.describesInput && !config.isLive && config.subtitles.isEmpty
        if hasVideo, config.isLive || discoversFileSubtitles {
            var found: [RemuxSubtitle] = candidates.compactMap { index in
                guard let stream = input.pointee.streams[Int(index)], let par = stream.pointee.codecpar,
                      par.pointee.codec_type == AVMEDIA_TYPE_SUBTITLE else { return nil }
                let isImage = ImageSubtitleDecoder.handles(par.pointee.codec_id)
                guard isImage || (discoversFileSubtitles && avcodec_find_decoder(par.pointee.codec_id) != nil) else { return nil }
                if let known = config.subtitles.first(where: { $0.isImage && $0.index == Int(index) }) { return known }
                let language = av_dict_get(stream.pointee.metadata, "language", nil, 0).map { String(cString: $0.pointee.value) } ?? ""
                let title = av_dict_get(stream.pointee.metadata, "title", nil, 0).map { String(cString: $0.pointee.value) } ?? ""
                var track = RemuxSubtitle(index: Int(index), name: !title.isEmpty ? title : language, language: language, vttUrl: "", localVtt: "",
                                          isDefault: stream.pointee.disposition & AV_DISPOSITION_DEFAULT != 0, isForced: stream.pointee.disposition & AV_DISPOSITION_FORCED != 0,
                                          isImage: isImage, isEngineText: !isImage)
                track.isHearingImpaired = discoversFileSubtitles && stream.pointee.disposition & AV_DISPOSITION_HEARING_IMPAIRED != 0
                return track
            }
            stateLock.lock()
            let fromOrigin = !inputIsFallback
            stateLock.unlock()
            if config.isLive, fromOrigin { found += liveTextTracks() }
            // Names are the picker's only handle on a track, so each is unique.
            let names = found.map { $0.name }
            for position in found.indices where names[position].isEmpty || names.filter({ $0 == names[position] }).count > 1 {
                let track = found[position]
                let name = track.name.isEmpty ? TrackName.fallback(position + 1) : "\(track.name) (\(position + 1))"
                var renamed = RemuxSubtitle(index: track.index, name: name, language: track.language, vttUrl: "", localVtt: "",
                                            isDefault: track.isDefault, isForced: track.isForced, isImage: track.isImage, isEngineText: track.isEngineText)
                renamed.isHearingImpaired = track.isHearingImpaired
                found[position] = renamed
            }
            subtitleTracks = found
            stateLock.lock()
            inputSubtitles = found
            stateLock.unlock()
        }
        // With no video there is no variant for alternates to hang off, so an
        // audio-only session carries one track. Multi-track audio-only files
        // are a theoretical shape, not one a music library produces.
        let openingAudioStream = discoveredOpeningAudio ?? config.audioTracks.first(where: \.isDefault).flatMap { track in audioIndices.first { audioIdentity[$0] == track.index } } ?? audioIndices.first
        if !hasVideo && audioIndices.count > 1, let openingAudioStream { audioIndices = [openingAudioStream] }
        // The video track decides where the item ends, whichever stream runs longer. Off the
        // container's per-track lengths: the grid ends at the last frame, audio past it is not
        // written, and a track that stops before it is carried on with silence (padSilence).
        // Source seconds; nil where the container records no per-track length.
        var pictureSourceEnd: Double? = nil
        var audioSourceEnds: [Int32: Double] = [:]
        if !config.isLive, hasVideo, let video = input.pointee.streams[Int(videoIn)],
           let picture = Self.trackEndSeconds(video, format: inputFormat) {
            pictureSourceEnd = picture
            for index in audioIndices {
                guard let stream = input.pointee.streams[Int(index)], let end = Self.trackEndSeconds(stream, format: inputFormat),
                      end < picture - Self.trackEndSlack else { continue }
                audioSourceEnds[index] = end
            }
            let start = video.pointee.start_time == SWIFT_AV_NOPTS_VALUE ? 0 : Double(video.pointee.start_time) * av_q2d(video.pointee.time_base)
            stateLock.lock()
            let declared = durationSeconds
            let length = picture - start
            if config.tiers.isEmpty, !gridPublished, length < declared - Self.trackEndSlack, declared - length <= Self.pictureEndReach {
                pictureEndSeconds = length
                NSLog("[LocalRemuxer] picture ends at %.3fs, %.3fs short of the runtime: the grid ends there", length, declared - length)
            }
            stateLock.unlock()
        }
        let speechReader: SpeechLevelReader? = config.isLive || !hasVideo ? nil : openingAudioStream.flatMap { index in
            input.pointee.streams[Int(index)].flatMap { SpeechLevelReader(stream: $0, index: index, into: speechLevels) }
        }
        // Every stream but the video, the audio and the image subtitles is discarded; the engine reads live text tracks itself.
        let liveCarried: [Int32] = config.isLive
            ? Array(Set(audioIndices + (hasVideo ? [videoIn] : []) + subtitleTracks.filter { $0.isImage }.map { Int32($0.index) })).sorted() : []
        if config.isLive {
            for i in 0..<streamCount {
                input.pointee.streams[Int(i)]?.pointee.discard = liveCarried.contains(i) ? AVDISCARD_DEFAULT : AVDISCARD_ALL
            }
        }

        // Image subtitle tracks (PGS, DVD/VobSub, DVB, XSUB): one decoder each,
        // fed from the read loop below. The packets are demuxed either way (the
        // loop drops any stream no rendition claims), so this adds decode and
        // PNG encoding but not a single extra byte off the network. Their canvas
        // falls back to the video's dimensions, since most files leave it unset
        // in codecpar and only the decoder learns the real one.
        let videoParams = hasVideo ? input.pointee.streams[Int(videoIn)]?.pointee.codecpar : nil
        let fallbackWidth = Int(videoParams?.pointee.width ?? 0)
        let fallbackHeight = Int(videoParams?.pointee.height ?? 0)
        // Input stream to the subtitle's Index: the decoders are keyed by Index, which the routes ask by.
        var subtitleIdentity: [Int32: Int32] = [:]
        // Tracks the file listed that no decoder opens: left out of the master, where a configured one fails the session.
        var undecodableSubtitles: Set<Int> = []
        // A file the player can seek prepares only the tracks it will show: the file's default and
        // forced ones and the viewer's choice. The rest get a decoder when picked, on a restart.
        let picksSubtitles = !config.isLive && !config.describesInput
        func decodedAtStart(_ sub: RemuxSubtitle) -> Bool { !picksSubtitles || sub.isDefault || sub.isForced || sub.isSelected }

        /// Opens the decoder of one in-file track. At start a configured track with no decoder fails
        /// the session, as a misconfigured one does; a pick that opens none is left without.
        func openSubtitleDecoder(_ sub: RemuxSubtitle, stream: UnsafeMutablePointer<AVStream>, atStart: Bool) -> Bool {
            let index = Int32(sub.index)
            if sub.isImage {
                guard let decoder = ImageSubtitleDecoder(stream: stream, fallbackWidth: fallbackWidth, fallbackHeight: fallbackHeight,
                                                         dir: dir, reportedIndex: index, namePrefix: "pgs\(sub.index)", changes: imageSubtitleChanges) else {
                    if discoversFileSubtitles { undecodableSubtitles.insert(sub.index) }
                    else if atStart { failStartup("image subtitle \(sub.index) has no decoder") }
                    return false
                }
                stateLock.lock()
                imageSubtitles[index] = decoder
                startSubtitleSpansLocked(index)
                stateLock.unlock()
            } else {
                guard let decoder = TextSubtitleDecoder(stream: stream) else {
                    if discoversFileSubtitles { undecodableSubtitles.insert(sub.index) }
                    else if atStart { failStartup("text subtitle \(sub.index) has no decoder") }
                    return false
                }
                stateLock.lock()
                textSubtitles[index] = decoder
                startSubtitleSpansLocked(index)
                stateLock.unlock()
            }
            return true
        }

        for sub in subtitleTracks where sub.isImage || sub.isEngineText {
            let index = Int32(sub.index)
            if config.isLive, sub.isEngineText {
                stateLock.lock()
                if textSubtitles[index] == nil { textSubtitles[index] = TextSubtitleDecoder(liveStreamIndex: index) }
                stateLock.unlock()
                continue
            }
            let found = sub.isExternal ? (stream: Int32?.none, refusal: "") : sourceStream(input, index: sub.index, source: sub.source, type: AVMEDIA_TYPE_SUBTITLE)
            if let stream = found.stream { subtitleIdentity[stream] = index }
            stateLock.lock()
            let existingImage = imageSubtitles[index]
            let existingText = textSubtitles[index]
            stateLock.unlock()
            if let existingImage {
                existingImage.flush(demuxedUpTo: demuxedUpTo)
                continue
            }
            if let existingText {
                existingText.flush()
                continue
            }
            if sub.isExternal, !sub.serverTrackUrl.isEmpty { continue }
            if sub.isExternal {
                guard !sub.serverSupUrl.isEmpty else { return failStartup("external image subtitle \(sub.index) has no producer") }
                startServerImageSubtitles(only: sub.index)
                continue
            }
            guard let streamIndex = found.stream, let stream = input.pointee.streams[Int(streamIndex)] else {
                return failStartup("configured \(sub.isImage ? "image" : "text") subtitle \(found.refusal)")
            }
            guard decodedAtStart(sub) else { continue }
            if !openSubtitleDecoder(sub, stream: stream, atStart: true), !discoversFileSubtitles { return }
        }
        if config.isLive {
            for decoder in imageSubtitles.values { decoder.beginLiveGeneration() }
            followLiveSubtitles(subtitleTracks.filter { $0.isEngineText }, headers: inputHeaders)
        }
        stateLock.lock()
        subtitleDecodersBuilt = true
        if !undecodableSubtitles.isEmpty { inputSubtitles = inputSubtitles?.filter { !undecodableSubtitles.contains($0.index) } }
        let decoding = (imageSubtitles.count, textSubtitles.count)
        stateLock.unlock()
        let inFile = subtitleTracks.filter { ($0.isImage || $0.isEngineText) && !$0.isExternal }.count
        if inFile > 0 {
            NSLog("[LocalRemuxer] decoding %d image and %d text subtitle track(s) of %d in the file; the rest on a pick", decoding.0, decoding.1, inFile)
        }
        mark("image_subtitle_decoders")

        /// The tracks picked while they had no decoder get one, on the pipeline thread. Pipeline
        /// thread only: it writes the decoder maps beside the read loop that feeds them.
        func openPickedSubtitleDecoders(_ picked: Set<Int>) {
            for index in picked {
                guard let sub = subtitleTracks.first(where: { $0.index == index && !$0.isExternal && ($0.isImage || $0.isEngineText) }),
                      let streamIndex = subtitleIdentity.first(where: { $0.value == Int32(index) })?.key,
                      let stream = input.pointee.streams[Int(streamIndex)] else { continue }
                stateLock.lock()
                let has = imageSubtitles[Int32(index)] != nil || textSubtitles[Int32(index)] != nil
                stateLock.unlock()
                if has { continue }
                if openSubtitleDecoder(sub, stream: stream, atStart: false) {
                    NSLog("[LocalRemuxer] subtitle track %d picked, decoding from the restart", index)
                } else {
                    NSLog("[LocalRemuxer] subtitle track %d picked, but no decoder opens for it", index)
                }
            }
        }
        // Whatever ends this read (a retry, the source let go or lost, a stop), the set on screen ends with it.
        defer { closeImageSubtitlesAtReadPoint() }

        // Audio AVPlayer can't decode (AC3, DTS, TrueHD, Opus, Vorbis) is
        // re-encoded on the way through, losslessly where the encoder allows;
        // AAC, ALAC and well-formed FLAC copy untouched. Video is always copied.
        // Transcoders are built before the muxers, which describe the output
        // track from the encoder.
        func makeTranscoder(for streamIndex: Int32) -> AudioTranscoder?? {
            guard let audioStream = input.pointee.streams[Int(streamIndex)] else { return .some(nil) }
            // ADTS AAC the parser gave no setup for cannot be copied: movenc refuses its first frame.
            let bareAdts = audioStream.pointee.codecpar.pointee.codec_id == AV_CODEC_ID_AAC
                && audioStream.pointee.codecpar.pointee.extradata_size == 0 && adtsConfigs[streamIndex] == nil
            guard bareAdts || AudioTranscoder.needsTranscode(stream: audioStream) else { return .some(nil) }
            guard let transcoder = AudioTranscoder(inputStream: audioStream) else {
                return nil // unrecoverable
            }
            return .some(transcoder)
        }

        var adtsHeaderSetups: [Int32: UInt16] = [:]

        /// The ADTS AAC inputs the demuxer gave no setup for.
        func bareAdtsStreams() -> [Int32] {
            audioIndices.filter { index in
                guard let par = input.pointee.streams[Int(index)]?.pointee.codecpar else { return false }
                return par.pointee.codec_id == AV_CODEC_ID_AAC && par.pointee.extradata_size == 0
            }
        }

        /// Feeds each stream's opening ADTS frames to Apple's parser until it has the setup, queueing every
        /// packet. A stream still without one after 8 frames, or 256 packets in all, is left to the transcoder.
        func readAdtsConfigs(_ streams: [Int32]) {
            var readers: [Int32: AdtsConfigReader] = [:]
            for index in streams {
                if let reader = AdtsConfigReader() { readers[index] = reader }
            }
            var scanned = 0
            while !readers.isEmpty, scanned < 256 {
                let pkt: UnsafeMutablePointer<AVPacket>
                if scanned < queuedPackets.count {
                    pkt = queuedPackets[scanned]
                } else {
                    guard let fresh = av_packet_alloc() else { break }
                    guard av_read_frame(input, fresh) >= 0 else {
                        var freeing: UnsafeMutablePointer<AVPacket>? = fresh
                        av_packet_free(&freeing)
                        break
                    }
                    queuedPackets.append(fresh)
                    pkt = fresh
                }
                scanned += 1
                let index = pkt.pointee.stream_index
                guard let reader = readers[index], let data = pkt.pointee.data else { continue }
                if let config = reader.feed(data, count: Int(pkt.pointee.size)) {
                    adtsConfigs[index] = config
                    adtsHeaderSetups[index] = Self.adtsHeaderSetup(pkt)
                    NSLog("[LocalRemuxer] ADTS stream %d: %@ setup read from %d frame(s), core %d Hz %d ch",
                          index, config.codecs, reader.framesFed, config.coreSampleRate, config.coreChannels)
                    readers[index] = nil
                } else if reader.framesFed >= 8 {
                    NSLog("[LocalRemuxer] ADTS stream %d: no setup after %d frames", index, reader.framesFed)
                    readers[index] = nil
                }
            }
            if !readers.isEmpty { NSLog("[LocalRemuxer] ADTS setup read ended after %d packets with %d stream(s) unread", scanned, readers.count) }
        }

        /// Reads to the first keyframe carrying parameter sets, lifts them (and missing dimensions) onto
        /// the stream, and queues that keyframe for the read loop. Queued packets are scanned first; the
        /// packets read past them are dropped, scanned for embedded captions.
        func readToOpeningParameterSets(videoStream: UnsafeMutablePointer<AVStream>) {
            let hevc = videoStream.pointee.codecpar.pointee.codec_id == AV_CODEC_ID_HEVC
            var bareKeyframes = 0
            var scanned = 0
            while true {
                let pkt: UnsafeMutablePointer<AVPacket>
                let fromQueue = scanned < queuedPackets.count
                if fromQueue {
                    pkt = queuedPackets[scanned]
                } else {
                    guard let fresh = av_packet_alloc() else { break }
                    guard av_read_frame(input, fresh) >= 0 else {
                        var freeing: UnsafeMutablePointer<AVPacket>? = fresh
                        av_packet_free(&freeing)
                        break
                    }
                    pkt = fresh
                }
                scanned += 1
                let isKeyframe = pkt.pointee.stream_index == videoIn && pkt.pointee.flags & SWIFT_AV_PKT_FLAG_KEY != 0
                // An open-GOP recovery point is flagged a keyframe yet carries no parameter sets
                // (only IDRs do), so the session opens on the first keyframe that has them.
                let sets = isKeyframe ? TierRewrapper.annexBParameterSets(pkt, hevc: hevc) : nil
                let opensOnKeyframe = sets != nil
                if isKeyframe, !opensOnKeyframe { bareKeyframes += 1 }
                if pkt.pointee.stream_index == videoIn, TierRewrapper.annexBHasA53Captions(pkt, hevc: hevc) {
                    stateLock.lock()
                    embeddedCaptions = true
                    stateLock.unlock()
                }
                if let sets, let buf = av_mallocz(sets.count + SWIFT_AV_INPUT_BUFFER_PADDING_SIZE) {
                    sets.withUnsafeBytes { raw in buf.copyMemory(from: raw.baseAddress!, byteCount: sets.count) }
                    videoStream.pointee.codecpar.pointee.extradata = buf.assumingMemoryBound(to: UInt8.self)
                    videoStream.pointee.codecpar.pointee.extradata_size = Int32(sets.count)
                    NSLog("[LocalRemuxer] Parameter sets lifted from the opening keyframe (%d bytes, %d keyframes without them skipped)", sets.count, bareKeyframes)
                }
                // Stream info that opened far from a keyframe holds no dimensions either, and the
                // muxer refuses a video track without them; the parser reads them off the SPS.
                if opensOnKeyframe,
                   videoStream.pointee.codecpar.pointee.width <= 0 || videoStream.pointee.codecpar.pointee.height <= 0,
                   let parser = av_parser_init(Int32(videoStream.pointee.codecpar.pointee.codec_id.rawValue)),
                   let codec = avcodec_find_decoder(videoStream.pointee.codecpar.pointee.codec_id),
                   let codecCtx = avcodec_alloc_context3(codec) {
                    var parsed: UnsafeMutablePointer<UInt8>? = nil
                    var parsedSize: Int32 = 0
                    _ = av_parser_parse2(parser, codecCtx, &parsed, &parsedSize, pkt.pointee.data, pkt.pointee.size, SWIFT_AV_NOPTS_VALUE, SWIFT_AV_NOPTS_VALUE, -1)
                    if parser.pointee.width > 0, parser.pointee.height > 0 {
                        videoStream.pointee.codecpar.pointee.width = parser.pointee.width
                        videoStream.pointee.codecpar.pointee.height = parser.pointee.height
                        NSLog("[LocalRemuxer] Dimensions read from the opening keyframe: %dx%d", parser.pointee.width, parser.pointee.height)
                    }
                    var freeing: UnsafeMutablePointer<AVCodecContext>? = codecCtx
                    avcodec_free_context(&freeing)
                    av_parser_close(parser)
                }
                // The packet parser can answer nothing on a torn join; the lifted SPS itself
                // names the frame, and a dimensionless video track dies at write_header.
                if opensOnKeyframe,
                   videoStream.pointee.codecpar.pointee.width <= 0 || videoStream.pointee.codecpar.pointee.height <= 0,
                   let dims = H264ParameterSets.dimensions(videoStream.pointee.codecpar) {
                    videoStream.pointee.codecpar.pointee.width = dims.width
                    videoStream.pointee.codecpar.pointee.height = dims.height
                    NSLog("[LocalRemuxer] Dimensions read from the lifted SPS: %dx%d", dims.width, dims.height)
                }
                if opensOnKeyframe {
                    if !fromQueue { queuedPackets.append(pkt) }
                    break
                }
                if !fromQueue {
                    var freeing: UnsafeMutablePointer<AVPacket>? = pkt
                    av_packet_free(&freeing)
                }
            }
            mark("parameter_sets")
        }

        /// Puts a keyframe's own parameter sets and picture size on its stream. True when they differ from the stream's.
        func adoptParameterSets(of pkt: UnsafeMutablePointer<AVPacket>, on videoStream: UnsafeMutablePointer<AVStream>) -> Bool {
            guard let par = videoStream.pointee.codecpar,
                  par.pointee.codec_id == AV_CODEC_ID_H264 || par.pointee.codec_id == AV_CODEC_ID_HEVC,
                  let sets = TierRewrapper.annexBParameterSets(pkt, hevc: par.pointee.codec_id == AV_CODEC_ID_HEVC) else { return false }
            let held = par.pointee.extradata.map { Data(bytes: $0, count: Int(par.pointee.extradata_size)) } ?? Data()
            guard sets != held, let buf = av_mallocz(sets.count + SWIFT_AV_INPUT_BUFFER_PADDING_SIZE) else { return false }
            sets.withUnsafeBytes { raw in buf.copyMemory(from: raw.baseAddress!, byteCount: sets.count) }
            av_free(par.pointee.extradata)
            par.pointee.extradata = buf.assumingMemoryBound(to: UInt8.self)
            par.pointee.extradata_size = Int32(sets.count)
            let before = (par.pointee.width, par.pointee.height)
            var sized = false
            if let parser = av_parser_init(Int32(par.pointee.codec_id.rawValue)) {
                if let codecCtx = avcodec_alloc_context3(avcodec_find_decoder(par.pointee.codec_id)) {
                    parser.pointee.flags |= PARSER_FLAG_COMPLETE_FRAMES
                    var parsed: UnsafeMutablePointer<UInt8>? = nil
                    var parsedSize: Int32 = 0
                    _ = av_parser_parse2(parser, codecCtx, &parsed, &parsedSize, pkt.pointee.data, pkt.pointee.size, SWIFT_AV_NOPTS_VALUE, SWIFT_AV_NOPTS_VALUE, -1)
                    if parser.pointee.width > 0, parser.pointee.height > 0 {
                        (par.pointee.width, par.pointee.height) = (parser.pointee.width, parser.pointee.height)
                        sized = true
                    }
                    var freeing: UnsafeMutablePointer<AVCodecContext>? = codecCtx
                    avcodec_free_context(&freeing)
                }
                av_parser_close(parser)
            }
            if !sized, let dims = H264ParameterSets.dimensions(par) {
                (par.pointee.width, par.pointee.height) = (dims.width, dims.height)
            }
            NSLog("[LocalRemuxer] Parameter sets taken from the keyframe that opens the generation (%d bytes, were %d; %dx%d, was %dx%d)",
                  sets.count, held.count, par.pointee.width, par.pointee.height, before.0, before.1)
            return true
        }

        adtsConfigs = [:]
        readAdtsConfigs(bareAdtsStreams())

        // A live TS answers neither field_order nor extradata at the probe, so an
        // interlaced H.264 copy would reach AVPlayer woven. Read to the opening
        // keyframe first: its SPS picks the lane, and the keyframe replays below.
        if config.isLive, hasVideo, let videoStream = input.pointee.streams[Int(videoIn)],
           videoStream.pointee.codecpar.pointee.codec_id == AV_CODEC_ID_H264,
           videoStream.pointee.codecpar.pointee.extradata_size == 0,
           videoStream.pointee.codecpar.pointee.field_order == AV_FIELD_UNKNOWN {
            readToOpeningParameterSets(videoStream: videoStream)
        }

        // Video AVPlayer cannot decode is re-encoded to H.264 through
        // VideoToolbox; H.264/HEVC (and hardware-gated AV1) keep copying.
        // Built before the muxers, which describe the output track from the
        // encoder. A nil here (interlaced, wrong pixel format, no encoder)
        // fails the session cleanly and the player falls back to the server.
        let rates = InputBitrates(input, videoIn: videoIn, config: config, programRate: programRate, programStreams: candidates)
        var primary: (encoder: VideoTranscoder, selection: VideoTranscoder.RateSelection)?
        if hasVideo, let videoStream = input.pointee.streams[Int(videoIn)] {
            let videoCodecId = videoStream.pointee.codecpar.pointee.codec_id
            if VideoTranscoder.needsTranscode(stream: videoStream) {
                guard let selected = resolvedPrimary(input: input, videoIn: videoIn, videoRate: rates.video) else {
                    return failStartup("no transcode path for video codec \(videoCodecId.rawValue)")
                }
                NSLog("[LocalRemuxer] Transcoding video stream %d via VideoToolbox", videoIn)
                primary = selected
            }
            mark("video_decode_probe")
        }

        let primaryVideoTranscoder = primary?.encoder
        let selectedVideo = primary?.selection
        func expectedPrimary(_ rendition: Rendition) -> VideoCodecDeclaration.Configuration? {
            rendition.videoTranscoder == nil ? nil : selectedVideo?.configuration
        }

        // Dual-layer Dolby Vision decodes nowhere on Apple hardware, so a copied profile 7
        // reaches the panel as plain HDR10. Converting its RPUs to single-layer 8.1 is what
        // makes the Dolby Vision path engage, and it costs what a stream copy costs.
        //
        // The playlist is written from Jellyfin's metadata before this runs and already claims
        // 8.1 for such a source, so a profile 7 the converter cannot take fails the session to
        // the server rather than serving a stream that contradicts its own manifest.
        var primaryDolbyVision: DolbyVisionConverter? = nil
        if hasVideo, primaryVideoTranscoder == nil, let stream = input.pointee.streams[Int(videoIn)],
           let record = DolbyVisionConverter.configuration(stream.pointee.codecpar),
           record.dv_profile == 7, record.rpu_present_flag == 1 {
            guard let converter = DolbyVisionConverter(inputStream: stream) else {
                return failStartup("Dolby Vision profile 7 source is not length-prefixed HEVC")
            }
            NSLog("[LocalRemuxer] Dolby Vision profile 7 on stream %d: converting RPUs to 8.1", videoIn)
            primaryDolbyVision = converter
        }

        // A copy cuts on the keyframes its source indexes: Apple's authoring spec 7.4 has every video segment
        // open on one. Its grid waits for the opening keyframe, which fixes the timeline. With rungs, only when the
        // link carried the copy at open (decideCopy): the rungs cut on equal marks and 8.22 needs one grid, so the
        // session then lists the copy alone.
        stateLock.lock()
        let copyListed = copyVerdict == .listed
        stateLock.unlock()
        let keyframeCopy = !config.isLive && hasVideo && primaryVideoTranscoder == nil && (config.tiers.isEmpty || copyListed)
        var gridKeyframes: KeyframeIndex.Entries?
        var gridIndexPoints: (points: [SegmentBitrates.IndexPoint], size: Int64)?
        if !config.isLive, hasVideo, primaryVideoTranscoder == nil {
            awaitGrid()
            if keyframeCopy {
                gridIndexPoints = sourceIndexPoints(input: input, streamIndex: videoIn)
            } else {
                let peak = sourceIndexPeak(input: input, streamIndex: videoIn)
                stateLock.lock()
                indexedSourcePeak = peak
                stateLock.unlock()
            }
        }
        if !config.isLive, hasVideo {
            let entries = KeyframeIndex.entries(input: input, streamIndex: videoIn)
            let keyframes = entries.flatMap(KeyframeIndex.thinned)
            if keyframeCopy, let entries, Self.indexListsEveryKeyframe(entries, durationSeconds: durationSeconds) { gridKeyframes = entries }
            let par = input.pointee.streams[Int(videoIn)]?.pointee.codecpar
            // The rendition's grabber is one more read of the input: named only while the provider's budget has room for it.
            let spare = config.liveOriginKey.map { LiveConnectionBroker.shared.hasSpare(for: $0) } ?? true
            let encodes = spare ? par.flatMap { Self.iframeEncodes(par: $0, playbackTranscodes: primaryVideoTranscoder != nil) } : nil
            let box = FrameGrabber.iframeMaxSize
            let size = par.map { encodes == true
                ? VideoTranscoder.fittedSize(width: $0.pointee.width, height: $0.pointee.height, maxWidth: box.width, maxHeight: box.height)
                : ($0.pointee.width, $0.pointee.height) }
            stateLock.lock()
            if keyframeIndex == nil { keyframeIndex = keyframes }
            iframeTranscodes = encodes
            videoSegmentsOpenOnIdr = primaryVideoTranscoder != nil
            iframeSize = size
            iframeFileSize = input.pointee.pb.map { avio_size($0) } ?? 0
            stateLock.unlock()
        }
        var detectedRate = 0.0
        if hasVideo, config.frameRate <= 0 || config.describesInput, let stream = input.pointee.streams[Int(videoIn)] {
            let rate = av_guess_frame_rate(input, stream, nil)
            if rate.num > 0, rate.den > 0 { detectedRate = av_q2d(rate) }
        }
        var localSDR: VideoTranscoder.SDRSelection?
        if hasVideo, !config.isLive, !config.serverVideoOnly,
           primaryVideoTranscoder == nil || primaryVideoTranscoder?.encoderParameters?.pointee.codec_id == AV_CODEC_ID_HEVC,
           let stream = input.pointee.streams[Int(videoIn)], VideoTranscoder.matchesSupportedHdrInput(stream: stream) {
            let dv = DolbyVisionConverter.configuration(stream.pointee.codecpar)
            if dv?.dv_profile != 5 && dv?.dv_bl_signal_compatibility_id != 0 {
                let params = stream.pointee.codecpar.pointee
                let rate = detectedRate > 0 ? detectedRate : config.frameRate
                let wanted = VideoTranscoder.SDRSettings(width: params.width, height: params.height,
                                                         frameRate: rate, sourceVideoRate: rates.video)
                localSDR = resolvedSdr(wanted, input: input, videoIn: videoIn)
            }
        }
        stateLock.lock()
        if detectedRate > 0 { detectedFrameRate = detectedRate }
        inputBitrates = rates
        primarySelection = selectedVideo
        sdrSelection = localSDR
        stateLock.unlock()
        if gridKeyframes == nil {
            if let index = gridIndexPoints {
                let peak = indexedPeak(points: index.points, size: index.size)
                stateLock.lock()
                indexedSourcePeak = peak
                stateLock.unlock()
            }
            stateLock.lock()
            copyGridDecided = true
            stateLock.unlock()
        }

        var builtRenditions: [Rendition] = []
        // Slipstream sessions always de-mux audio into its own rendition group
        // (see masterPlaylist): variant switches must never touch audio. Keyed on the
        // configured ladder, not the adopted one: adoption can finish after this line runs.
        // Share audio even for a single track. Switching picture must leave its clock untouched.
        let splitAudio = localSDR != nil || audioIndices.count > 1 || config.audioTracks.count > 1 || !config.tiers.isEmpty || config.audioTracks.contains(where: { $0.usesServerAudio })
        if hasVideo && splitAudio {
            builtRenditions.append(Rendition(prefix: "", inputStreams: [videoIn], transcoder: nil, videoTranscoder: primaryVideoTranscoder,
                                             dolbyVision: primaryDolbyVision))
        }
        stateLock.lock()
        let openingAudioPosition = RemuxAudioTrack.openingPosition(inputAudioTracks ?? config.audioTracks)
        let openingAudio = openingAudioPrefixLocked()
        stateLock.unlock()
        for (discoveredPosition, audioIndex) in audioIndices.enumerated() {
            let position = config.isLive ? discoveredPosition : config.audioTracks.firstIndex(where: { $0.index == audioIdentity[audioIndex] }) ?? discoveredPosition
            guard let transcoder = makeTranscoder(for: audioIndex) else {
                return failStartup("no transcode path for audio stream \(audioIndex)")
            }
            if hasVideo && splitAudio {
                let rendition = Rendition(prefix: audioPrefix(position), inputStreams: [audioIndex], transcoder: transcoder, videoTranscoder: nil)
                // The playing track and every copied one are fed from the start: a copy costs a mux
                // only, and a Dolby copy's header exists only once it has a packet. A converted
                // track other than the playing one waits for a pick or the ramp.
                rendition.active = !picksSubtitles || position == openingAudioPosition || transcoder == nil
                builtRenditions.append(rendition)
            } else {
                // The audio-only case lands here too, with the video index left
                // out of the stream list entirely.
                let streams = hasVideo ? [videoIn, audioIndex] : [audioIndex]
                builtRenditions.append(Rendition(prefix: "", inputStreams: streams, transcoder: transcoder, videoTranscoder: primaryVideoTranscoder,
                                                 dolbyVision: primaryDolbyVision))
            }
        }
        if builtRenditions.isEmpty {
            // Video with no audio at all.
            builtRenditions = [Rendition(prefix: "", inputStreams: [videoIn], transcoder: nil, videoTranscoder: primaryVideoTranscoder,
                                         dolbyVision: primaryDolbyVision)]
        }

        stateLock.lock()
        let goneAlready = cancelled
        for rendition in builtRenditions {
            if let previous = renditions.first(where: { $0.prefix == rendition.prefix }) {
                rendition.completed = previous.completed
                rendition.writing = previous.writing
                rendition.prunedWhileWriting = previous.prunedWhileWriting
                rendition.empty = previous.empty
                rendition.standIns = previous.standIns
                rendition.active = previous.active
            }
            if pendingAudioActivations.contains(rendition.prefix) { rendition.active = true }
        }
        pendingAudioActivations = []
        renditions = builtRenditions
        producingSegment = 0
        reachedEnd = false
        stateLock.unlock()
        defer { builtRenditions.forEach { $0.freeMuxer() } }
        // stop() deletes the segment directory, so a session torn down during the
        // open has nowhere to write and must not try.
        if goneAlready { return }

        mark("renditions_built")
        reportPlan(input: input, videoIn: videoIn, audioIndices: audioIndices, audioIdentity: audioIdentity, renditions: builtRenditions)

        let microTb = AVRational(num: 1, den: SWIFT_AV_TIME_BASE)

        var packet = av_packet_alloc()
        defer { av_packet_free(&packet) }
        guard let pkt = packet else { return fail("av_packet_alloc") }

        // Annex-B H.264/HEVC from a TS demux arrives with no extradata (this build has no
        // extract_extradata bsf), and movenc reads codecpar once, when the muxer is built.
        // The parameter sets ride a keyframe: read up to the first that carries them, lift them
        // onto the input stream, and replay that keyframe as the loop's first packet.
        if hasVideo, let videoStream = input.pointee.streams[Int(videoIn)],
           videoStream.pointee.codecpar.pointee.extradata_size == 0,
           videoStream.pointee.codecpar.pointee.codec_id == AV_CODEC_ID_H264 || videoStream.pointee.codecpar.pointee.codec_id == AV_CODEC_ID_HEVC,
           builtRenditions.contains(where: { $0.videoTranscoder == nil && $0.inputStreams.contains(videoIn) }) {
            readToOpeningParameterSets(videoStream: videoStream)
            // The early scan can end on a read error before any SPS arrived, leaving the lane
            // decided blind. A copy the late lift now proves interlaced must not ship woven:
            // fail the session, and the recovery reopen decides again with the SPS in hand.
            if config.isLive, let par = videoStream.pointee.codecpar, par.pointee.codec_id == AV_CODEC_ID_H264,
               H264ParameterSets.codedInterlaced(par) == true {
                return failStartup("interlaced H.264 surfaced after a blind lane pick; reopening to transcode")
            }
        }

        stateLock.lock()
        if embeddedCaptions { NSLog("[LocalRemuxer] CEA-608/708 captions in the opening video packets, declared in the master") }
        stateLock.unlock()

        for rendition in builtRenditions {
            guard buildMuxer(for: rendition, input: input, expectedVideo: expectedPrimary(rendition)) else { return }
        }
        let description = config.describesInput
            ? describeInput(input, videoIn: videoIn, transcoder: primaryVideoTranscoder, output: builtRenditions.first { $0.streamMap[videoIn] != nil })
            : nil
        stateLock.lock()
        if let description { inputDescription = description }
        readWindowStartedAt = Date()
        pulledReadSeconds = 0
        sourceReady = true
        sourceState = .ready
        inputStreamsResolved = true
        stateLock.unlock()
        segmentClock = Date()

        var currentSegment = 0
        // Only a length-prefixed HEVC copy can use the decoder configured by the
        // primary MP4 init directly. Other inputs still go through the muxed file.
        let canFeedSDR = localSDR != nil && primaryVideoTranscoder == nil && input.pointee.streams[Int(videoIn)].map {
            $0.pointee.codecpar.pointee.codec_id == AV_CODEC_ID_HEVC && RandomAccessPacket.lengthSize($0.pointee.codecpar) != nil
        } == true
        var offeredSDR = false
        var directVideo = false
        var primaryGap = false
        var packetInput: SDRPacketInput?
        defer { packetInput?.close(committed: false) }
        // Every generation, including the first, opens on a video keyframe.
        // Starting mid-GOP would feed the muxer leading B-frames whose DTS runs
        // behind the anchor and can arrive out of order, which it rejects.
        var awaitingKeyframe = true
        // Timeline anchor, in AV_TIME_BASE units: `outputPts = inputPts - anchor`.
        // Fixed ONCE, by the first keyframe generation 0 muxes, and reused
        // unchanged by every seek-restart, so output time equals source media
        // time for the whole session.
        //
        // This used to be re-derived per generation as `keyframe - segment*6`,
        // which relabelled whatever keyframe a seek landed on as if it sat
        // exactly on the requested segment boundary. Since the seek runs
        // BACKWARD, that keyframe is at or before the boundary, so the entire
        // media timeline shifted later by the gap (up to a full GOP). Audio and
        // video shifted together and stayed in sync with each other, but the
        // WebVTT rendition carries absolute source times and is never rebased,
        // so subtitles ran ahead of the picture by that gap after every seek,
        // and the reported position stopped matching the content on screen.
        //
        // Deliberately not the container's `start_time`, which need not line up
        // with the first packet and produced negative, non-monotonic DTS on
        // files with B-frames.
        var sessionAnchorUs: Int64? = nil
        var timelineAnchorUs: Int64 = 0
        /// A copy without rungs anchors on its opening keyframe's decode time: how far its presentation follows.
        var openingLeadUs: Int64 = 0
        /// The session cuts on its source's keyframes; their index and packet times may differ by this much.
        var onKeyframeGrid = false
        let keyframeGridTolerance = 0.25
        /// A restart that seeked an MPEG-TS input by byte estimate: its target (source seconds) and tries.
        var byteSeek: (target: Double, tries: Int)?
        /// The last restart's index seek target in source time, nil after a byte seek.
        var indexSeekTargetUs: Int64?
        /// An index seek that landed short reads for a keyframe the index did not list: the target, the source
        /// time the read gives up at, the last keyframe seen at or before the target, and whether the next one opens.
        var keyframeScan: (targetUs: Int64, untilUs: Int64, lastUs: Int64?, opensNext: Bool)?
        /// The generation opened on a keyframe that read found.
        var scanOpened = false

        // Segment this generation was restarted for. The generation opens on
        // the keyframe at or before it, which can belong to an earlier segment.
        var generationRequestSegment = 0
        // The generation's opening segment when its keyframe sits past that
        // segment's nominal start, so the segment is short at the head and must
        // not be published; -1 when the opening segment is whole.
        var partialOpenSegment = -1
        // Openings that landed past each segment's start: the next restart for it seeks earlier.
        var partialOpens: [Int: Int] = [:]
        // The requested segment opened past its start and is withheld: restart for it at once.
        var lateOpenRestart: Int?

        // Live: the timing stream's last source PTS (splice detection) and keyframe
        // (interval measurement), where output time resumes after a splice, and the
        // open segment's start in output seconds (the cut boundary is relative to it).
        var lastTimingPtsUs: Int64? = nil
        var lastKeyframeUs: Int64? = nil
        // Highest feed discontinuity boundary (output microseconds) already rolled, so each is rolled once.
        var liveFeedRolledThroughUs: Int64 = 0
        // The same for the feed's holes. One ends on a keyframe, give or take the renditions' segment starts.
        var liveHolesRolledThroughUs: Int64 = 0
        // Where each audio stream written in this generation ends, source microseconds, and whether one was written across a hole.
        var liveAudioEndsUs: [Int32: Int64] = [:]
        var liveAudioHole = false
        // A generation rolled at a feed discontinuity opens on other content: its setup is read off the keyframe that opens it.
        var adoptsSetupAtOpen = false
        let hlsFeed = liveFeed()
        var liveResumeUs: Int64 = 0
        var lastOutputEndUs: Int64 = 0
        /// The longest ordinary live read so far, capped at 10s: the watchdog's measure of this feed's pace.
        var longestLiveRead: Double = 0
        /// Reopens in a row, each within 60s of the last, and when the last one landed: the wait before the next.
        var liveReopenRun = 0
        var lastLiveReopenAt: Date?
        /// After a reopen, the source time already carried: the reopened input's keyframes up to it are skipped.
        var liveCarriedThroughUs: Int64?
        /// The longest live segment cut so far: a timing step past it is a hole in the source, spliced.
        var longestLiveCut = 0.0
        /// The largest timing step carried inside the open live segment.
        var liveCutStepUs: Int64 = 0
        var segmentOpenSeconds = 0.0
        // VOD: where this generation's opening keyframe sits, and the furthest the picture has been
        // read, output seconds. Silence for a track that has ended starts and stops between them.
        var generationOpenSeconds = 0.0
        var pictureReadEnd = 0.0

        let writeOrder = Self.segmentWriteOrder(builtRenditions, openingAudio: openingAudio)
        let splitVOD = !config.isLive && hasVideo && splitAudio
        let audioTracks = splitVOD ? writeOrder.filter { !$0.prefix.isEmpty } : []
        let timingTracks = splitVOD ? writeOrder.filter { $0.prefix.isEmpty } : writeOrder

        func flushRenditions(_ targets: [Rendition], at n: Int) {
            var finished: [(rendition: Rendition, data: Data, bytes: Int)] = []
            for rendition in targets {
                guard let ctx = rendition.ctx, let avio = rendition.avio else { continue }
                // Nothing was written for a segment the rendition already holds, landed or landing; its file stays.
                stateLock.lock()
                let onDisk = rendition.completed.contains(n) || rendition.writing.contains(n)
                stateLock.unlock()
                if onDisk { continue }
                let flushStarted = Date()
                defer { flushSecondsInSegment += Date().timeIntervalSince(flushStarted) }
                if lowLatency {
                    guard flushPart(rendition, segment: n, closing: true) else { return }
                    stateLock.lock()
                    let joined = (rendition.liveParts[n] ?? []).reduce(into: Data()) { $0.append($1.data ?? Data()) }
                    stateLock.unlock()
                    if !joined.isEmpty { finished.append((rendition, joined, Self.stypBox.count + joined.count)) }
                    continue
                }
                let flushed = av_write_frame(ctx, nil) // flush the open fragment
                avio_flush(avio)
                // A delay_moov muxer flushed before any packet cannot write its moov (the dac3
                // box needs a packet), and whatever bytes the failed attempt left are header
                // garbage, never a segment or an init.
                if flushed < 0 {
                    NSLog("[LocalRemuxer] segment %d flush failed on %@: %@", n, rendition.prefix.isEmpty ? "primary" : rendition.prefix, averr(flushed))
                    _ = rendition.takePending()
                    continue
                }
                var data = rendition.takePending()

                // Dolby passthrough (delay_moov): this first cut carried the
                // deferred ftyp+moov and no media at all. Publish it as the init
                // segment, then cut again so this segment gets its own fragment.
                // Without the second cut the packets written so far would merge
                // into the NEXT segment and every boundary would slip by one.
                if rendition.awaitingDeferredInit {
                    guard publishInit(data, for: rendition, expectedVideo: expectedPrimary(rendition), onFailure: fail) else { return }
                    rendition.awaitingDeferredInit = false
                    av_write_frame(ctx, nil)
                    avio_flush(avio)
                    data = rendition.takePending()
                }

                // Never publish the generation's opening segment when its
                // keyframe landed past that segment's start: the fragment is
                // short at the head. Flushing it above keeps the next one
                // clean; discarding it here means a later request for this
                // index restarts at its own boundary, which necessarily seeks
                // to an earlier keyframe and covers the segment in full.
                if n == partialOpenSegment { continue }
                guard !data.isEmpty else {
                    // A fed track with nothing in this span: its stream ended before the timing
                    // stream did (audio short of the picture), and the playlist still lists the index.
                    if !config.isLive, rendition.active, rendition.heldIn != n {
                        stateLock.lock()
                        rendition.empty.insert(n)
                        stateLock.unlock()
                    }
                    continue
                }

                // The header already shipped ftyp+moov as the init segment, so
                // a media segment should start at its moof. Guard anyway: a
                // muxer that ever prefixes header boxes here would bake them
                // into the segment, which AVFoundation rejects with a bare
                // -12889.
                guard let fragmentStart = Self.firstFragmentOffset(in: data) else {
                    return fail("segment \(n) (\(rendition.prefix.isEmpty ? "primary" : rendition.prefix)) contains no moof box")
                }
                if fragmentStart > 0 {
                    data = data.subdata(in: fragmentStart..<data.count)
                }

                rendition.restoreTimeline(&data)
                let segmentBytes = Self.stypBox.count + data.count
                stateLock.lock()
                rendition.writing.insert(n)
                stateLock.unlock()
                finished.append((rendition, data, segmentBytes))
            }
            if let first = finished.first {
                let duration = segmentDurationSeconds(n)
                let slot = splitVOD && !first.rendition.prefix.isEmpty ? first.rendition.audioWriteSlot : segmentWriteSlots
                slot.wait()
                segmentWriter.async { [self, finished] in
                    defer { slot.signal() }
                    for item in finished {
                        writeFinishedSegment(item.data, for: item.rendition, index: n, bytes: item.bytes, duration: duration)
                    }
                }
            }
        }

        func advanceAudio(_ rendition: Rendition, to target: Int) {
            guard var cursor = rendition.audioSegment else { return }
            while cursor < target {
                flushRenditions([rendition], at: cursor)
                cursor += 1
                stateLock.lock()
                rendition.audioSegment = cursor
                stateLock.unlock()
            }
        }

        // Demux order and encoder delay can put audio on either side of the video cut.
        // Assign the repaired output packet to the grid before it enters the audio muxer.
        func acceptsAudioPacket(_ packet: UnsafeMutablePointer<AVPacket>, in rendition: Rendition, timeBase: AVRational) -> Bool {
            guard var cursor = rendition.audioSegment else { return true }
            let pts = packet.pointee.pts == SWIFT_AV_NOPTS_VALUE ? packet.pointee.dts : packet.pointee.pts
            if pts != SWIFT_AV_NOPTS_VALUE {
                let seconds = Double(pts) * Double(timeBase.num) / Double(timeBase.den)
                let target = min(segmentCount - 1, segmentIndex(atSeconds: seconds))
                guard target >= cursor else { return false }
                advanceAudio(rendition, to: target)
                cursor = target
            }
            stateLock.lock()
            let held = rendition.completed.contains(cursor) || rendition.writing.contains(cursor)
            stateLock.unlock()
            if held {
                rendition.heldIn = cursor
                if pts != SWIFT_AV_NOPTS_VALUE {
                    rendition.audioEndSeconds = Double(pts + max(0, packet.pointee.duration)) * av_q2d(timeBase)
                }
            }
            return !held
        }

        var audioBoundary: VideoRenditionPipeline?
        func hasTrailingAudio() -> Bool {
            audioTracks.contains { ($0.audioSegment ?? currentSegment) < currentSegment }
        }

        func mayWaitForSDR() -> Bool {
            stateLock.lock()
            defer { stateLock.unlock() }
            return !cancelled && !failed && !sourceReleased && pendingSeekSegment == nil
                && activationSeekSegment == nil && sdrDemand != nil
        }

        func finishSegment(_ n: Int) {
            offeredSDR = false
            audioBoundary = nil
            if directVideo {
                stateLock.lock()
                directSDR.insert(n)
                let pipeline = sdrPipeline
                if sdrDemand == nil, trackWaiters[""]?[n] != nil, activationSeekSegment == nil {
                    activationSeekSegment = n
                }
                stateLock.unlock()
                packetInput?.close(committed: true)
                pipeline?.committedInput()
                packetInput = nil
                directVideo = false
                primaryGap = true
                EngineLog.rendition(dir, "sdr-seg\(n) direct source cut")
            } else {
                flushRenditions(timingTracks, at: n)
            }

            stateLock.lock()
            // The prune keeps the window around the resume point before the player asks; the cushion
            // the app judges starvation by counts from what the player asked for.
            let playhead = lastRequestedSegmentLocked()
            let askedPlayhead = lastRequestedSegment
            sourceRetryAttempts = 0
            recovering = false
            if let takeover = sourceTakeoverSegment, n >= takeover + Self.followSegments {
                sourceTakeoverSegment = nil
            }
            if activationGeneration, n >= activationSpanEnd { activationGeneration = false }
            stateLock.unlock()
            let activating = stepTrackRamp(closing: n)
            if config.isLive {
                // The window trails production, not the playhead: live never seeks back to regenerate.
                stateLock.lock()
                let oldest = max(0, n - liveKeepSegments + 1)
                firstRetainedSegment = oldest
                stateLock.unlock()
                pruneSegments(outside: oldest...n)
                // The window slid: image cues and their files behind it go with the segments.
                let windowSeconds = liveWindowSecondsNow()
                for decoder in imageSubtitles.values { decoder.prune(before: demuxedUpToOutput - windowSeconds) }
            } else {
                pruneSegments(outside: (playhead - keepWindow)...(playhead + keepWindow))
            }

            // Cushion + input-throughput diagnostics, throttled to ~5s: the field
            // data that validates the read-ahead depth against a given server link.
            let elapsed = Date().timeIntervalSince(lastThroughputLog)
            if elapsed >= 5 {
                let mbps = Double(inputBytesSinceLog) * 8 / elapsed / 1_000_000
                stateLock.lock()
                let playerAhead = playerAheadSeconds ?? -1
                stateLock.unlock()
                NSLog("[LocalRemuxer] segment %d done: cushion %d/%d segs, input %.1f Mb/s, footprint %d MB, player ahead %.1fs",
                      n, max(0, n - askedPlayhead), aheadWindow, mbps, Self.footprintMB(), playerAhead)
                inputBytesSinceLog = 0
                lastThroughputLog = Date()
            }
            reportThroughput(segment: n, cushion: n - askedPlayhead, activating: activating)
        }

        /// LL-HLS: close the open part of segment `n` on `rendition`. A rendition with nothing written since its
        /// last flush records nothing, since a delay_moov flush before any packet fails. False on a fatal error.
        func flushPart(_ rendition: Rendition, segment n: Int, closing: Bool = false) -> Bool {
            let start = rendition.partStartSeconds
            var fragment: Data?
            defer {
                if fragment != nil || closing {
                    publishLivePart(fragment, in: rendition, segment: n, start: start, closing: closing)
                }
                rendition.partStartSeconds = nil
                rendition.wroteSincePartFlush = false
            }
            guard rendition.wroteSincePartFlush, let ctx = rendition.ctx, let avio = rendition.avio else { return true }
            let label = rendition.prefix.isEmpty ? "primary" : rendition.prefix
            let flushed = av_write_frame(ctx, nil)
            avio_flush(avio)
            if flushed < 0 {
                NSLog("[LocalRemuxer] segment %d part flush failed on %@: %@", n, label, averr(flushed))
                _ = rendition.takePending()
                return true
            }
            var data = rendition.takePending()
            if rendition.awaitingDeferredInit {
                guard publishInit(data, for: rendition, expectedVideo: expectedPrimary(rendition), onFailure: fail) else { return false }
                rendition.awaitingDeferredInit = false
                av_write_frame(ctx, nil)
                avio_flush(avio)
                data = rendition.takePending()
            }
            guard !data.isEmpty else { return true }
            guard let fragmentStart = Self.firstFragmentOffset(in: data) else {
                fail("segment \(n) part (\(label)) contains no moof box")
                return false
            }
            if fragmentStart > 0 { data = data.subdata(in: fragmentStart..<data.count) }
            var offsets: [UInt32: Int64] = [:]
            for (_, outIndex) in rendition.streamMap {
                if let base = rendition.baseDts[outIndex], base != 0 { offsets[UInt32(outIndex) + 1] = base }
            }
            if !offsets.isEmpty { Self.patchTfdtToAbsolute(in: &data, offsets: offsets) }
            fragment = data
            return true
        }

        /// LL-HLS: before `packet` (in `timeBase`) is written into `rendition`, close the open part when the packet
        /// would carry it past the part target. Only packets of the rendition's clock stream move parts. False on a fatal error.
        func cutPart(before packet: UnsafeMutablePointer<AVPacket>, in rendition: Rendition, timeBase: AVRational,
                     clock: Bool, independent: Bool, frameSeconds: Double) -> Bool {
            guard lowLatency else { return true }
            if clock, packet.pointee.dts != SWIFT_AV_NOPTS_VALUE {
                let dts = Double(packet.pointee.dts) * av_q2d(timeBase)
                let duration = packet.pointee.duration > 0 ? Double(packet.pointee.duration) * av_q2d(timeBase) : frameSeconds
                if let start = rendition.partStartSeconds,
                   Self.partClosesBefore(dts: dts, duration: duration, partStartDts: start, target: config.livePartSeconds) {
                    guard flushPart(rendition, segment: currentSegment) else { return false }
                }
                // 4.4.4.9: INDEPENDENT marks a part that contains an independent frame, wherever in the part it falls.
                if rendition.partStartSeconds == nil {
                    rendition.partStartSeconds = dts
                    rendition.partIndependent = independent
                } else if independent {
                    rendition.partIndependent = true
                }
                rendition.partEndSeconds = max(rendition.partEndSeconds, dts + duration)
            }
            rendition.wroteSincePartFlush = true
            return true
        }

        /// Whether `rendition` carries the picture: its parts then move on video packets, otherwise on its first stream's.
        func carriesVideo(_ rendition: Rendition) -> Bool {
            hasVideo && rendition.inputStreams.contains(videoIn)
        }

        /// The ramp, at the cut closing segment `n`: the track brought up at the last cut stays if
        /// this segment kept inside its length and is undone otherwise, then the next inactive
        /// converted track comes up, one per timed segment that the producer neither held nor rode a
        /// rung through. True when `n` was the first segment with a track just brought up.
        func stepTrackRamp(closing n: Int) -> Bool {
            let produced = Date().timeIntervalSince(segmentClock)
            // The same terms as the sample: a generation's first segment carries the seek, a held one the cap.
            let timed = (segmentsInGeneration > 0 || generation == 0) && !sleptOnCap
            stateLock.lock()
            let riding = ridingTierLocked()
            let first = rampActivating
            rampActivating = nil
            let undone = first != nil && timed && produced > segmentDurationSeconds(n)
            if undone, let rendition = builtRenditions.first(where: { $0.prefix == first }) {
                rendition.active = false
                rendition.audioSegment = nil
                rampArmed = false
            }
            let next = rampArmed && timed && !riding ? builtRenditions.first { !$0.active && !$0.prefix.isEmpty } : nil
            if let next {
                next.active = true
                if splitVOD { next.audioSegment = n + 1 }
                rampActivating = next.prefix
            } else if rampArmed, builtRenditions.allSatisfy(\.active) {
                rampArmed = false
            }
            stateLock.unlock()
            if undone, let first {
                NSLog("[LocalRemuxer] track %@ ran segment %d past its length (%.2fs): left inactive, the ramp stops", first, n, produced)
            }
            if let next { NSLog("[LocalRemuxer] ramp: track %@ comes up at the cut after segment %d", next.prefix, n) }
            return first != nil
        }

        /// Carries each audio track that ended before the picture on with silence up to `seconds` on
        /// the output timeline: AVPlayer ends an item with its audio (measured), so a track that stops
        /// first would end the picture with it. At a cut, only a track `silenceLead` past its recorded
        /// end; at the end of the file, any track that stopped short of the last frame.
        func padSilence(upTo seconds: Double, atEnd: Bool) {
            let anchor = Double(timelineAnchorUs) / Double(SWIFT_AV_TIME_BASE)
            for rendition in builtRenditions where rendition.active {
                guard let ctx = rendition.ctx,
                      let audioIn = rendition.inputStreams.first(where: {
                          input.pointee.streams[Int($0)]?.pointee.codecpar.pointee.codec_type == AVMEDIA_TYPE_AUDIO
                      }),
                      let inStream = input.pointee.streams[Int(audioIn)], let par = inStream.pointee.codecpar,
                      let outIndex = rendition.streamMap[audioIn],
                      let outStream = ctx.pointee.streams[Int(outIndex)] else { continue }
                let trackEnd = audioSourceEnds[audioIn].map { $0 - anchor }
                if atEnd {
                    guard trackEnd != nil || rendition.audioEndSeconds != nil else { continue }
                } else {
                    guard let trackEnd, seconds >= trackEnd + Self.silenceLead else { continue }
                }
                let from = max(rendition.audioEndSeconds ?? generationOpenSeconds, trackEnd ?? 0)
                guard seconds - from > (rendition.silenced ? 0.02 : Self.trackEndSlack) else { continue }
                stateLock.lock()
                let held = rendition.completed.contains(currentSegment) || rendition.writing.contains(currentSegment)
                stateLock.unlock()
                if held, rendition.audioSegment == nil {
                    // The file already carries this span; the next one picks up where it ends.
                    rendition.heldIn = currentSegment
                    rendition.audioEndSeconds = seconds
                    rendition.silenced = true
                    continue
                }
                var wrote = false
                func write(_ packet: UnsafeMutablePointer<AVPacket>, _ timeBase: AVRational) {
                    av_packet_rescale_ts(packet, timeBase, outStream.pointee.time_base)
                    packet.pointee.stream_index = outIndex
                    packet.pointee.pos = -1
                    rendition.repairTimestamps(packet, streamIndex: outIndex)
                    guard acceptsAudioPacket(packet, in: rendition, timeBase: outStream.pointee.time_base) else { return }
                    rendition.noteMuxZero(packet, timeBase: outStream.pointee.time_base)
                    rendition.noteBaseDts(streamIndex: outIndex, dts: packet.pointee.dts)
                    let end = Double(packet.pointee.pts + max(0, packet.pointee.duration)) * av_q2d(outStream.pointee.time_base)
                    if av_write_frame(ctx, packet) >= 0 {
                        rendition.audioEndSeconds = end
                        wrote = true
                    }
                }
                if let transcoder = rendition.transcoder {
                    transcoder.padSilence(from: from, to: seconds) { write($0, transcoder.encoderTimeBase) }
                } else {
                    SilenceEncoder.encode(like: par, core: adtsConfigs[audioIn].map { ($0.coreSampleRate, $0.coreChannels) },
                                          from: from, to: seconds, emit: write)
                    // An ended copy without silence has no next packet to close its last fragment.
                    if !atEnd, !wrote { advanceAudio(rendition, to: currentSegment + 1) }
                }
                if wrote, !rendition.silenced {
                    rendition.silenced = true
                    NSLog("[LocalRemuxer] audio %@ ended at %.3fs, before the picture: silence carries it on",
                          rendition.prefix.isEmpty ? "primary" : rendition.prefix, from)
                }
            }
        }

        /// Live: the cut boundary is relative to the open segment, so a keyframe-aligned
        /// cut overshoots by at most one keyframe interval and the grid never drifts.
        func nextBoundarySeconds() -> Double {
            guard config.isLive else { return segmentStartSeconds(currentSegment + 1) }
            return segmentOpenSeconds + liveCutSeconds(transcoding: builtRenditions.first?.videoTranscoder != nil)
        }

        /// Live: record the closing segment's real length and the next one's start.
        func noteLiveCut(atOutputSeconds seconds: Double) {
            stateLock.lock()
            liveDurations[currentSegment] = max(0.001, seconds - segmentOpenSeconds)
            longestLiveCut = Self.longestLiveCut(longestLiveCut, cut: seconds - segmentOpenSeconds, largestStepUs: liveCutStepUs)
            liveCutStepUs = 0
            recordLiveStartLocked(currentSegment + 1, seconds: seconds)
            stateLock.unlock()
            segmentOpenSeconds = seconds
        }

        /// Rebuild every rendition's muxer and transcoders for a new generation. False on fatal error.
        func rebuildRenditions(liveCut: Double? = nil) -> Bool {
            for rendition in builtRenditions {
                rendition.freeMuxer()
                _ = rendition.takePending() // drop bytes of the abandoned fragment
                rendition.audioEndSeconds = nil
                rendition.silenced = false

                // Rebuild the audio transcoder rather than reusing it: AAC
                // encoders cannot be flushed, so a reused one would emit queued
                // frames still carrying pre-seek timestamps and the muxer would
                // reject them as non-monotonic. A fresh one seeds its sample
                // clock from the first packet it is handed, keeping audio
                // aligned with video wherever the generation opens.
                if rendition.transcoder != nil {
                    guard let audioIndex = rendition.inputStreams.first(where: {
                        input.pointee.streams[Int($0)]?.pointee.codecpar.pointee.codec_type == AVMEDIA_TYPE_AUDIO
                    }), let rebuilt = makeTranscoder(for: audioIndex), rebuilt != nil else {
                        fail("failed to rebuild audio transcoder after seek")
                        return false
                    }
                    rendition.transcoder = rebuilt
                }

                // Same rule for video: a flushed VideoToolbox session is done,
                // and a reused one would emit frames carrying pre-seek
                // timestamps. Identical settings produce identical SPS/PPS, so
                // the rewritten init segment stays byte-stable (asserted by
                // the harness, since AVPlayer caches init segments).
                if rendition.videoTranscoder != nil {
                    guard let stream = input.pointee.streams[Int(videoIn)],
                          let selectedVideo, let rebuilt = VideoTranscoder(inputStream: stream, videoRate: selectedVideo.target) else {
                        fail("failed to rebuild video transcoder after seek")
                        return false
                    }
                    rendition.videoTranscoder = rebuilt
                }

                guard buildMuxer(for: rendition, input: input, expectedVideo: expectedPrimary(rendition)) else { return false }
            }

            // Subtitle decoders survive the seek (their events are in source
            // time and everything already harvested stays valid), but their
            // internal state must not: a half-received PGS display set would
            // otherwise merge with packets from the new position. Events already
            // recorded are recognised on the way past and not duplicated.
            //
            // They are also told how far the read actually got, so a display set
            // still on screen is closed there rather than being carried across
            // the region this seek skips.
            // A second muxer rebuild at the opening keyframe (codec setup
            // changed) must not flush the new generation's subtitle preroll.
            if let liveCut {
                let windowSeconds = liveWindowSecondsNow()
                for decoder in imageSubtitles.values {
                    decoder.beginLiveGeneration(at: liveCut)
                    decoder.prune(before: liveCut - windowSeconds)
                }
            } else if !config.isLive {
                for decoder in imageSubtitles.values { decoder.flush(demuxedUpTo: demuxedUpTo) }
            }
            // No "still on screen" state to close: every cue carries its own end.
            for decoder in textSubtitles.values { decoder.flush() }

            // The transcoders above were rebuilt from scratch; re-derive the
            // plan so a rebuild that reached a different decision cannot leave
            // JS (and the regression suite) asserting against a stale claim.
            // No-ops when the decisions are unchanged, which is the normal case.
            reportPlan(input: input, videoIn: videoIn, audioIndices: audioIndices, audioIdentity: audioIdentity, renditions: builtRenditions)
            return true
        }

        /// The packet `position` places ahead of the read loop, read and queued when it is not yet; nil when the read fails.
        func packetAhead(_ position: Int) -> UnsafeMutablePointer<AVPacket>? {
            if position < queuedPackets.count { return queuedPackets[position] }
            guard let fresh = av_packet_alloc() else { return nil }
            let readStarted = Date()
            if !keepsQuietLiveRead() { liveReadDeadline = readStarted.addingTimeInterval(max(12, 2 * longestLiveRead)) }
            let read = av_read_frame(input, fresh)
            liveReadDeadline = nil
            let readTook = Date().timeIntervalSince(readStarted)
            readSecondsInSegment += readTook
            stateLock.lock()
            pulledReadSeconds += readTook
            stateLock.unlock()
            guard read >= 0, !liveReadStalled else {
                var freeing: UnsafeMutablePointer<AVPacket>? = fresh
                av_packet_free(&freeing)
                return nil
            }
            queuedPackets.append(fresh)
            return fresh
        }

        /// Whether an audio stream lost media and is back by this video keyframe, where a splice re-anchors it.
        /// The packets ahead are read for where the stream resumes: the keyframe can come before its first one.
        func audioResumesAfterHole(by keyframeUs: Int64) -> Bool {
            let resumeLimitUs = keyframeUs + Self.liveHoleSlackUs
            for (index, endUs) in liveAudioEndsUs where Self.looksAheadForAudio(endedAtUs: endUs, keyframeUs: keyframeUs) {
                var position = 0
                while position < 384, let ahead = packetAhead(position), let stream = input.pointee.streams[Int(ahead.pointee.stream_index)] {
                    position += 1
                    let stamp = ahead.pointee.dts != SWIFT_AV_NOPTS_VALUE ? ahead.pointee.dts : ahead.pointee.pts
                    guard stamp != SWIFT_AV_NOPTS_VALUE else { continue }
                    let stampUs = av_rescale_q(stamp, stream.pointee.time_base, microTb)
                    if stampUs > resumeLimitUs { break }
                    if ahead.pointee.stream_index == index {
                        if stampUs - endUs >= Self.liveHoleUs { return true }
                        break
                    }
                }
            }
            return false
        }

        /// Reads up to a second on from a generation's opening packet, queueing it: true when a copied ADTS stream's frames name another setup, read off them.
        func adoptAdtsSetups(opening: UnsafeMutablePointer<AVPacket>) -> Bool {
            let copied = bareAdtsStreams().filter { adtsConfigs[$0] != nil && adtsHeaderSetups[$0] != nil }
            guard !copied.isEmpty, let timing = input.pointee.streams[Int(opening.pointee.stream_index)] else { return false }
            let until = opening.pointee.pts == SWIFT_AV_NOPTS_VALUE ? Int64.max
                : opening.pointee.pts + av_rescale_q(Int64(SWIFT_AV_TIME_BASE), microTb, timing.pointee.time_base)
            var readEnded = false
            func packet(at position: Int) -> UnsafeMutablePointer<AVPacket>? {
                if position < 0 { return opening }
                guard position < queuedPackets.count || !readEnded else { return nil }
                let ahead = packetAhead(position)
                if ahead == nil { readEnded = true }
                return ahead
            }
            var frames: [Int32: Int] = [:]
            var run: [Int32: (setup: UInt16, from: Int)] = [:]
            var position = -1
            while position < 192, copied.contains(where: { frames[$0, default: 0] < 12 }), let pkt = packet(at: position) {
                let index = pkt.pointee.stream_index
                if index == opening.pointee.stream_index, pkt.pointee.pts != SWIFT_AV_NOPTS_VALUE, pkt.pointee.pts > until { break }
                if copied.contains(index), let setup = Self.adtsHeaderSetup(pkt) {
                    frames[index, default: 0] += 1
                    if run[index]?.setup != setup { run[index] = (setup, position) }
                }
                position += 1
            }
            var changed = false
            for index in copied {
                guard let latest = run[index], latest.setup != adtsHeaderSetups[index], let reader = AdtsConfigReader() else { continue }
                var at = latest.from
                while at < 384, reader.framesFed < 8, let pkt = packet(at: at) {
                    at += 1
                    guard pkt.pointee.stream_index == index, let data = pkt.pointee.data,
                          let config = reader.feed(data, count: Int(pkt.pointee.size)) else { continue }
                    NSLog("[LocalRemuxer] ADTS stream %d: setup changed to %@, core %d Hz %d ch (was core %d Hz %d ch)", index, config.codecs,
                          config.coreSampleRate, config.coreChannels, adtsConfigs[index]?.coreSampleRate ?? 0, adtsConfigs[index]?.coreChannels ?? 0)
                    adtsConfigs[index] = config
                    adtsHeaderSetups[index] = latest.setup
                    changed = true
                    break
                }
            }
            return changed
        }

        /// Live splice: close the open segment and open a new generation, with its own init
        /// segment, on the next keyframe. The input position is untouched.
        func rollGeneration() -> Bool {
            let endSeconds = Double(lastOutputEndUs) / Double(SWIFT_AV_TIME_BASE)
            noteLiveCut(atOutputSeconds: max(endSeconds, segmentOpenSeconds + 0.001))
            finishSegment(currentSegment)
            currentSegment += 1
            generation += 1
            for rendition in builtRenditions { rendition.initGeneration = generation }
            guard rebuildRenditions(liveCut: endSeconds) else { return false }
            stateLock.lock()
            producingSegment = currentSegment
            stateLock.unlock()
            liveResumeUs = lastOutputEndUs
            lastTimingPtsUs = nil
            lastKeyframeUs = nil
            liveAudioEndsUs = [:]
            liveAudioHole = false
            awaitingKeyframe = true
            partialOpenSegment = -1
            segmentsInGeneration = 0
            segmentClock = Date()
            sleptOnCap = false
            (bytesInSegment, readSecondsInSegment, doviSecondsInSegment, audioSecondsInSegment, subtitleSecondsInSegment) = (0, 0, 0, 0, 0)
            (muxSecondsInSegment, flushSecondsInSegment) = (0, 0)
            return true
        }

        /// A lost live input, replaced in place: the same channel opened again, behind a new generation
        /// that continues the output timeline, so the player rides its buffer through the gap. Backs off
        /// while the origin refuses; three permanent refusals in a row end the session. False ends it.
        func reopenLiveInput(because reason: String) -> Bool {
            let layout = Self.streamLayout(input, indices: liveCarried)
            let carriedThroughUs = liveCarriedThroughUs ?? lastTimingPtsUs
            NSLog("[LocalRemuxer] Live input lost (%@), reopening it in the session", reason)
            onLive?(["token": token, "event": "reopening", "reason": reason])
            openingInput = nil
            var closing: UnsafeMutablePointer<AVFormatContext>? = input
            avformat_close_input(&closing)
            inputOpen = false
            let closedOwnReadAt = Date()
            liveReopenRun = lastLiveReopenAt.map { Date().timeIntervalSince($0) < 60 } == true ? liveReopenRun + 1 : 0
            var attempt = 0
            var permanentRefusals = 0
            while !isCancelled && !hasFailed {
                let step = liveReopenRun + attempt
                if step > 0 {
                    let until = Date().addingTimeInterval(step <= 4 ? 0.5 * pow(2, Double(step - 1)) : 5)
                    while Date() < until, !isCancelled, !hasFailed { usleep(100_000) }
                    if isCancelled || hasFailed { return false }
                }
                attempt += 1
                guard let fresh = avformat_alloc_context() else { fail("avformat_alloc_context"); return false }
                fresh.pointee.interrupt_callback = AVIOInterruptCB(callback: Self.interruptCallback, opaque: opaque)
                // The origin's own read is leased and judged as the first open's is.
                let leased = inputUrl == config.inputUrl ? lease : nil
                if leased != nil { originRead.install(on: fresh) }
                // An input reopens the way it first opened: a trimmed master numbers its streams differently, and the feed keeps a media playlist it reads.
                let held = heldTrimmedSource() ?? heldFeedSource()
                let url = inputUrl == config.inputUrl && held != nil ? trimmedLiveSource(config.inputUrl, headers: config.httpHeaders) ?? held ?? inputUrl : inputUrl
                var options = inputOpenOptions(headers: inputHeaders, reconnects: lease.map { !LiveConnectionBroker.shared.sharesUnknownOrigin($0) } ?? true)
                var opening: UnsafeMutablePointer<AVFormatContext>? = fresh
                stateLock.lock()
                pulledBase = pulledBytes
                stateLock.unlock()
                openingInput = fresh
                var opened = avformat_open_input(&opening, url, nil, &options)
                av_dict_free(&options)
                if leased != nil, Self.openMayBeCounted(opened) { askedUnrefused = true }
                guard opened >= 0, let reopened = opening else {
                    openingInput = nil
                    // The read this reopen closed counts as a close, as one released through the broker does.
                    let closing = Date().timeIntervalSince(closedOwnReadAt) < 15 || LiveConnectionBroker.shared.recentlyClosed(key: originKey, within: 15)
                    // An HTTP refusal while the origin may still count that close is no strike.
                    let excused = closing && Self.httpOpenErrors.contains(opened)
                    if !excused { permanentRefusals = Self.isPermanentInputError(opened) ? permanentRefusals + 1 : 0 }
                    NSLog("[LocalRemuxer] Live reopen %d failed (%@)", attempt, averr(opened))
                    // A refusal while this device holds other reads on the origin makes the lower ones yield.
                    if Self.httpOpenErrors.contains(opened), let held = leased {
                        _ = LiveConnectionBroker.shared.noteRefusal(of: held, learn: Self.limitErrors.contains(opened) && !closing)
                    }
                    if permanentRefusals >= 3 { fail("live input gone: \(averr(opened))"); return false }
                    continue
                }
                opened = probeStreamInfo(reopened)
                guard opened >= 0, Self.streamLayout(reopened, indices: liveCarried) == layout else {
                    openingInput = nil
                    var dropping: UnsafeMutablePointer<AVFormatContext>? = reopened
                    avformat_close_input(&dropping)
                    if opened >= 0 { fail("the live input came back with other streams"); return false }
                    NSLog("[LocalRemuxer] Live reopen %d could not read its streams (%@)", attempt, averr(opened))
                    continue
                }
                for i in 0..<Int32(reopened.pointee.nb_streams) {
                    reopened.pointee.streams[Int(i)]?.pointee.discard = liveCarried.contains(i) ? AVDISCARD_DEFAULT : AVDISCARD_ALL
                }
                input = reopened
                inputOpen = true
                if let held = leased { LiveConnectionBroker.shared.noteOpened(held) }
                // A TS copy's ADTS setup and parameter sets ride the packets, not the probe: read again for the new init.
                // Only streams copied at open: a stream the transcoder took keeps that lane across the reopen.
                dropQueuedPackets()
                readAdtsConfigs(bareAdtsStreams().filter { adtsConfigs[$0] != nil })
                if hasVideo, let videoStream = input.pointee.streams[Int(videoIn)],
                   videoStream.pointee.codecpar.pointee.extradata_size == 0,
                   videoStream.pointee.codecpar.pointee.codec_id == AV_CODEC_ID_H264 || videoStream.pointee.codecpar.pointee.codec_id == AV_CODEC_ID_HEVC {
                    readToOpeningParameterSets(videoStream: videoStream)
                }
                guard rollGeneration() else { return false }
                liveCarriedThroughUs = carriedThroughUs
                lastLiveReopenAt = Date()
                NSLog("[LocalRemuxer] Live input reopened after %d attempt(s)", attempt)
                onLive?(["token": token, "event": "reopened", "attempts": attempt, "reason": reason])
                return true
            }
            return false
        }

        /// Seek input + rebuild every rendition's muxer. False on fatal error.
        /// `failOnSeekError: false` hands the seek failure back to the caller
        /// (the input-recovery loop owns its own retry/fail decision) instead
        /// of killing the session on the first attempt.
        func restart(at segment: Int, failOnSeekError: Bool = true) -> Bool {
            let restartStart = Date()
            let containerStartUs = input.pointee.start_time == SWIFT_AV_NOPTS_VALUE ? 0 : input.pointee.start_time
            let prerolls = input.pointee.iformat.map { String(cString: $0.pointee.name) == "mpegts" } ?? false
            let seekSegment = Self.restartSeekSegment(for: segment, partialOpens: partialOpens[segment] ?? 0, prerolls: prerolls)
            let targetUs = Int64(segmentStartSeconds(seekSegment) * Double(SWIFT_AV_TIME_BASE)) + containerStartUs
            let targetSeconds = Double(targetUs) / Double(SWIFT_AV_TIME_BASE)
            let seekRet: Int32
            stateLock.lock()
            let map = byteMap
            stateLock.unlock()
            keyframeScan = nil
            scanOpened = false
            if onKeyframeGrid, seekSegment < keyframeSeekTimestamps.count, let anchor = sessionAnchorUs {
                // The segment's own keyframe, by the index timestamp a seek on its stream takes.
                seekRet = seekBackward(input, stream: videoIn, to: keyframeSeekTimestamps[seekSegment])
                byteSeek = nil
                indexSeekTargetUs = anchor + Int64(segmentStartSeconds(seekSegment) * Double(SWIFT_AV_TIME_BASE)) + (seekSegment == 0 ? openingLeadUs : 0)
            } else if let pos = map?.position(forSeconds: targetSeconds - Self.byteSeekLead) {
                seekRet = avformat_seek_file(input, -1, Int64.min, pos, pos, SWIFT_AVSEEK_FLAG_BYTE)
                byteSeek = (targetSeconds, 1)
                indexSeekTargetUs = nil
            } else {
                seekRet = seekBackward(input, stream: -1, to: targetUs)
                byteSeek = nil
                indexSeekTargetUs = targetUs
            }
            if seekRet < 0 {
                if !failOnSeekError {
                    NSLog("[LocalRemuxer] Recovery seek to segment %d failed: %@", segment, averr(seekRet))
                    return false
                }
                // A session that cannot seek must die, not limp: continuing
                // from the current position would stamp whatever content comes
                // next with the requested segment's timestamps (or hang the
                // request entirely, as a VP6 AVI with a defective index did in
                // the harness). Failing here answers the player in
                // milliseconds and the app falls back to the server transcode.
                fail("input seek to segment \(segment) failed: \(averr(seekRet))")
                return false
            }
            packetInput?.close(committed: false)
            packetInput = nil
            offeredSDR = false
            audioBoundary = nil
            directVideo = false
            primaryGap = false
            // Packets read ahead before the seek are from the old position.
            dropQueuedPackets()
            guard rebuildRenditions() else { return false }
            // The seek opened a new connection: a sample begun on the old one would span both.
            restartLinkSample()

            // Provisional: the keyframe block below moves currentSegment back
            // to wherever the seek actually landed. producingSegment keeps
            // reporting the REQUESTED segment while the generation catches up
            // to it, so a waiter on that segment neither re-asserts its seek
            // (the control block drops a seek equal to producingSegment) nor
            // throttles the producer that is filling it.
            currentSegment = segment
            generationRequestSegment = segment
            partialOpenSegment = -1
            awaitingKeyframe = true
            stateLock.lock()
            producingSegment = segment
            for track in audioTracks { track.audioSegment = nil }
            seekRestarts += 1
            reachedEnd = false
            activationGeneration = false
            // The seek skips a region: this generation's read starts a new span.
            archiveReadSpanLocked()
            stateLock.unlock()
            NSLog("[LocalRemuxer] Seek-restart at segment %d took %.2fs", segment, Date().timeIntervalSince(restartStart))
            generation += 1
            segmentsInGeneration = 0
            segmentClock = Date()
            sleptOnCap = false
            (bytesInSegment, readSecondsInSegment, doviSecondsInSegment, audioSecondsInSegment, subtitleSecondsInSegment) = (0, 0, 0, 0, 0)
            (muxSecondsInSegment, flushSecondsInSegment) = (0, 0)
            return true
        }

        // The grid must be decided before the first cut: a flip mid-production
        // leaves already-written segments on the fixed grid under indices the
        // playlist declares on the adopted one. Free: masterPlaylist waits on
        // the same condition, so nothing can request a segment before it either.
        awaitGrid()

        readLoop: while true {
            // Audio is flushed by its own next timestamp, which can follow
            // several video packets. Only then can the shared reader park.
            if let boundary = audioBoundary, !hasTrailingAudio() {
                audioBoundary = nil
                boundary.finishAudioBoundary(mayWait: mayWaitForSDR)
            }
            // Session control between packets: cancellation, seeks, throttle.
            var heldThisPass = false
            var closedForHold = false
            while true {
                stateLock.lock()
                let stop = cancelled || failed || sourceReleased
                var seekTo = sessionAnchorUs == nil ? nil : pendingSeekSegment
                if sessionAnchorUs != nil { pendingSeekSegment = nil }
                // Drop a seek the pipeline already answered: a waiter's
                // re-assert can race the restart that is serving it, and
                // restarting again would tear the muxers down for nothing.
                if let target = seekTo,
                   target == producingSegment
                   || (sourceTakeoverSegment == nil && (renditions.first.map { $0.completed.contains(target) || $0.writing.contains(target) } ?? false)) {
                    seekTo = nil
                }
                if seekTo == nil, !stop, let late = lateOpenRestart { seekTo = late }
                lateOpenRestart = nil
                // A pick of a track prepared on demand restarts at its segment whatever the producer
                // holds: the track has nothing on disk there, and a segment under production would
                // be published short for it. The picks are taken with the seek, under the one lock,
                // so a request landing between here and the restart finds its track already up.
                var subtitlePicks: Set<Int> = []
                var activationRestart = false
                if sessionAnchorUs != nil, !stop, let activation = activationSeekSegment {
                    // A seek pending beside the picks: a subtitle pick only wants where the viewer is, and
                    // the seek is the newer answer to that. An audio pick waits on its own segment: near the
                    // seek the lower of the two wins and the generation covers up to the higher before a
                    // request there may restart over it; far from it the seek wins, since a wait across the
                    // gap would outlast the request. A pick ahead of the producer is a plain seek.
                    let audioPick = !pendingAudioActivations.isEmpty
                    let near = seekTo.map { abs($0 - activation) <= seekAheadWindow } ?? false
                    let target = seekTo.map { seek in audioPick && near ? min(seek, activation) : seek } ?? activation
                    // A player seek drives the restart: its span is the seek, and a near pick's segment
                    // beside it. A pick alone must cover up to where the producer was, or a video waiter
                    // ahead restarts over it before the pick's segments exist.
                    activationSpanEnd = seekTo.map { seek in audioPick && near ? max(seek, activation) : seek } ?? max(producingSegment, activation)
                    seekTo = target
                    activationSeekSegment = nil
                    activationRestart = true
                    for rendition in builtRenditions where pendingAudioActivations.contains(rendition.prefix) {
                        rendition.active = true
                        NSLog("[LocalRemuxer] audio track %@ picked, fed from the restart at segment %d", rendition.prefix, target)
                    }
                    pendingAudioActivations = []
                    subtitlePicks = pendingSubtitleActivations
                    pendingSubtitleActivations = []
                }
                // Never sleep while a request waits on a segment inside the
                // production window: lastRequestedSegment is overwritten by
                // every request (including ones served instantly from disk),
                // so on its own it can park the producer while a live request
                // just ahead of it starves to the 20s deadline.
                let starvedWaiter = activeWaiters.keys.contains {
                    $0 >= producingSegment && $0 <= producingSegment + aheadWindow
                } || audioTracks.contains { track in
                    guard let cursor = track.audioSegment, cursor < producingSegment else { return false }
                    return trackWaiters[track.prefix]?.keys.contains { $0 >= cursor && $0 < producingSegment } == true
                }
                // Tier hold: AVPlayer is living on the server renditions and
                // nothing is consuming engine output: pause source reads so a
                // starving link is not shared with a pull nobody needs. Any
                // primary/engine-rendition request flips the timestamps and
                // reads resume within one poll tick.
                // On a link with room for the copy beside the rung, the copy is kept just ahead of
                // AVPlayer's rung fetches instead: its next try at the copy then lands on disk.
                let riding = ridingTierLocked()
                var follow = Follow.hold
                var followSeek = false
                if sessionAnchorUs != nil, riding, seekTo == nil, !stop, !starvedWaiter, copyFollowsLocked() {
                    follow = followLocked()
                    if case .seek(let target) = follow {
                        seekTo = target
                        followSeek = true
                    }
                }
                let takeoverCapacity = testLinkBps ?? wireLinkBps ?? playlistLinkBps ?? 0
                if sourceBandwidth > 0, takeoverCapacity < Double(sourceBandwidth) * 1.2 { sourceTakeoverSegment = nil }
                let takingOver = sourceTakeoverSegment != nil
                let held = sessionAnchorUs != nil && !takingOver && (riding ? follow == .hold : openingHoldLocked())
                let tierHold = held && seekTo == nil && !stop && !starvedWaiter
                let idleHeld = idleBudgetReachedLocked()
                // The boundary packet for the next segment has already been
                // routed by the time control returns here. Leave it in the
                // packet window. A waiting audio track can still advance.
                let sdrFull = canFeedSDR && onKeyframeGrid && sdrDemand.map {
                    producingSegment >= $0 + VideoRenditionPipeline.lookahead
                } == true
                let aheadFull = producingSegment > lastRequestedSegmentLocked() + aheadWindow
                let throttled = !config.isLive && (sdrFull || aheadFull || idleHeld || tierHold)
                    && seekTo == nil && !stop && !starvedWaiter
                // A text window asked while held answers without cues: nothing reads toward it.
                producerHeld = riding && tierHold
                stateLock.unlock()

                if stop { break readLoop }
                if !subtitlePicks.isEmpty { openPickedSubtitleDecoders(subtitlePicks) }
                // Held under a rung, the demuxer feeds no cues: the set on screen ends here, and a
                // sidecar's server copy takes over.
                if riding, tierHold {
                    if !closedForHold {
                        closedForHold = true
                        closeImageSubtitlesAtReadPoint()
                    }
                    startServerImageSubtitles()
                }
                if let seekTo, followSeek {
                    // A move nobody asked for must not end a session that plays fine on its rung.
                    if restart(at: seekTo, failOnSeekError: false) { break }
                    stateLock.lock()
                    followDisabled = true
                    stateLock.unlock()
                    continue
                }
                if let seekTo {
                    guard restart(at: seekTo) else { break readLoop }
                    if activationRestart {
                        stateLock.lock()
                        activationGeneration = true
                        stateLock.unlock()
                    }
                    break
                }
                if !throttled { break }
                sleptOnCap = true
                heldThisPass = true
                usleep(100_000)
            }
            // A sample that spanned a hold would spread its bytes over the whole of it.
            if heldThisPass { restartLinkSample() }

            let readStarted = Date()
            var fromQueue = false
            if !queuedPackets.isEmpty {
                let queued = queuedPackets.removeFirst()
                av_packet_move_ref(pkt, queued)
                var freeing: UnsafeMutablePointer<AVPacket>? = queued
                av_packet_free(&freeing)
                fromQueue = true
                ret = 0
            } else {
                // A live read that brings nothing for twice its longest ordinary wait (an HLS demuxer
                // waits a segment's length for the next one) is a dead feed: the callback aborts it, unless the read is kept.
                if config.isLive, !keepsQuietLiveRead() { liveReadDeadline = readStarted.addingTimeInterval(max(12, 2 * longestLiveRead)) }
                ret = av_read_frame(input, pkt)
                liveReadDeadline = nil
            }
            let readTook = Date().timeIntervalSince(readStarted)
            if config.isLive, !fromQueue, readTook > 2 { NSLog("[LocalRemuxer] live read blocked %.2fs (ret %d)", readTook, Int(ret)) }
            readSecondsInSegment += readTook
            stateLock.lock()
            pulledReadSeconds += readTook
            stateLock.unlock()
            if config.isLive, ret >= 0, !fromQueue { longestLiveRead = max(longestLiveRead, min(readTook, 10)) }
            // A lost live input (the origin closed it, a read failed, or the feed went silent) is opened
            // again in place: an EOF that reaches the demuxer means the server ended the stream, since
            // the HLS demuxer rides out failed segments and the http layer a dropped playlist connection.
            // A fired watchdog can still hand back a packet the demuxer held from another playlist: the
            // input is lost all the same, or the next read waits out a fresh deadline on the dead feed.
            if config.isLive, liveReadStalled || (ret < 0 && ret != SWIFT_AVERROR_EXIT) {
                let reason = liveReadStalled ? String(format: "no data for %.0fs", readTook) : ret == SWIFT_AVERROR_EOF ? "the origin ended the stream" : "read_frame: \(averr(ret))"
                liveReadStalled = false
                if ret >= 0 { av_packet_unref(pkt) }
                let ends = noteLiveInputLost()
                if !ends, reopenLiveInput(because: reason) { continue readLoop }
                if !hasFailed { fail("live input lost: \(reason)") }
                break
            }
            if ret == SWIFT_AVERROR_EOF {
                if keyframeScan != nil {
                    fail("seek for segment \(generationRequestSegment) landed short and the file ended before a keyframe")
                    break
                }
                // Audio that stopped short of the last frame runs on in silence to it. Before the
                // flush: a transcoder queues the silence behind its own samples, then flushes both.
                if hasVideo { padSilence(upTo: pictureReadEnd, atEnd: true) }
                // Flush the transcoders first so their queued tail frames land
                // in the final segment instead of being dropped with it.
                for rendition in builtRenditions {
                    guard let ctx = rendition.ctx, !splitVOD || rendition.active else { continue }
                    func writeFlushed(_ timeBase: AVRational, _ outIndex: Int32) -> (UnsafeMutablePointer<AVPacket>) -> Void {
                        return { encoded in
                            guard let outStream = ctx.pointee.streams[Int(outIndex)] else { return }
                            av_packet_rescale_ts(encoded, timeBase, outStream.pointee.time_base)
                            encoded.pointee.stream_index = outIndex
                            encoded.pointee.pos = -1
                            rendition.repairTimestamps(encoded, streamIndex: outIndex)
                            guard acceptsAudioPacket(encoded, in: rendition, timeBase: outStream.pointee.time_base) else { return }
                            rendition.noteMuxZero(encoded, timeBase: outStream.pointee.time_base)
                            rendition.noteBaseDts(streamIndex: outIndex, dts: encoded.pointee.dts)
                            _ = av_write_frame(ctx, encoded)
                        }
                    }
                    if let videoTranscoder = rendition.videoTranscoder, let outIndex = rendition.streamMap[videoIn] {
                        videoTranscoder.process(packet: nil, emit: writeFlushed(videoTranscoder.encoderTimeBase, outIndex))
                    }
                    if let transcoder = rendition.transcoder,
                       let audioIn = rendition.inputStreams.first(where: {
                           input.pointee.streams[Int($0)]?.pointee.codecpar.pointee.codec_type == AVMEDIA_TYPE_AUDIO
                       }),
                       let outIndex = rendition.streamMap[audioIn] {
                        transcoder.process(packet: nil, emit: writeFlushed(transcoder.encoderTimeBase, outIndex))
                    }
                }

                // Close whatever subtitle is still on screen at EOF, so the last
                // cue of the file has a real end rather than an open one.
                for decoder in imageSubtitles.values { decoder.finish(at: durationSeconds) }
                for decoder in textSubtitles.values { decoder.finish() }

                for track in audioTracks {
                    guard let cursor = track.audioSegment else { continue }
                    for n in cursor...max(cursor, currentSegment) { flushRenditions([track], at: n) }
                }
                finishSegment(currentSegment)
                for rendition in builtRenditions {
                    guard let ctx = rendition.ctx, let avio = rendition.avio else { continue }
                    av_write_trailer(ctx)
                    avio_flush(avio)
                    _ = rendition.takePending() // trailer bytes (mfra) are not a segment
                }

                // Reaching the end must NOT end the session: the viewer can
                // still seek backwards, and this thread is the only producer.
                // Park until a seek arrives (or the session is torn down)
                // instead of returning, and record how far the real stream
                // actually got so requests past it fail fast rather than
                // waiting out the full segment timeout.
                stateLock.lock()
                reachedEnd = true
                for track in audioTracks { track.audioSegment = nil }
                lastProducedSegment = currentSegment
                activationGeneration = false
                stateLock.unlock()

                var resume = false
                while !resume {
                    stateLock.lock()
                    let stop = cancelled || failed
                    let pending = pendingSeekSegment ?? activationSeekSegment
                    stateLock.unlock()
                    if stop { break readLoop }
                    if pending != nil {
                        // Leave it queued; the control block at the top of the
                        // loop performs the restart.
                        resume = true
                        break
                    }
                    usleep(200_000)
                }
                continue
            }
            if ret == SWIFT_AVERROR_EXIT { break }
            if ret < 0 {
                // A seek reopens FFmpeg's http connection, so restarting at the current segment is a
                // full reconnect. Three tries; after them a VOD source retries in session, live fails.
                var recovered = false
                stateLock.lock()
                // Recovery seeks the input; a live source has nowhere to seek to.
                let allowRecovery = !cancelled && !failed && !config.isLive
                if allowRecovery { recovering = true }
                stateLock.unlock()
                if allowRecovery {
                    for attempt in 1...3 {
                        stateLock.lock()
                        let aborted = cancelled || failed
                        stateLock.unlock()
                        if aborted { break }
                        NSLog("[LocalRemuxer] Input read error (%@), recovery attempt %d/3 at segment %d", averr(ret), attempt, producingSegment)
                        if restart(at: producingSegment, failOnSeekError: false) {
                            recovered = true
                            break
                        }
                        Thread.sleep(forTimeInterval: 2)
                    }
                    stateLock.lock()
                    recovering = false
                    stateLock.unlock()
                }
                if recovered {
                    NSLog("[LocalRemuxer] Input recovered at segment %d", producingSegment)
                    continue
                }
                if allowRecovery {
                    retrySource(because: "read_frame: \(averr(ret))")
                } else {
                    if config.isLive { _ = noteLiveInputLost() }
                    fail("read_frame: \(averr(ret))")
                }
                break
            }
            defer { av_packet_unref(pkt) }
            inputBytesSinceLog += Int64(pkt.pointee.size)
            bytesInSegment += Int64(pkt.pointee.size)
            // The queued packet crossed the wire before the loop; handing it over took no read time.
            if !fromQueue { noteSourceRead(bytes: Int64(pkt.pointee.size), seconds: readTook) }
            // A playlist input reads its segments through sub-contexts, so its packets count the bytes; any
            // other input's IO counter is the count, and already holds the packets the probe buffered.
            let ioRead = playlistInput ? nil : input.pointee.pb.map { pulledBase + $0.pointee.bytes_read }
            stateLock.lock()
            if let ioRead { pulledBytes = max(pulledBytes, ioRead) } else { pulledBytes += Int64(pkt.pointee.size) }
            stateLock.unlock()

            // How far the source has actually been read: the subtitle decoders'
            // "we stopped knowing here" marker on the next seek, and what the
            // app polls to decide it has enough manifest to stop asking.
            //
            // Under the lock because the HTTP queue reads it now
            // (subtitleCueManifest, and the WebVTT segment writer's wait), and
            // only for files carrying subtitle tracks this engine can decode, which is
            // the only reason it is tracked at all.
            if !subtitleIdentity.isEmpty, pkt.pointee.pts != SWIFT_AV_NOPTS_VALUE,
               let packetStream = input.pointee.streams[Int(pkt.pointee.stream_index)] {
                let seconds = Double(pkt.pointee.pts) * av_q2d(packetStream.pointee.time_base)
                stateLock.lock()
                if seconds > demuxedUpTo { demuxedUpTo = seconds }
                readSpanFrom = min(readSpanFrom ?? seconds, seconds)
                if seconds > readSpanUpTo { readSpanUpTo = seconds }
                if config.isLive, !awaitingKeyframe {
                    let output = seconds - Double(timelineAnchorUs) / Double(SWIFT_AV_TIME_BASE)
                    if output > demuxedUpToOutput { demuxedUpToOutput = output }
                }
                stateLock.unlock()
            }
            if let speechReader, pkt.pointee.stream_index == speechReader.streamIndex { speechReader.feed(pkt) }

            // Harvested where the image ones are: the guard below drops every
            // subtitle packet, and a cue's time is its own PTS.
            let subtitleIndex = subtitleIdentity[pkt.pointee.stream_index]
            if let textDecoder = subtitleIndex.flatMap({ textSubtitles[$0] }) {
                let decodeStarted = Date()
                textDecoder.handle(packet: pkt)
                subtitleSecondsInSegment += Date().timeIntervalSince(decodeStarted)
                continue
            }

            // Image subtitles are harvested here, before the routing guard
            // below drops them. They never enter a rendition (AVPlayer cannot
            // decode a bitmap subtitle), so they are decoded to PNGs and a
            // display-set manifest the app draws itself. Keep decoding while
            // waiting for the keyframe. Only publication needs the live clock.
            if let subtitleDecoder = subtitleIndex.flatMap({ imageSubtitles[$0] }) {
                let decodeStarted = Date()
                subtitleDecoder.handle(packet: pkt)
                subtitleSecondsInSegment += Date().timeIntervalSince(decodeStarted)
                continue
            }

            // Route to the rendition carrying this input stream. A stream no
            // rendition wants (an unselected audio track, subtitles) is simply
            // dropped.
            guard let rendition = builtRenditions.first(where: { $0.streamMap[pkt.pointee.stream_index] != nil }),
                  var outIndex = rendition.streamMap[pkt.pointee.stream_index],
                  var ctx = rendition.ctx,
                  let inStream = input.pointee.streams[Int(pkt.pointee.stream_index)],
                  var outStream = ctx.pointee.streams[Int(outIndex)] else { continue }

            let isVideo = hasVideo && pkt.pointee.stream_index == videoIn
            // An inactive track's packets are demuxed with the rest and go no further: no decode,
            // no encode, no mux, until a pick or the ramp brings the track up.
            if !isVideo, !rendition.active { continue }
            var isKey = pkt.pointee.flags & SWIFT_AV_PKT_FLAG_KEY != 0
            if isVideo, isKey, !awaitingKeyframe, let map = byteMap, pkt.pointee.pts != SWIFT_AV_NOPTS_VALUE {
                map.record(pos: pkt.pointee.pos, seconds: Double(pkt.pointee.pts) * av_q2d(inStream.pointee.time_base))
            }
            // Which stream drives the timeline: video where there is one, the
            // carried audio track otherwise. Anchoring and segment boundaries
            // both key off it, so an audio-only session cuts on its own packets
            // instead of waiting forever for a video keyframe that never comes.
            let isTimingStream = hasVideo ? isVideo : pkt.pointee.stream_index == audioIndices.first

            // The picture ends the item: audio past its last frame is not written. A frame read past
            // the container's track length means the length was wrong, and then nothing is cut.
            if let end = pictureSourceEnd, pkt.pointee.pts != SWIFT_AV_NOPTS_VALUE {
                let seconds = Double(pkt.pointee.pts) * av_q2d(inStream.pointee.time_base)
                if isVideo, seconds > end + Self.trackEndSlack {
                    NSLog("[LocalRemuxer] a frame at %.3fs is past the picture's recorded end (%.3fs): its audio is kept", seconds, end)
                    pictureSourceEnd = nil
                    audioSourceEnds = [:]
                } else if !isVideo, seconds >= end {
                    continue
                }
            }

            // Drop everything until the packet that opens this generation, then
            // place it on the session timeline. The anchor is whatever
            // generation 0 established and never moves, so the opening packet
            // keeps its true source time instead of being relabelled onto the
            // requested segment's boundary.
            // Live splice: the timing stream's PTS stepping back or past the gap limit, or a keyframe by which lost
            // audio is back, rolls a generation on this packet.
            if config.isLive && isTimingStream && !awaitingKeyframe, pkt.pointee.pts != SWIFT_AV_NOPTS_VALUE {
                let ptsUs = av_rescale_q(pkt.pointee.pts, inStream.pointee.time_base, microTb)
                let restamping = hlsFeed?.isRestamping() ?? false
                // When the feed re-stamps, every discontinuity is continuous and the roll is driven by its
                // recorded boundary, or by the end of a hole it served past. Otherwise (served through, or a
                // single muxed TS such as TOMO_LIVE_SOURCE) a backward step or a jump past the gap limit still rolls.
                let feedCrossing = restamping ? hlsFeed?.discontinuityStartsMicros().last { $0 > liveFeedRolledThroughUs && $0 <= ptsUs } : nil
                let holeCrossing = restamping && isKey
                    ? hlsFeed?.holeEndsMicros().last { $0 > liveHolesRolledThroughUs && $0 <= ptsUs + Self.liveHoleSlackUs } : nil
                if let last = lastTimingPtsUs {
                    let delta = ptsUs - last
                    let gapLimit = Self.liveGapLimitUs(longestCut: longestLiveCut, segmentSeconds: config.liveSegmentSeconds)
                    let stepped = !restamping && (delta < -1_000_000 || delta > gapLimit)
                    let audioHole = !stepped && isKey && !restamping && (liveAudioHole || audioResumesAfterHole(by: ptsUs))
                    if feedCrossing != nil || holeCrossing != nil || stepped || audioHole {
                        if let feedCrossing {
                            NSLog("[LocalRemuxer] Live discontinuity: rolling generation at %.3fs (segment %d)", Double(feedCrossing) / 1e6, currentSegment)
                            liveFeedRolledThroughUs = feedCrossing
                            adoptsSetupAtOpen = true
                        } else if let holeCrossing {
                            NSLog("[LocalRemuxer] Live hole: rolling generation at %.3fs (segment %d)", Double(holeCrossing) / 1e6, currentSegment)
                        } else if audioHole {
                            NSLog("[LocalRemuxer] Live hole: the audio lost media, rolling generation at %.3fs (segment %d)", Double(ptsUs) / 1e6, currentSegment)
                        } else {
                            NSLog("[LocalRemuxer] Live splice: timing PTS stepped %.3fs at segment %d", Double(delta) / 1e6, currentSegment)
                        }
                        guard rollGeneration() else { break }
                        // The roll rebuilt every muxer: this packet may open the new generation
                        // and must reach the fresh one, never the freed context bound above.
                        guard let freshIndex = rendition.streamMap[pkt.pointee.stream_index],
                              let freshCtx = rendition.ctx,
                              let freshOut = freshCtx.pointee.streams[Int(freshIndex)] else { continue }
                        outIndex = freshIndex
                        ctx = freshCtx
                        outStream = freshOut
                    } else {
                        liveCutStepUs = max(liveCutStepUs, delta)
                    }
                }
                if isKey {
                    if let lastKey = lastKeyframeUs, ptsUs > lastKey {
                        let gap = Double(ptsUs - lastKey) / Double(SWIFT_AV_TIME_BASE)
                        stateLock.lock()
                        if gap > maxKeyframeGapSeconds { maxKeyframeGapSeconds = gap }
                        stateLock.unlock()
                    }
                    lastKeyframeUs = ptsUs
                }
                lastTimingPtsUs = ptsUs
            }

            if awaitingKeyframe {
                // A sync table that missed its keyframes leaves them unflagged: the read finds them in
                // the NAL units, the last one at or before the target first, else the first one after.
                if var scan = keyframeScan, isVideo, pkt.pointee.pts != SWIFT_AV_NOPTS_VALUE, let par = inStream.pointee.codecpar {
                    let ptsUs = av_rescale_q(pkt.pointee.pts, inStream.pointee.time_base, microTb)
                    let opens = isKey || RandomAccessPacket.opens(pkt, hevc: par.pointee.codec_id == AV_CODEC_ID_HEVC,
                                                                 lengthSize: RandomAccessPacket.lengthSize(par))
                    if !scan.opensNext, ptsUs <= scan.targetUs {
                        if opens { scan.lastUs = ptsUs }
                        keyframeScan = scan
                        continue
                    }
                    if !scan.opensNext {
                        scan.opensNext = true
                        keyframeScan = scan
                        if let last = scan.lastUs {
                            let back = last - Int64(SWIFT_AV_TIME_BASE)
                            guard avformat_seek_file(input, -1, Int64.min, back, back, SWIFT_AVSEEK_FLAG_BACKWARD | SWIFT_AVSEEK_FLAG_ANY) >= 0 else {
                                fail("seek for segment \(generationRequestSegment) landed short and the seek back to its keyframe failed")
                                break
                            }
                            restartLinkSample()
                            continue
                        }
                    }
                    if opens {
                        pkt.pointee.flags |= SWIFT_AV_PKT_FLAG_KEY
                        isKey = true
                        keyframeScan = nil
                        scanOpened = true
                        NSLog("[LocalRemuxer] keyframe read at %.2fs for segment %d, unlisted by the index",
                              Double(ptsUs) / Double(SWIFT_AV_TIME_BASE), generationRequestSegment)
                    } else if ptsUs > scan.untilUs {
                        fail("seek for segment \(generationRequestSegment) landed short and no keyframe follows within \(Int(Self.keyframeScanSeconds))s of it")
                        break
                    }
                }
                // Every audio frame is independently decodable, so any packet of
                // the timing stream opens an audio-only generation.
                if !(isTimingStream && (isKey || !hasVideo)) { continue }
                let anchorSource = pkt.pointee.pts != SWIFT_AV_NOPTS_VALUE ? pkt.pointee.pts : pkt.pointee.dts
                guard anchorSource != SWIFT_AV_NOPTS_VALUE else { continue }
                let keyframeUs = av_rescale_q(anchorSource, inStream.pointee.time_base, microTb)
                // A source timeline more than 120s behind what was carried is a restarted one, taken as it comes.
                if config.isLive, let carried = liveCarriedThroughUs, keyframeUs <= carried, carried - keyframeUs < 120_000_000 { continue }
                liveCarriedThroughUs = nil
                if config.isLive {
                    var setupChanged = false
                    if adoptsSetupAtOpen {
                        adoptsSetupAtOpen = false
                        setupChanged = isVideo && rendition.videoTranscoder == nil && adoptParameterSets(of: pkt, on: inStream)
                    }
                    if generation > 0, adoptAdtsSetups(opening: pkt) { setupChanged = true }
                    if setupChanged {
                        guard rebuildRenditions() else { break }
                        guard let freshIndex = rendition.streamMap[pkt.pointee.stream_index],
                              let freshCtx = rendition.ctx,
                              let freshOut = freshCtx.pointee.streams[Int(freshIndex)] else { continue }
                        outIndex = freshIndex
                        ctx = freshCtx
                        outStream = freshOut
                    }
                    // Generation 0 opens the timeline at 0; a rolled generation continues where
                    // the spliced segment ended, so tfdt stays monotonic across the MAP change.
                    // The keyframe's decode time opens it, so the keyframe and the frames decoded before
                    // its presentation keep a DTS at or past zero and are written.
                    let decodeUs = pkt.pointee.dts != SWIFT_AV_NOPTS_VALUE
                        ? min(keyframeUs, av_rescale_q(pkt.pointee.dts, inStream.pointee.time_base, microTb)) : keyframeUs
                    let anchor = decodeUs - liveResumeUs
                    sessionAnchorUs = sessionAnchorUs ?? anchor
                    timelineAnchorUs = anchor
                    stateLock.lock()
                    // Video output = provider PTS + feed offset - generation anchor. Even a feed
                    // starting at zero can shift when a splice resumes at the previous video end.
                    let feedZero = Double(anchor) / Double(SWIFT_AV_TIME_BASE)
                    sessionAnchorSeconds = feedZero
                    liveSourceAnchorSeconds = liveHlsFeed?.videoReStampOffset(atMicros: keyframeUs).map { feedZero - Double($0) / 90_000 }
                    liveGenerationStarts[currentSegment] = generation
                    let openSeconds = Double(keyframeUs - anchor) / Double(SWIFT_AV_TIME_BASE)
                    recordLiveStartLocked(currentSegment, seconds: openSeconds)
                    stateLock.unlock()
                    for decoder in imageSubtitles.values {
                        decoder.openLiveGeneration(offset: feedZero, firstFrame: openSeconds)
                    }
                    segmentOpenSeconds = openSeconds
                    partialOpenSegment = -1
                    lastTimingPtsUs = keyframeUs
                    liveHolesRolledThroughUs = keyframeUs + Self.liveHoleSlackUs
                    // The discontinuity a generation opens in is already rolled: only a later one rolls.
                    if let feed = hlsFeed, feed.isRestamping() {
                        liveFeedRolledThroughUs = feed.discontinuityStartsMicros().last { $0 <= keyframeUs } ?? 0
                    }
                    lastKeyframeUs = keyframeUs
                    awaitingKeyframe = false
                    if generation == 0 { mark("first_keyframe") }
                } else {
                // The session's FIRST generation sets this anchor, so it has to open at
                // position 0: seek before it and every later segment is labelled by the offset.
                let firstGeneration = sessionAnchorUs == nil
                var anchor = sessionAnchorUs ?? keyframeUs
                // A copy opens on the keyframe's decode time, as live does: a keyframe decoded before it is
                // presented (B-frames in MP4 and MPEG-TS) keeps a DTS at zero and is written. Beside rungs only
                // once their grid is let go, since theirs start at the keyframe's presentation.
                if firstGeneration, keyframeCopy, pkt.pointee.dts != SWIFT_AV_NOPTS_VALUE {
                    anchor = min(keyframeUs, av_rescale_q(pkt.pointee.dts, inStream.pointee.time_base, microTb))
                }
                if firstGeneration, keyframeCopy, let entries = gridKeyframes {
                    onKeyframeGrid = adoptKeyframeGrid(entries, anchorUs: anchor, indexPoints: gridIndexPoints)
                }
                if firstGeneration, !config.tiers.isEmpty, !onKeyframeGrid { anchor = keyframeUs }
                if firstGeneration { openingLeadUs = keyframeUs - anchor }
                sessionAnchorUs = anchor
                timelineAnchorUs = anchor
                // The segment writer holds cues in source time, owes output time.
                stateLock.lock()
                sessionAnchorSeconds = Double(anchor) / Double(SWIFT_AV_TIME_BASE)
                let seekBeforeCut = firstGeneration && scheduleResumeLocked()
                stateLock.unlock()
                if seekBeforeCut { continue }
                let openingLead = Double(openingLeadUs) / Double(SWIFT_AV_TIME_BASE)
                let gridSlack = onKeyframeGrid ? keyframeGridTolerance : 0

                // The generation opens where the keyframe actually is, not
                // where the request was. avformat_seek_file ran BACKWARD
                // bounded by the requested segment's start, so this is at or
                // before it and that segment still ends up fully covered.
                let openSeconds = Double(keyframeUs - anchor) / Double(SWIFT_AV_TIME_BASE)
                let openSegment = segmentIndex(atSeconds: openSeconds + gridSlack)
                // Opening on the segment's own keyframe is whole: that keyframe presents the opening lead after
                // segment 0's start, and a keyframe grid's index and packet times may differ by the slack.
                let opensLate = openSeconds > segmentStartSeconds(openSegment) + openingLead + gridSlack
                // An index seek that landed further before its segment than the slack has no nearer
                // keyframe in the demuxer's table: the read seeks to any sample before the target and
                // opens on a keyframe its NAL units name, instead of reading forward to the segment from here.
                if let targetUs = indexSeekTargetUs, byteSeek == nil, keyframeScan == nil,
                   Double(targetUs - keyframeUs) / Double(SWIFT_AV_TIME_BASE) > Self.byteSeekSlack {
                    let short = Double(targetUs - keyframeUs) / Double(SWIFT_AV_TIME_BASE)
                    let containerStartUs = input.pointee.start_time == SWIFT_AV_NOPTS_VALUE ? 0 : input.pointee.start_time
                    let from = max(containerStartUs, targetUs - Int64(Self.keyframeScanBackSeconds * Double(SWIFT_AV_TIME_BASE)))
                    guard avformat_seek_file(input, -1, Int64.min, from, from, SWIFT_AVSEEK_FLAG_BACKWARD | SWIFT_AVSEEK_FLAG_ANY) >= 0 else {
                        fail("seek for segment \(generationRequestSegment) landed \(Int(short))s before it and a seek to any sample near it failed")
                        break
                    }
                    restartLinkSample()
                    keyframeScan = (targetUs, targetUs + Int64(Self.keyframeScanSeconds * Double(SWIFT_AV_TIME_BASE)), nil, false)
                    NSLog("[LocalRemuxer] Seek for segment %d landed %.1fs before it: reading from %.0fs before the target for a keyframe",
                          generationRequestSegment, short, Double(targetUs - from) / Double(SWIFT_AV_TIME_BASE))
                    continue
                }
                // A byte-estimated seek that landed past its segment, or far before it, seeks again on a
                // map the landing just sharpened; after three tries FFmpeg's own search finds it.
                if let landing = byteSeek {
                    let landedSeconds = Double(keyframeUs) / Double(SWIFT_AV_TIME_BASE)
                    byteMap?.record(pos: pkt.pointee.pos, seconds: landedSeconds)
                    // Past the requested segment's start is late too: that opening would be withheld and restarted.
                    let late = openSegment > generationRequestSegment || (openSegment == generationRequestSegment && opensLate)
                    let early = landedSeconds < landing.target - Self.byteSeekSlack
                    if late || early {
                        if landing.tries < Self.byteSeekTries,
                           let pos = byteMap?.position(forSeconds: landing.target - Self.byteSeekLead * Double(landing.tries + 1)),
                           avformat_seek_file(input, -1, Int64.min, pos, pos, SWIFT_AVSEEK_FLAG_BYTE) >= 0 {
                            byteSeek = (landing.target, landing.tries + 1)
                            continue
                        }
                        if late {
                            byteSeek = nil
                            let ts = Int64(landing.target * Double(SWIFT_AV_TIME_BASE))
                            guard avformat_seek_file(input, -1, Int64.min, ts, ts, SWIFT_AVSEEK_FLAG_BACKWARD) >= 0 else {
                                fail("seek for segment \(generationRequestSegment) failed after byte estimates")
                                break
                            }
                            continue
                        }
                    }
                    NSLog("[LocalRemuxer] Byte seek for segment %d landed %.2fs before its target in %d seek(s)",
                          generationRequestSegment, landing.target - landedSeconds, landing.tries)
                    byteSeek = nil
                }
                if openSegment > generationRequestSegment {
                    // A keyframe read past the requested segment: the next restart seeks earlier, as
                    // one that opened past its start does, until the lookback is spent.
                    if scanOpened, Self.withholdsPartialOpen(partialOpens: (partialOpens[generationRequestSegment] ?? 0) + 1) {
                        partialOpens[generationRequestSegment, default: 0] += 1
                        lateOpenRestart = generationRequestSegment
                        scanOpened = false
                        NSLog("[LocalRemuxer] keyframe for segment %d read in segment %d: seeking earlier", generationRequestSegment, openSegment)
                        continue
                    }
                    // Only reachable through a defective index that seeks past
                    // the target. Producing from here would stamp the wrong
                    // content with the requested segment's timestamps, so die
                    // fast and let the app fall back to the server transcode,
                    // exactly as a failed seek does.
                    fail("seek for segment \(generationRequestSegment) landed in segment \(openSegment)")
                    break
                }
                currentSegment = openSegment
                stateLock.lock()
                for track in audioTracks where track.active { track.audioSegment = openSegment }
                stateLock.unlock()
                generationOpenSeconds = openSeconds
                let partial = opensLate
                if partial { partialOpens[openSegment, default: 0] += 1 }
                let opens = partialOpens[openSegment] ?? 0
                partialOpenSegment = partial && Self.withholdsPartialOpen(partialOpens: opens) ? openSegment : -1
                if partial && partialOpenSegment < 0 {
                    NSLog("[LocalRemuxer] segment %d opened past its start %d times, published short at the head", openSegment, opens)
                }
                // Now, not at the waiter's re-assert 2s later (measured 2.0s vs 0.8s between restarts).
                if partialOpenSegment == generationRequestSegment, openSegment > 0 { lateOpenRestart = openSegment }
                awaitingKeyframe = false
                scanOpened = false
                }
            }

            // Rebase onto the output timeline.
            let offsetInTb = av_rescale_q(timelineAnchorUs, microTb, inStream.pointee.time_base)
            if pkt.pointee.pts != SWIFT_AV_NOPTS_VALUE { pkt.pointee.pts -= offsetInTb }
            if pkt.pointee.dts != SWIFT_AV_NOPTS_VALUE { pkt.pointee.dts -= offsetInTb }
            if isVideo, !config.isLive, pkt.pointee.pts != SWIFT_AV_NOPTS_VALUE {
                let end = pkt.pointee.pts + max(0, pkt.pointee.duration)
                pictureReadEnd = max(pictureReadEnd, Double(end) * av_q2d(inStream.pointee.time_base))
            }
            // A track carried on with silence takes no late packet of its own.
            if !isVideo, rendition.silenced { continue }

            // Live: where the timing stream's output time ends, so a splice resumes there.
            if config.isLive && isTimingStream, pkt.pointee.pts != SWIFT_AV_NOPTS_VALUE {
                let outUs = av_rescale_q(pkt.pointee.pts, inStream.pointee.time_base, microTb)
                var durationUs = pkt.pointee.duration > 0 ? av_rescale_q(pkt.pointee.duration, inStream.pointee.time_base, microTb) : 0
                if durationUs <= 0 {
                    let fps = av_q2d(inStream.pointee.avg_frame_rate)
                    durationUs = fps > 0 ? Int64(1_000_000 / fps) : 40_000
                }
                lastOutputEndUs = max(lastOutputEndUs, outUs + durationUs)
            }

            // Video through the transcoder: decode → VideoToolbox H.264.
            // Segment boundaries are cut on ENCODED packets (the encoder
            // runs a few frames behind the input, so cutting on input PTS
            // would put the wrong frames in the fragment), and the transcoder
            // makes the decoded frame that crosses the boundary the IDR. Input
            // packets are never dropped for negative DTS here: the decoder needs
            // them, and VideoTranscoder drops pre-anchor frames itself.
            if isVideo, let videoTranscoder = rendition.videoTranscoder {
                var writeError: Int32 = 0
                var partFailed = false
                videoTranscoder.process(packet: pkt, segmentStartsAt: nextBoundarySeconds()) { encoded in
                    guard writeError == 0, !partFailed else { return }
                    if encoded.pointee.pts != SWIFT_AV_NOPTS_VALUE {
                        let seconds = Double(encoded.pointee.pts) * av_q2d(videoTranscoder.encoderTimeBase)
                        let boundary = nextBoundarySeconds()
                        if seconds >= boundary && seconds > 0 && currentSegment + 1 < segmentCount {
                            if config.isLive { noteLiveCut(atOutputSeconds: seconds) } else { padSilence(upTo: boundary, atEnd: false) }
                            finishSegment(currentSegment)
                            currentSegment += 1
                            stateLock.lock()
                            // Floored at the requested segment: a generation
                            // that opened on an earlier keyframe must not
                            // advertise a position behind what it was asked
                            // for, or the waiter on that segment would keep
                            // re-asserting its seek and restart the pipeline
                            // onto the same keyframe forever.
                            producingSegment = max(currentSegment, generationRequestSegment)
                            stateLock.unlock()
                        }
                    }
                    // A segment the primary holds (a restart behind the producer for a pick) takes no
                    // encoded packet: the frames keep the encoder fed, and the output goes no further.
                    stateLock.lock()
                    let held = rendition.completed.contains(currentSegment) || rendition.writing.contains(currentSegment)
                    stateLock.unlock()
                    if held {
                        rendition.heldIn = currentSegment
                        return
                    }
                    rendition.prepareVideoPacket(encoded, from: videoTranscoder.encoderTimeBase,
                                                 to: outStream.pointee.time_base, index: outIndex)
                    if lowLatency {
                        let fps = av_q2d(inStream.pointee.avg_frame_rate)
                        if !cutPart(before: encoded, in: rendition, timeBase: outStream.pointee.time_base, clock: true,
                                    independent: encoded.pointee.flags & SWIFT_AV_PKT_FLAG_KEY != 0, frameSeconds: fps > 0 ? 1 / fps : 0.04) {
                            partFailed = true
                            return
                        }
                    }
                    let w = av_write_frame(ctx, encoded)
                    if w < 0 { writeError = w }
                }
                if partFailed { break }
                if videoTranscoder.failed {
                    fail("video transcode failed (pixel format or encoder rejection)")
                    break
                }
                if writeError < 0 {
                    fail("write_frame (video): \(averr(writeError))")
                    break
                }
                continue
            }

            // Drop anything landing before the output timeline's zero. Video:
            // a leading B-frame can carry a DTS just behind the anchor; it
            // belongs to the previous GOP and would break the muxer's
            // monotonic-DTS requirement. Copied audio: the first packet of an
            // AAC-in-MKV stream is the encoder's priming frame at a NEGATIVE
            // timestamp; fed raw to the mp4 muxer, its per-track shift
            // desyncs the track and stamps a bogus first-sample duration that
            // CoreMedia's HLS validator rejects wholesale (-12927 on HEVC
            // files, found by the HDR10 harness run; ffmpeg's CLI avoids it
            // by globally shifting all input timestamps instead). An anchor on
            // the opening keyframe's decode time moves audio's floor to where
            // that keyframe is presented.
            if pkt.pointee.dts != SWIFT_AV_NOPTS_VALUE,
               pkt.pointee.dts < (isVideo ? 0 : av_rescale_q(openingLeadUs, microTb, inStream.pointee.time_base)) { continue }

            if config.isLive, hasVideo, !isVideo, pkt.pointee.pts != SWIFT_AV_NOPTS_VALUE {
                let startUs = av_rescale_q(pkt.pointee.pts, inStream.pointee.time_base, microTb) + timelineAnchorUs
                if let endUs = liveAudioEndsUs[pkt.pointee.stream_index], startUs - endUs >= Self.liveHoleUs { liveAudioHole = true }
                liveAudioEndsUs[pkt.pointee.stream_index] = startUs + av_rescale_q(max(0, pkt.pointee.duration), inStream.pointee.time_base, microTb)
            }

            // Segment boundary: close the fragment on the first video packet
            // at or past the next segment's start time.
            //
            // On the fixed grid deliberately NOT keyframe-gated. Files whose keyframes are
            // sparser than the segment length (a 10s GOP against 6s segments)
            // would otherwise skip whole segment indices, and every skipped
            // index is a hard 404 for a segment the playlist promises. Closing
            // on the boundary and advancing exactly one segment guarantees
            // every declared index gets written.
            //
            // The keyframe grid's boundaries are the source's own keyframes, so the cut waits for
            // the keyframe; a boundary passed with none (an index that misplaced one) cuts anyway,
            // so that index is still written.
            //
            // Live is the exception: this block sees only copied video and audio (transcoded
            // video cuts on its own encoded stream above and never falls through). A copied
            // segment MUST open on a keyframe (Apple authoring spec 7.4), so a live cut waits
            // for the next keyframe past the target: a source keyframe interval longer than the
            // target yields a longer segment, never a mid-GOP cut that leaves the next segment
            // undecodable. TARGETDURATION is frozen from the first real segment (livePlaylist)
            // with a keyframe interval of headroom, so it accommodates them. Audio-only carries
            // no video, so every packet is a keyframe and the cut lands on the target.
            if isTimingStream && pkt.pointee.pts != SWIFT_AV_NOPTS_VALUE {
                let seconds = Double(pkt.pointee.pts) * av_q2d(inStream.pointee.time_base)
                let boundary = nextBoundarySeconds()
                let cutAllowed = config.isLive ? isKey : currentSegment + 1 < segmentCount
                let reaches = onKeyframeGrid
                    ? (isKey ? seconds >= boundary - keyframeGridTolerance : seconds >= boundary + keyframeGridTolerance)
                    : seconds >= boundary
                if onKeyframeGrid, reaches, !isKey, cutAllowed {
                    NSLog("[LocalRemuxer] no keyframe at segment %d's start (%.3fs): cut at %.3fs", currentSegment + 1, boundary, seconds)
                }
                if reaches && seconds > 0 && cutAllowed {
                    if config.isLive { noteLiveCut(atOutputSeconds: seconds) } else { padSilence(upTo: boundary, atEnd: false) }
                    finishSegment(currentSegment)
                    currentSegment += 1
                    stateLock.lock()
                    // Floored at the requested segment, same reason as the
                    // transcode path above.
                    producingSegment = max(currentSegment, generationRequestSegment)
                    stateLock.unlock()
                }
            }

            // A rendition that already holds this segment (a generation restarted behind the
            // producer for a pick) is not rewritten: its file stays, and its muxer's first write
            // lands at the first segment it lacks, continuing the same source packets. The Dolby
            // Vision rewrite below still runs: its context carries mapping state across frames.
            // Landing counts as held: a write that lands mid-segment must not flip this halfway through.
            stateLock.lock()
            let onDisk = rendition.audioSegment == nil && (rendition.completed.contains(currentSegment) || rendition.writing.contains(currentSegment))
            stateLock.unlock()
            if onDisk, !isVideo {
                rendition.heldIn = currentSegment
                continue
            }

            // Transcoded audio: the encoder emits its own packets on its own
            // clock, so the input packet is consumed rather than written.
            if !isVideo, let transcoder = rendition.transcoder {
                var writeError: Int32 = 0
                var partFailed = false
                let encodeStarted = Date()
                defer { audioSecondsInSegment += Date().timeIntervalSince(encodeStarted) }
                transcoder.process(packet: pkt) { encoded in
                    guard writeError == 0, !partFailed else { return }
                    av_packet_rescale_ts(encoded, transcoder.encoderTimeBase, outStream.pointee.time_base)
                    encoded.pointee.stream_index = outIndex
                    encoded.pointee.pos = -1
                    rendition.repairTimestamps(encoded, streamIndex: outIndex)
                    guard acceptsAudioPacket(encoded, in: rendition, timeBase: outStream.pointee.time_base) else { return }
                    rendition.noteMuxZero(encoded, timeBase: outStream.pointee.time_base)
                    rendition.noteBaseDts(streamIndex: outIndex, dts: encoded.pointee.dts)
                    let end = Double(encoded.pointee.pts + max(0, encoded.pointee.duration)) * av_q2d(outStream.pointee.time_base)
                    if lowLatency, !cutPart(before: encoded, in: rendition, timeBase: outStream.pointee.time_base,
                                            clock: !carriesVideo(rendition), independent: true, frameSeconds: 0) {
                        partFailed = true
                        return
                    }
                    let w = av_write_frame(ctx, encoded)
                    if w < 0 { writeError = w } else { rendition.audioEndSeconds = end }
                }
                if partFailed { break }
                if writeError < 0 {
                    fail("write_frame (audio): \(averr(writeError))")
                    break
                }
                continue
            }

            // Profile 7 to 8.1: the RPU is rewritten and the enhancement layer dropped, before
            // any timestamp work, so the packet the muxer sees is the one it will write.
            if isVideo, let converter = rendition.dolbyVision {
                let rewriteStarted = Date()
                let rewritten = converter.rewrite(packet: pkt)
                doviSecondsInSegment += Date().timeIntervalSince(rewriteStarted)
                if !rewritten {
                    fail("Dolby Vision rewrite rejected a malformed video packet")
                    break
                }
            }
            if onDisk {
                rendition.heldIn = currentSegment
                continue
            }

            // Choose once per complete GOP. A later switch regenerates the
            // missing primary from its keyframe through the ordinary seek path.
            if isVideo, canFeedSDR, !offeredSDR {
                offeredSDR = true
                if isKey, onKeyframeGrid, currentSegment != partialOpenSegment,
                   currentSegment > generationRequestSegment {
                    stateLock.lock()
                    let pipeline = sdrDemand == nil ? nil : sdrPipeline
                    stateLock.unlock()
                    let trailing = hasTrailingAudio()
                    packetInput = pipeline?.beginPackets(currentSegment, trailingAudio: trailing, mayWait: mayWaitForSDR)
                    if trailing, packetInput != nil { audioBoundary = pipeline }
                    directVideo = packetInput != nil
                }
                if primaryGap && !directVideo {
                    // movenc would otherwise extend the preceding fragment's
                    // decode timeline across the omitted GOPs.
                    rendition.freeMuxer()
                    guard buildMuxer(for: rendition, input: input, captureInit: { _ in }),
                          let rebuilt = rendition.ctx, let stream = rebuilt.pointee.streams[Int(outIndex)] else { break }
                    ctx = rebuilt
                    outStream = stream
                    primaryGap = false
                }
            }

            // An MP4 track holds one AAC setup: a live frame whose header names another is left out.
            if config.isLive, rendition.adtsStreams.contains(outIndex), let held = adtsHeaderSetups[pkt.pointee.stream_index],
               let setup = Self.adtsHeaderSetup(pkt), setup != held { continue }
            // The ADTS header (9 bytes with its CRC) is not part of an MP4 sample.
            if rendition.adtsStreams.contains(outIndex), pkt.pointee.size > 9, let data = pkt.pointee.data,
               data[0] == 0xFF, data[1] & 0xF0 == 0xF0 {
                let header = data[1] & 0x01 == 0 ? 9 : 7
                pkt.pointee.data = data + header
                pkt.pointee.size -= Int32(header)
            }

            av_packet_rescale_ts(pkt, inStream.pointee.time_base, outStream.pointee.time_base)
            pkt.pointee.stream_index = outIndex
            pkt.pointee.pos = -1
            rendition.repairTimestamps(pkt, streamIndex: outIndex)
            if !isVideo, rendition.precedesMuxZero(pkt, timeBase: outStream.pointee.time_base) { continue }
            guard acceptsAudioPacket(pkt, in: rendition, timeBase: outStream.pointee.time_base) else { continue }
            rendition.noteMuxZero(pkt, timeBase: outStream.pointee.time_base)
            rendition.noteBaseDts(streamIndex: outIndex, dts: pkt.pointee.dts)

            // Direct inputs use the same repaired MP4 clock as the copy.
            if isVideo, directVideo {
                if let input = packetInput, !input.append(pkt) {
                    EngineLog.rendition(dir, "sdr-seg\(currentSegment) packet input stopped reason=\(input.stoppedReason ?? "unknown")")
                    packetInput = nil
                }
                continue
            }
            let audioEnd = isVideo ? nil : Double(pkt.pointee.pts + max(0, pkt.pointee.duration)) * av_q2d(outStream.pointee.time_base)
            if lowLatency {
                let fps = av_q2d(inStream.pointee.avg_frame_rate)
                // The packet now has its output index (typically zero for split audio).
                // inputStreams still names the original demuxer streams.
                let clock = isVideo || (!carriesVideo(rendition) && inStream.pointee.index == rendition.inputStreams.first)
                guard cutPart(before: pkt, in: rendition, timeBase: outStream.pointee.time_base, clock: clock,
                              independent: !isVideo || isKey, frameSeconds: fps > 0 ? 1 / fps : 0.04) else { break }
            }
            let muxStarted = Date()
            ret = av_write_frame(ctx, pkt)
            muxSecondsInSegment += Date().timeIntervalSince(muxStarted)
            if ret < 0 {
                fail("write_frame: \(averr(ret))")
                break
            }
            if let audioEnd { rendition.audioEndSeconds = audioEnd }
        }
    }

    static func segmentWriteOrder(_ renditions: [Rendition], openingAudio: String?) -> [Rendition] {
        guard let openingAudio, let index = renditions.firstIndex(where: { $0.prefix == openingAudio }), index > 0 else { return renditions }
        var order = renditions
        let audio = order.remove(at: index)
        order.insert(audio, at: 0)
        return order
    }

    /// Writes a finished segment and completes it, on the writer queue. A segment the prune doomed
    /// meanwhile, or a stopped session's, leaves no file.
    func writeFinishedSegment(_ data: Data, for rendition: Rendition, index n: Int, bytes: Int, duration: Double) {
        let file = dir.appendingPathComponent(rendition.segmentName(n))
        stateLock.lock()
        let skip = cancelled || failed
        stateLock.unlock()
        if skip { return }
        let started = Date()
        do {
            try Self.writeSegment(data, lead: Self.stypBox, to: file)
        } catch {
            stateLock.lock()
            let stopped = cancelled
            stateLock.unlock()
            if !stopped { fail("write \(rendition.segmentName(n)): \(error.localizedDescription)") }
            return
        }
        // One lock with the retry state: a waiter woken by this segment reads a recovered source. The
        // rendition of that prefix now: a restart since the cut carried the bookkeeping to a new one.
        stateLock.lock()
        fileSecondsInSegment += Date().timeIntervalSince(started)
        let current = renditions.first { $0.prefix == rendition.prefix } ?? rendition
        current.writing.remove(n)
        let doomed = current.prunedWhileWriting.remove(n) != nil
        if let parts = rendition.liveParts.removeValue(forKey: n), !doomed {
            current.liveParts[n] = parts.map { LivePart(data: nil, size: $0.size, duration: $0.duration, independent: $0.independent) }
        }
        if !doomed {
            current.completed.insert(n)
            if current.prefix.isEmpty { directSDR.remove(n) }
            if config.isLive { renditionBitrates[current.prefix] = SegmentBitrates() }
            renditionBitrates[current.prefix, default: SegmentBitrates()].record(index: n, bytes: bytes, duration: duration)
        }
        sourceRetryAttempts = 0
        recovering = false
        let opening = config.isLive && !reportedFirstLiveSegment && !doomed && !failed && !cancelled && n >= firstRetainedSegment
        let audio = opening ? openingAudioPrefixLocked() : nil
        let firstLiveSegment: Bool
        if let audio {
            firstLiveSegment = renditions.first { $0.prefix.isEmpty }?.completed.contains(n) == true
                && renditions.first { $0.prefix == audio }?.completed.contains(n) == true
        } else {
            firstLiveSegment = opening && current.prefix.isEmpty
        }
        let firstVideo = current.prefix.isEmpty && audio != nil && liveAudioWaitStarted == nil
        if firstVideo { liveAudioWaitStarted = Date() }
        if firstLiveSegment { reportedFirstLiveSegment = true }
        stateLock.unlock()
        if config.isLive { signalParts() }
        if firstVideo && !firstLiveSegment {
            // Tiles do not request a playlist until first_segment. Bound the wait even without an HTTP client.
            segmentWriter.asyncAfter(deadline: .now() + Self.liveAudioWaitSeconds) { [weak self] in
                self?.expireLiveAudioWait()
            }
        }
        if firstLiveSegment {
            if let audio { NSLog("[LocalRemuxer] live %@ ready: video and %@ landed at segment %d", token, audio, n) }
            onStage?(["token": token, "stage": "first_segment", "elapsed": Date().timeIntervalSince(startedAt)])
        }
        if doomed { try? FileManager.default.removeItem(at: file) }
    }

    /// Runs on the segment writer, serialized with the last possible matching write.
    static let liveAudioWaitSeconds: Double = 20

    func expireLiveAudioWait() {
        stateLock.lock()
        let waiting = !cancelled && !failed && !reportedFirstLiveSegment && liveAudioWaitStarted != nil
        let audio = waiting ? openingAudioPrefixLocked() : nil
        stateLock.unlock()
        if let audio { fail("live opening audio \(audio) did not match video within \(Int(Self.liveAudioWaitSeconds))s") }
    }

    /// Drop segments that sit outside the window around the playhead, across
    /// every rendition.
    func pruneSegments(outside keep: ClosedRange<Int>) {
        stateLock.lock()
        let expired = directSDR.filter { !keep.contains($0) }
        directSDR.subtract(expired)
        var doomed: [(Rendition, [Int])] = []
        for rendition in renditions {
            let prunable = rendition.completed.filter { !keep.contains($0) && !rendition.standIns.contains($0) }
            // A segment still being written lands outside the window: the writer drops it on landing.
            rendition.prunedWhileWriting.formUnion(rendition.writing.filter { !keep.contains($0) })
            guard !prunable.isEmpty else { continue }
            rendition.completed.subtract(prunable)
            doomed.append((rendition, Array(prunable)))
        }
        stateLock.unlock()

        for n in expired {
            try? FileManager.default.removeItem(at: dir.appendingPathComponent("sdr-seg\(n).m4s"))
        }
        for (rendition, indices) in doomed {
            for n in indices {
                try? FileManager.default.removeItem(at: dir.appendingPathComponent(rendition.segmentName(n)))
                if rendition.prefix.isEmpty, !config.isLive {
                    try? FileManager.default.removeItem(at: dir.appendingPathComponent("sdr-seg\(n).m4s"))
                }
            }
        }

        if config.isLive {
            // A generation whose every segment left the window takes its init file and
            // its bookkeeping with it; generation 0's entry anchors the lookup and stays.
            stateLock.lock()
            let first = keep.lowerBound
            let current = liveGenerationStarts.filter { $0.key <= first }.values.max() ?? 0
            let stale = liveGenerationStarts.filter { $0.value > 0 && $0.value < current }
            liveDiscontinuitiesRemoved += stale.count
            for segment in stale.keys { liveGenerationStarts.removeValue(forKey: segment) }
            for n in liveDurations.keys where n < first { liveDurations.removeValue(forKey: n) }
            for n in liveDates.keys where n < first {
                liveDates.removeValue(forKey: n)
                liveProgramDates.removeValue(forKey: n)
                liveSubtitleDates.removeValue(forKey: n)
            }
            for n in liveSegmentStarts.keys where n < first { liveSegmentStarts.removeValue(forKey: n) }
            for n in liveSubtitleFirstAsked.keys where n < first { liveSubtitleFirstAsked.removeValue(forKey: n) }
            for rendition in renditions where !rendition.liveParts.isEmpty {
                rendition.liveParts = rendition.liveParts.filter { $0.key >= first }
            }
            if let windowStart = liveSegmentStarts[first] {
                textSubtitles.values.forEach { $0.dropCues(endingBefore: windowStart) }
            }
            let staleInits = stale.values.flatMap { generation in
                renditions.map { Self.liveInitName(prefix: $0.prefix, generation: generation) }
            }
            stateLock.unlock()
            for name in staleInits {
                try? FileManager.default.removeItem(at: dir.appendingPathComponent(name))
            }
            return
        }

        // Tier segments follow the same window on every rung; init files are never pruned.
        stateLock.lock()
        var prunablePerRung: [Int: Set<Int>] = [:]
        for (rung, materialized) in tierMaterialized {
            let prunable = materialized.filter { !keep.contains($0) }
            if !prunable.isEmpty {
                prunablePerRung[rung] = prunable
                tierMaterialized[rung] = materialized.subtracting(prunable)
            }
        }
        stateLock.unlock()
        for (rung, prunable) in prunablePerRung {
            for n in prunable {
                try? FileManager.default.removeItem(at: dir.appendingPathComponent("t\(rung)-seg\(n).m4s"))
            }
        }

        // Audio-lo renditions live on their own grid; keep the same TIME
        // window the video range spans (translated through both grids).
        let lowerTime = segmentStartSeconds(keep.lowerBound)
        let upperTime = segmentStartSeconds(keep.upperBound) + segmentDurationSeconds(keep.upperBound)
        stateLock.lock()
        var audioDoomed: [(Int, [Int])] = []
        for (key, materialized) in audioLoMaterialized {
            guard let segments = audioLoSegments[key], !segments.isEmpty else { continue }
            var starts: [Double] = []
            var acc = 0.0
            for seg in segments {
                starts.append(acc)
                acc += seg.duration
            }
            let prunable = materialized.filter { n in
                n < starts.count && (starts[n] + segments[n].duration < lowerTime || starts[n] > upperTime)
            }
            guard !prunable.isEmpty else { continue }
            audioLoMaterialized[key]?.subtract(prunable)
            audioDoomed.append((key, Array(prunable)))
        }
        stateLock.unlock()
        for (key, indices) in audioDoomed {
            for n in indices {
                try? FileManager.default.removeItem(at: dir.appendingPathComponent("\(serverAudioPrefix(key))-seg\(n).m4s"))
            }
        }
    }
}
