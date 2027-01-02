
// Compiled only in SDRBench alongside VideoTranscoder.
extension VideoTranscoder {
    /// The production SDR converter with its picture fitted inside `box`.
    static func makeSdr(stream: UnsafeMutablePointer<AVStream>, settings: SDRSettings, box: (width: Int32, height: Int32)) -> VideoTranscoder? {
        guard DeviceDecode.canDecode(stream: stream), let render = metalRenderer() else { return nil }
        return VideoTranscoder(inputStream: stream, maxHeight: box.height, hardwareDecode: true, maxWidth: box.width,
                               sdr: true, renderSDR: render, sdrSettings: settings)
    }

    var outputSize: (width: Int32, height: Int32)? { encoder.map { ($0.pointee.width, $0.pointee.height) } }

    func measure(_ format: UnsafeMutablePointer<AVFormatContext>, stream: Int32, trial: Trial,
                 metrics: Metrics, renderer: Renderer?, output: FileHandle?) throws {
        guard let decoder, let frame, encoder?.pointee.hw_frames_ctx != nil, !deinterlacing,
              let packet = av_packet_alloc() else { throw BenchError("Need progressive hardware surfaces") }
        var allocated: UnsafeMutablePointer<AVPacket>? = packet
        defer { av_packet_free(&allocated) }
        var pending: [(UnsafeMutablePointer<AVFrame>, RenderJob)] = []
        defer {
            for (surface, job) in pending {
                _ = try? job()
                var owned: UnsafeMutablePointer<AVFrame>? = surface
                av_frame_free(&owned)
            }
        }
        var writeError: Error?
        func emit(_ p: UnsafeMutablePointer<AVPacket>) {
            metrics.output.append(p.pointee.pts)
            metrics.bytes += Int(p.pointee.size)
            if let output, let data = p.pointee.data {
                let start = uptime()
                do {
                    try output.write(contentsOf: Data(bytesNoCopy: data, count: Int(p.pointee.size), deallocator: .none))
                } catch { writeError = error }
                metrics.write += uptime() - start
            }
        }
        func finishOne() throws {
            let (surface, job) = pending.removeFirst()
            var owned: UnsafeMutablePointer<AVFrame>? = surface
            defer { av_frame_free(&owned) }
            let start = uptime()
            metrics.gpu += try job()
            metrics.wait += uptime() - start
            if trial.stage != .render {
                let before = uptime()
                drainEncoder(sending: surface, emit: emit)
                metrics.encoder += uptime() - before
                if failed { throw BenchError("Encoder rejected frame") }
                if let writeError { throw writeError }
            }
        }
        func feed(_ input: UnsafeMutablePointer<AVPacket>?) throws {
            let start = uptime()
            guard avcodec_send_packet(decoder, input) >= 0 else { throw BenchError("Decoder rejected packet") }
            metrics.decode += uptime() - start
            while true {
                let before = uptime()
                let code = avcodec_receive_frame(decoder, frame)
                metrics.decode += uptime() - before
                if code == SWIFT_AVERROR_EOF_VT || code == SWIFT_AVERROR_EAGAIN_VT { break }
                guard code >= 0 else { throw BenchError("Decoder failed \(code)") }
                defer { av_frame_unref(frame) }
                let pts = frame.pointee.best_effort_timestamp
                guard pts != SWIFT_AV_NOPTS_VALUE_VT, pts > (metrics.input.last ?? Int64.min),
                      frame.pointee.format == AV_PIX_FMT_VIDEOTOOLBOX.rawValue,
                      let source = hardwareBuffer(frame),
                      CVPixelBufferGetPixelFormatType(source) == kCVPixelFormatType_420YpCbCr10BiPlanarVideoRange
                else { throw BenchError("Invalid PTS or non-P010 decoder output") }
                metrics.input.append(pts)
                if trial.stage == .decode { continue }
                let submit = uptime()
                _ = av_vt_pixbuf_set_attachments(nil, source, frame)
                guard let renderer, let dst = destinationBuffer(), let converted,
                      CVPixelBufferGetPixelFormatType(dst) == (trial.bits == 10
                        ? kCVPixelFormatType_420YpCbCr10BiPlanarVideoRange : kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange),
                      let surface = av_frame_clone(converted) else { throw BenchError("Invalid encoder surface") }
                surface.pointee.pts = pts
                surface.pointee.pict_type = AV_PICTURE_TYPE_NONE
                do {
                    let job = try autoreleasepool { try renderer.submit(source, dst) }
                    pending.append((surface, job))
                } catch {
                    var owned: UnsafeMutablePointer<AVFrame>? = surface
                    av_frame_free(&owned)
                    throw error
                }
                metrics.submit += uptime() - submit
                if pending.count == trial.depth { try finishOne() }
            }
        }
        while true {
            let start = uptime()
            let result = av_read_frame(format, packet)
            metrics.read += uptime() - start
            if result == SWIFT_AVERROR_EOF_VT { break }
            guard result >= 0 else { throw BenchError("Input read failed \(result)") }
            defer { av_packet_unref(packet) }
            if packet.pointee.stream_index == stream {
                metrics.packets += 1
                if trial.stage == .control {
                    metrics.input.append(packet.pointee.pts)
                    process(packet: packet, emit: emit)
                    guard !failed else { throw BenchError("Production converter failed") }
                } else {
                    try feed(packet)
                }
                if metrics.packets % 24 == 0 { metrics.sample() }
            }
        }
        if trial.stage == .control {
            process(packet: nil, emit: emit)
            metrics.input.sort()
            guard !failed, toneMapReport?.hasPrefix("Metal ") == true, metrics.output == metrics.input,
                  metrics.bytes > 0, metrics.packets > 1 else { throw BenchError("Control renderer or PTS mismatch") }
            return
        }
        try feed(nil)
        while !pending.isEmpty { try finishOne() }
        if trial.encodes {
            let before = uptime()
            drainEncoder(sending: nil, emit: emit)
            metrics.encoder += uptime() - before
            if let writeError { throw writeError }
            guard metrics.output == metrics.input, metrics.bytes > 0 else { throw BenchError("Output PTS mismatch") }
        }
        guard metrics.input.count == metrics.packets, metrics.packets > 1 else { throw BenchError("Input frame count mismatch") }
    }
}
