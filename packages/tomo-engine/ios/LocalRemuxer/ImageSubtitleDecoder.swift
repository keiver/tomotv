//
//  ImageSubtitleDecoder.swift
//  TomoTV
//
//  Turns an image-based subtitle stream (PGS, DVD/VobSub, DVB, XSUB) into timed
//  PNGs plus a manifest, so the app can draw them itself. AVPlayer has no bitmap
//  subtitle renderer, which is why these files used to be handed to the server
//  to be re-encoded with the subtitles burned in.
//
//  Packets come from the pipeline's existing read loop, which already demuxes
//  these streams and drops them, so harvesting costs no extra I/O.
//
//  THE MODEL IS EVENTS, NOT RANGES. Each display set supersedes the previous
//  one, and a set with no composition objects is an erase (T06: 44854 bytes at
//  6.256s, 30-byte erase at 10.927s). Storing {start, end} instead forced the
//  end to be back-filled from the NEXT set, which made a seek need an invented
//  duration to close whatever was still open.
//
//  File events keep absolute source time across seeks. Live events are mapped
//  to the output clock once the generation's opening keyframe is known.
//

import Foundation
import Libavcodec
import Libavformat
import Libavutil

// FFmpeg's macros don't survive the Clang importer.
private let SWIFT_AV_NOPTS_VALUE = Int64(bitPattern: 0x8000_0000_0000_0000)
private let SWIFT_AV_TIME_BASE_D = 1_000_000.0

/// Hard ceiling on images kept per stream. A feature-length film runs to roughly
/// 1,500 display sets; this is well clear of that while still bounding a
/// pathological track. Hitting it is logged rather than swallowed.
private let MAX_IMAGES_PER_STREAM = 4000

/// One drawable bitmap, positioned in the subtitle canvas's coordinate space
/// (which is NOT always the video's; see `canvasWidth`).
struct ImageSubtitleImage {
    let x: Int
    let y: Int
    let width: Int
    let height: Int
    /// File name inside the session directory, also its path on the loopback
    /// server.
    let file: String
}

/// One display set: everything on screen from `time` until the next event.
/// An empty `images` array is an erase: the format's own way of saying
/// "nothing from here".
struct ImageSubtitleEvent {
    let time: Double
    let images: [ImageSubtitleImage]
    /// Live expiry belongs to this page only. A replacement cancels it.
    var expires: Double? = nil
    /// Original timestamp before mapping to the live clock. Synthetic clears
    /// at a cut have no source timestamp and can always be replaced.
    var liveSourceTime: Double? = nil
}

/// One per session, shared by local and server decoders. Never call the bridge
/// under the decoder or session lock. A burst schedules one refresh per track.
final class ImageSubtitleChanges {
    private let lock = NSLock()
    private var observers: [Int: Int] = [:]
    private var pending: Set<Int> = []
    var emit: ((Int) -> Void)?

    func watch(_ index: Int, observing: Bool) {
        lock.lock()
        let count = observers[index, default: 0] + (observing ? 1 : -1)
        observers[index] = count > 0 ? count : nil
        lock.unlock()
        // Cover changes between the overlay's first fetch and registration.
        if observing { changed(index) }
    }

    func changed(_ index: Int) {
        lock.lock()
        let schedule = observers[index] != nil && pending.insert(index).inserted
        lock.unlock()
        guard schedule else { return }
        DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + .milliseconds(50)) { [weak self] in
            guard let self else { return }
            self.lock.lock()
            self.pending.remove(index)
            let listening = self.observers[index] != nil
            self.lock.unlock()
            if listening { self.emit?(index) }
        }
    }
}

final class ImageSubtitleDecoder {

    /// Formats decoded to bitmaps here, the set the app's `isImageBasedSubtitleCodec` names.
    /// Teletext is libzvbi's decoder drawing the page's subtitle rows; all five decoders are in
    /// the linked Libavcodec (checked by symbol, scripts/ffmpeg/linktest.c).
    static func handles(_ codecId: AVCodecID) -> Bool {
        switch codecId {
        case AV_CODEC_ID_HDMV_PGS_SUBTITLE, AV_CODEC_ID_DVD_SUBTITLE,
             AV_CODEC_ID_DVB_SUBTITLE, AV_CODEC_ID_XSUB, AV_CODEC_ID_DVB_TELETEXT:
            return true
        default:
            return false
        }
    }

    /// Teletext: the page's subtitle rows as one bitmap; its canvas is the page, not the video.
    private let isTeletext: Bool

    let streamIndex: Int32

    private var decoder: UnsafeMutablePointer<AVCodecContext>?
    /// PGS display sets can span several packets in Matroska. ffmpeg's CLI
    /// inserts `pgs_frame_merge` automatically for exactly this reason; without
    /// it the decoder reports "Failed to parse PGS segments" and yields nothing.
    private var bsf: UnsafeMutablePointer<AVBSFContext>?
    private var bsfPacket: UnsafeMutablePointer<AVPacket>?

    private let timeBase: AVRational
    private let dir: URL
    private let namePrefix: String

    // The decoder must see every row of a teletext page, including rows before
    // the first video keyframe. Hold decoded sets in source time until that
    // keyframe establishes the output clock. Only the pipeline thread feeds it.
    private var livePreroll: [ImageSubtitleEvent]?
    private var liveOpening: Double?
    private var sourceOffsetSeconds = 0.0

    private let lock = NSLock()
    private let changes: ImageSubtitleChanges?
    private let decoderID = UUID().uuidString
    private var revision = 0

    /// The revision and all renderable state are read under this same lock.
    private func changedLocked() {
        revision += 1
        changes?.changed(Int(streamIndex))
    }

    private func setCanvasLocked(width: Int, height: Int) {
        guard width != canvasWidth || height != canvasHeight else { return }
        canvasWidth = width
        canvasHeight = height
        changedLocked()
    }

    /// Display sets in source-time order.
    private var events: [ImageSubtitleEvent] = []
    /// Event times already recorded, in milliseconds, so a seek that re-reads a
    /// region appends nothing a second time.
    private var recordedTimes: Set<Int> = []
    private var imageCount = 0
    /// File names only count up: a live prune lowers imageCount, and a reused name overwrites a live PNG.
    private var nextImageOrdinal = 0
    private var cappedLogged = false
    /// The read loop reached the end of this stream, so the event list is final.
    /// The app stops polling the manifest once it sees this.
    private var finished = false

    /// Subtitle canvas size. PGS carries its own, and it is NOT the video size:
    /// T43's PGS stream declares 1280x720 over a 720x480 video. `codecpar`
    /// often leaves it at zero (T06, T85 and T86 all do), in which case it is
    /// only known once the decoder has seen a presentation composition, so this
    /// is re-read after every successful decode and falls back to the video's
    /// dimensions.
    ///
    /// Guarded by `lock`, like everything else the HTTP queue can see: the
    /// pipeline thread rewrites both after a decode while `manifestJSON` reads
    /// them. `private` rather than `private(set)` so that stays true; the only
    /// reader is inside this class, holding the lock.
    private var canvasWidth: Int
    private var canvasHeight: Int
    private var pageMeasured = false

    /// `reportedIndex` and `namePrefix` are for a stream read from somewhere other than the source,
    /// where its own index is not the track's and its files must not share the demuxer's names.
    init?(stream: UnsafeMutablePointer<AVStream>, fallbackWidth: Int, fallbackHeight: Int, dir: URL, reportedIndex: Int32? = nil,
          namePrefix prefix: String? = nil, changes: ImageSubtitleChanges? = nil) {
        guard let params = stream.pointee.codecpar, Self.handles(params.pointee.codec_id) else { return nil }

        streamIndex = reportedIndex ?? stream.pointee.index
        timeBase = stream.pointee.time_base
        isTeletext = params.pointee.codec_id == AV_CODEC_ID_DVB_TELETEXT
        self.dir = dir
        self.changes = changes
        namePrefix = prefix ?? "pgs\(stream.pointee.index)"
        canvasWidth = params.pointee.width > 0 ? Int(params.pointee.width) : fallbackWidth
        canvasHeight = params.pointee.height > 0 ? Int(params.pointee.height) : fallbackHeight

        guard let codec = avcodec_find_decoder(params.pointee.codec_id),
              let ctx = avcodec_alloc_context3(codec) else {
            NSLog("[ImageSubtitle] no decoder for codec id %d", params.pointee.codec_id.rawValue)
            return nil
        }
        decoder = ctx
        guard avcodec_parameters_to_context(ctx, params) >= 0 else {
            NSLog("[ImageSubtitle] parameters_to_context failed for stream %d", stream.pointee.index)
            return nil
        }
        // Without this, avcodec_decode_subtitle2 leaves AVSubtitle.pts at
        // AV_NOPTS_VALUE and every event would land at zero.
        ctx.pointee.pkt_timebase = timeBase
        // Only the pages flagged as subtitles: a teletext service also carries news and index
        // pages, which `*` would draw over the picture.
        var opts: OpaquePointer? = nil
        if isTeletext { av_dict_set(&opts, "txt_page", "subtitle", 0) }
        let opened = avcodec_open2(ctx, codec, &opts)
        av_dict_free(&opts)
        guard opened >= 0 else {
            NSLog("[ImageSubtitle] failed to open decoder for stream %d", stream.pointee.index)
            return nil
        }

        if params.pointee.codec_id == AV_CODEC_ID_HDMV_PGS_SUBTITLE {
            setUpFrameMergeFilter(params: params)
        }
    }

    deinit {
        if decoder != nil { avcodec_free_context(&decoder) }
        if bsf != nil { av_bsf_free(&bsf) }
        if bsfPacket != nil { av_packet_free(&bsfPacket) }
    }

    private func setUpFrameMergeFilter(params: UnsafeMutablePointer<AVCodecParameters>) {
        guard let filter = av_bsf_get_by_name("pgs_frame_merge") else {
            NSLog("[ImageSubtitle] pgs_frame_merge unavailable; decoding packets as they arrive")
            return
        }
        var ctx: UnsafeMutablePointer<AVBSFContext>? = nil
        guard av_bsf_alloc(filter, &ctx) >= 0, let ctx else { return }
        // par_in and time_base_in are caller-filled before av_bsf_init, per
        // bsf.h. Leaving the time base unset makes the filter's output PTS
        // meaningless, and PTS is the whole point here.
        guard avcodec_parameters_copy(ctx.pointee.par_in, params) >= 0 else {
            var dead: UnsafeMutablePointer<AVBSFContext>? = ctx
            av_bsf_free(&dead)
            return
        }
        ctx.pointee.time_base_in = timeBase
        guard av_bsf_init(ctx) >= 0 else {
            var dead: UnsafeMutablePointer<AVBSFContext>? = ctx
            av_bsf_free(&dead)
            return
        }
        bsf = ctx
        bsfPacket = av_packet_alloc()
    }

    // MARK: - Feeding

    /// Start a new live clock. Never carry the previous programme's page or
    /// its scheduled erases into the new programme.
    func beginLiveGeneration(at cut: Double? = nil) {
        var discarded = livePreroll?.flatMap { $0.images } ?? []
        livePreroll = []
        liveOpening = nil
        sourceOffsetSeconds = 0
        if let cut {
            if let decoder { avcodec_flush_buffers(decoder) }
            if let bsf { av_bsf_flush(bsf) }
            lock.lock()
            let previousCount = events.count
            while let last = events.last, Int(last.time * 1000) >= Int(cut * 1000) {
                recordedTimes.remove(Int(last.time * 1000))
                discarded += events.removeLast().images
            }
            if previousCount != events.count { changedLocked() }
            if events.last?.images.isEmpty == false {
                appendLocked(ImageSubtitleEvent(time: cut, images: []))
            }
            lock.unlock()
        }
        discardImages(discarded)
    }

    /// At the first visible frame only the latest preceding display set can
    /// still be active. Later sets retain their own presentation times.
    func openLiveGeneration(offset: Double, firstFrame: Double) {
        sourceOffsetSeconds = offset
        liveOpening = firstFrame
        let pending = (livePreroll ?? []).sorted { $0.time < $1.time }
        livePreroll = nil
        let first = pending.lastIndex { $0.time - offset <= firstFrame } ?? 0
        var discarded = pending.prefix(first).flatMap { $0.images }
        lock.lock()
        for event in pending.dropFirst(first) {
            discarded += appendLiveLocked(event, firstFrame: firstFrame)
        }
        lock.unlock()
        discardImages(discarded)
    }

    private func discardImages(_ images: [ImageSubtitleImage]) {
        guard !images.isEmpty else { return }
        lock.lock()
        imageCount -= images.count
        if imageCount < MAX_IMAGES_PER_STREAM { cappedLogged = false }
        lock.unlock()
        // An overlay may still hold the previous manifest. Allow two fallback
        // polling intervals for in-flight PNG reads. Ordinals are never reused.
        DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 6) { [dir] in
            for image in images { try? FileManager.default.removeItem(at: dir.appendingPathComponent(image.file)) }
        }
    }

    /// Called under lock. A page starting at the cut replaces the old
    /// clock's erase. Return any superseded files for deletion outside the lock.
    private func appendLiveLocked(_ event: ImageSubtitleEvent, firstFrame: Double) -> [ImageSubtitleImage] {
        let time = max(firstFrame, event.time - sourceOffsetSeconds)
        let end = event.expires.map { $0 - sourceOffsetSeconds }
        let key = Int(time * 1000)
        var discarded: [ImageSubtitleImage] = []
        if recordedTimes.contains(key), let at = events.lastIndex(where: { Int($0.time * 1000) == key }) {
            // Several source times can collapse onto the opening frame. Keep
            // the newest, allowing corrections at exactly the same source PTS.
            if let previous = events[at].liveSourceTime, event.time < previous { return event.images }
            discarded = events.remove(at: at).images
            recordedTimes.remove(key)
        }
        if let end, end <= firstFrame {
            // This page superseded the preceding one and then expired before
            // video resumed. Keep its timestamp so a late page cannot revive it.
            discarded += event.images
            appendLocked(ImageSubtitleEvent(time: time, images: [], liveSourceTime: event.time))
        } else {
            appendLocked(ImageSubtitleEvent(time: time, images: event.images, expires: end, liveSourceTime: event.time))
        }
        return discarded
    }

    /// Live display sets enter in source time, including explicit clears.
    func recordLiveDisplay(_ event: ImageSubtitleEvent) {
        if let liveOpening {
            lock.lock()
            let discarded = appendLiveLocked(event, firstFrame: liveOpening)
            lock.unlock()
            discardImages(discarded)
        } else {
            // Distinct clears can bracket a page that arrives out of order.
            if event.images.isEmpty, let last = livePreroll?.last, last.images.isEmpty, last.time == event.time { return }
            livePreroll?.append(event)
        }
    }

    /// Called on the pipeline thread for every packet belonging to this stream.
    func handle(packet: UnsafeMutablePointer<AVPacket>) {
        guard let bsf, let bsfPacket else {
            decode(packet)
            return
        }
        guard av_bsf_send_packet(bsf, packet) >= 0 else { return }
        while av_bsf_receive_packet(bsf, bsfPacket) >= 0 {
            decode(bsfPacket)
            av_packet_unref(bsfPacket)
        }
    }

    /// A seek restarted the pipeline: drop decoder state so a half-received
    /// display set cannot merge with packets from the new position.
    ///
    /// `demuxedUpTo` is the last source time the read loop reached. If a display
    /// set is still showing there, an erase is recorded at that point: past it
    /// lies a region we never read, and "the last set wins" would otherwise
    /// paint a subtitle from 15s over the picture at 40s.
    func flush(demuxedUpTo: Double) {
        if let decoder { avcodec_flush_buffers(decoder) }
        if let bsf { av_bsf_flush(bsf) }

        lock.lock()
        if let newest = events.last, !newest.images.isEmpty, demuxedUpTo > newest.time {
            appendLocked(ImageSubtitleEvent(time: demuxedUpTo, images: []))
        }
        // No longer at the end of anything, and the previous EOF may never have
        // covered the whole source: a resume starts the pipeline mid-file, so
        // generation 0 can reach EOF having never read the head of the item.
        // A seek back over that region decodes display sets for the first time,
        // and a decoder still claiming completeness would have told the app to
        // stop asking for them.
        if finished {
            finished = false
            changedLocked()
        }
        lock.unlock()
    }

    /// End of stream: nothing is on screen past the end of the item.
    func finish(at endTime: Double) {
        lock.lock()
        if let newest = events.last, !newest.images.isEmpty, endTime > newest.time {
            appendLocked(ImageSubtitleEvent(time: endTime, images: []))
        }
        if !finished {
            finished = true
            changedLocked()
        }
        lock.unlock()
    }

    private func decode(_ packet: UnsafeMutablePointer<AVPacket>) {
        guard let decoder else { return }

        var sub = AVSubtitle()
        var got: Int32 = 0
        let used = avcodec_decode_subtitle2(decoder, &sub, &got, packet)
        guard used >= 0, got != 0 else { return }
        defer { avsubtitle_free(&sub) }

        // The decoder learns the canvas from the presentation composition, so
        // this is only meaningful after a decode has succeeded.
        //
        // Under the lock: manifestJSON reads both on the HTTP queue while this
        // runs on the pipeline thread. Nothing here holds the lock yet (the
        // first acquisition is the recordedTimes check below), so the
        // non-recursive NSLock is safe to take.
        if decoder.pointee.width > 0, decoder.pointee.height > 0 {
            let width = Int(decoder.pointee.width)
            let height = Int(decoder.pointee.height)
            lock.lock()
            setCanvasLocked(width: width, height: height)
            lock.unlock()
        }

        let base: Double
        if sub.pts != SWIFT_AV_NOPTS_VALUE {
            base = Double(sub.pts) / SWIFT_AV_TIME_BASE_D
        } else if packet.pointee.pts != SWIFT_AV_NOPTS_VALUE {
            base = Double(packet.pointee.pts) * av_q2d(timeBase)
        } else {
            return
        }
        let time = base + Double(sub.start_display_time) / 1000.0
        let live = livePreroll != nil || liveOpening != nil
        if !live {
            lock.lock()
            let alreadyRecorded = recordedTimes.contains(Int(time * 1000))
            lock.unlock()
            if alreadyRecorded { return }
        }

        // Rects are rendered outside the lock: encoding a PNG is the slow part
        // and the HTTP queue reads the manifest while this runs.
        var images: [ImageSubtitleImage] = []
        var pageWidth = 0
        var pageHeight = 0
        if sub.num_rects > 0, let rects = sub.rects {
            for i in 0 ..< Int(sub.num_rects) {
                guard let rect = rects[i] else { continue }
                guard rect.pointee.type == SUBTITLE_BITMAP, rect.pointee.w > 0, rect.pointee.h > 0 else { continue }
                pageWidth = max(pageWidth, Int(rect.pointee.x + rect.pointee.w))
                pageHeight = max(pageHeight, Int(rect.pointee.y + rect.pointee.h))
                if let image = render(rect: rect.pointee) { images.append(image) }
            }
        }
        // libzvbi reports no canvas; the page is the rects' extent (41 columns of 12px by 25
        // rows of 10px), which replaces the video-sized fallback on the first drawn page.
        if isTeletext, pageWidth > 0 {
            lock.lock()
            setCanvasLocked(width: pageMeasured ? max(canvasWidth, pageWidth) : pageWidth,
                            height: pageMeasured ? max(canvasHeight, pageHeight) : pageHeight)
            pageMeasured = true
            lock.unlock()
        }

        let end = sub.end_display_time > sub.start_display_time && sub.end_display_time != UInt32.max
            ? base + Double(sub.end_display_time) / 1000.0 : nil
        if live {
            recordLiveDisplay(ImageSubtitleEvent(time: time, images: images, expires: end))
            return
        }
        lock.lock()
        defer { lock.unlock() }
        appendLocked(ImageSubtitleEvent(time: time, images: images))

        // Formats that carry a real duration (DVD/VobSub, DVB) say when the set
        // ends rather than waiting for an erase. PGS leaves this at zero and is
        // ended by the next display set instead. Emitting the erase here keeps
        // one model for all four.
        if !images.isEmpty, let end, end > time {
            appendLocked(ImageSubtitleEvent(time: end, images: []))
        }
    }

    /// Live: drop the events a sliding window has left behind, with their images. The last event
    /// at or before `seconds` stays, since its display set is the one still showing there.
    func prune(before seconds: Double) {
        lock.lock()
        var keepFrom = 0
        for (i, event) in events.enumerated() where event.time <= seconds { keepFrom = i }
        let doomed = Array(events.prefix(keepFrom))
        events.removeFirst(keepFrom)
        for event in doomed { recordedTimes.remove(Int(event.time * 1000)) }
        if !doomed.isEmpty { changedLocked() }
        lock.unlock()
        discardImages(doomed.flatMap { $0.images })
    }

    /// Insert in source-time order and remember the time. Caller holds the lock.
    private func appendLocked(_ event: ImageSubtitleEvent) {
        let key = Int(event.time * 1000)
        guard !recordedTimes.contains(key) else { return }
        recordedTimes.insert(key)
        // A seek can re-read an earlier region, so events do not always arrive
        // in order; keep the array sorted rather than sorting on every serve.
        let at = events.firstIndex { $0.time > event.time } ?? events.count
        events.insert(event, at: at)
        changedLocked()
    }

    // MARK: - Pixels

    private func render(rect: AVSubtitleRect) -> ImageSubtitleImage? {
        lock.lock()
        if imageCount >= MAX_IMAGES_PER_STREAM {
            if !cappedLogged {
                cappedLogged = true
                NSLog("[ImageSubtitle] stream %d hit the %d image cap; later sets are dropped", streamIndex, MAX_IMAGES_PER_STREAM)
            }
            lock.unlock()
            return nil
        }
        let ordinal = nextImageOrdinal
        nextImageOrdinal += 1
        imageCount += 1
        lock.unlock()

        guard let rgba = rgbaBytes(from: rect) else { return nil }
        let file = "\(namePrefix)-\(ordinal).png"
        guard ImageWriter.png(rgba, width: Int(rect.w), height: Int(rect.h), to: dir.appendingPathComponent(file)) else { return nil }

        return ImageSubtitleImage(x: Int(rect.x), y: Int(rect.y), width: Int(rect.w), height: Int(rect.h), file: file)
    }

    /// PAL8 indices through the rect's own palette into straight (NOT
    /// premultiplied) RGBA.
    ///
    /// Straight alpha is deliberate. PNG stores straight alpha and every
    /// consumer premultiplies on decode, so premultiplying here would apply the
    /// alpha twice and darken the antialiased edge of every glyph.
    private func rgbaBytes(from rect: AVSubtitleRect) -> Data? {
        guard let indices = rect.data.0, let palette = rect.data.1 else { return nil }
        let width = Int(rect.w)
        let height = Int(rect.h)
        let stride = Int(rect.linesize.0)
        guard stride >= width else { return nil }

        var out = Data(count: width * height * 4)
        var opaquePixels = 0
        out.withUnsafeMutableBytes { raw in
            guard let dst = raw.bindMemory(to: UInt8.self).baseAddress else { return }
            for y in 0 ..< height {
                let row = indices + y * stride
                for x in 0 ..< width {
                    // Palette entries are 4-byte AV_PIX_FMT_RGB32, i.e. ARGB in
                    // native endianness, so the bytes read B, G, R, A.
                    let entry = palette + Int(row[x]) * 4
                    let out0 = dst + (y * width + x) * 4
                    out0[0] = entry[2]
                    out0[1] = entry[1]
                    out0[2] = entry[0]
                    out0[3] = entry[3]
                    if entry[3] != 0 { opaquePixels += 1 }
                }
            }
        }
        // A fully transparent rect draws nothing; skip the file entirely.
        return opaquePixels > 0 ? out : nil
    }

    // MARK: - Serving

    /// The event list is final.
    var isComplete: Bool {
        lock.lock()
        defer { lock.unlock() }
        return finished
    }

    /// Display-set manifest for the loopback server. Read from the HTTP queue
    /// while the pipeline thread is still appending, hence the lock.
    ///
    /// `demuxedUpTo` is how far the read loop has actually reached, and
    /// `complete` says the list is final. Together they let the app stop asking:
    /// it used to refetch every three seconds until it held events far enough
    /// past the playhead, which never came true across a stretch of film with no
    /// dialogue in it, because the last CUE lags the read head arbitrarily.
    func manifestJSON(demuxedUpTo: Double) -> Data? {
        lock.lock()
        let snapshot = events
        let snapshotRevision = revision
        let width = canvasWidth
        let height = canvasHeight
        let complete = finished
        lock.unlock()

        // A live page can be replaced before its timeout. Never let its
        // timeout erase a newer page, including one after a clock reset.
        var display = [ImageSubtitleEvent]()
        for (i, event) in snapshot.enumerated() {
            display.append(event)
            if !event.images.isEmpty, let end = event.expires, i + 1 == snapshot.count || end < snapshot[i + 1].time {
                display.append(ImageSubtitleEvent(time: end, images: []))
            }
        }
        let payload: [String: Any] = [
            "decoderId": decoderID,
            "revision": snapshotRevision,
            "streamIndex": Int(streamIndex),
            "isTeletext": isTeletext,
            "canvasWidth": width,
            "canvasHeight": height,
            "demuxedUpTo": demuxedUpTo,
            "complete": complete,
            "events": display.map { event in
                [
                    "time": event.time,
                    "images": event.images.map { image in
                        ["x": image.x, "y": image.y, "width": image.width, "height": image.height, "file": image.file]
                    },
                ] as [String: Any]
            },
        ]
        return try? JSONSerialization.data(withJSONObject: payload)
    }
}
