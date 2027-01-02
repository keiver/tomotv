import UIKit
import Metal
import Libavformat
import Libavcodec
import Libavutil

func uptime() -> Double { ProcessInfo.processInfo.systemUptime }

struct BenchError: Error, CustomStringConvertible {
    let description: String
    init(_ reason: String) { description = reason }
}

struct Trial {
    enum Stage: String { case control, decode, render, encode, disk, shader }
    let stage: Stage
    let bits: Int
    let depth: Int
    var encodes: Bool { stage != .decode && stage != .render }
    var name: String { "\(stage.rawValue)-\(bits)-d\(depth)" }
    init(_ stage: Stage, _ bits: Int, _ depth: Int) {
        self.stage = stage
        self.bits = bits
        self.depth = depth
    }

    static let matrix = [Trial(.decode, 10, 1)] + [10, 8].flatMap { bits in
        [Trial(.control, bits, 1), Trial(.render, bits, 1), Trial(.render, bits, 3),
         Trial(.encode, bits, 1), Trial(.encode, bits, 2), Trial(.encode, bits, 3),
         Trial(.disk, bits, 3), Trial(.shader, bits, 3)]
    }

    func run(_ file: String, rate: Int, cap: Int32) throws -> String {
        var ctx: UnsafeMutablePointer<AVFormatContext>?
        guard avformat_open_input(&ctx, file, nil, nil) >= 0, let format = ctx else { throw BenchError("Input open failed") }
        defer { avformat_close_input(&ctx) }
        guard avformat_find_stream_info(format, nil) >= 0 else { throw BenchError("Missing stream info") }
        let index = av_find_best_stream(format, AVMEDIA_TYPE_VIDEO, -1, -1, nil, 0)
        guard index >= 0, let stream = format.pointee.streams[Int(index)], let p = stream.pointee.codecpar?.pointee,
              p.color_trc == AVCOL_TRC_SMPTE2084, p.color_primaries == AVCOL_PRI_BT2020,
              p.color_space == AVCOL_SPC_BT2020_NCL, p.color_range == AVCOL_RANGE_MPEG,
              p.width % 2 == 0, p.height % 2 == 0 else { throw BenchError("Expected even-sized limited-range BT.2020 PQ video") }
        let fps = av_q2d(av_guess_frame_rate(format, stream, nil))
        guard fps.isFinite, fps > 0 else { throw BenchError("Missing frame rate") }
        let box = (width: Int32((Double(cap) * 16 / 9 / 2).rounded()) * 2, height: cap)
        let out = cap > 0 ? VideoTranscoder.fittedSize(width: p.width, height: p.height, maxWidth: box.width, maxHeight: box.height) : (width: p.width, height: p.height)
        let target = rate * Int(out.width) * Int(out.height) / (Int(p.width) * Int(p.height))
        var settings = VideoTranscoder.SDRSettings(width: out.width, height: out.height, frameRate: fps, sourceVideoRate: target)
        settings.encoder = bits == 10 ? .hevcMain10 : .hevcMain
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let output: FileHandle?
        if stage == .disk {
            guard FileManager.default.createFile(atPath: url.path, contents: nil) else { throw BenchError("File creation failed") }
            output = try FileHandle(forWritingTo: url)
        } else { output = nil }
        defer { if output != nil { try? FileManager.default.removeItem(at: url) } }
        let metrics = Metrics()
        let initial = ProcessInfo.processInfo.thermalState.rawValue
        let start = uptime()
        let renderer = try stage == .control || stage == .decode ? nil : Renderer(shader: stage == .shader)
        guard let converter = cap > 0 ? VideoTranscoder.makeSdr(stream: stream, settings: settings, box: box) : VideoTranscoder.makeSdr(stream: stream, settings: settings) else {
            throw BenchError("Converter setup failed")
        }
        guard let size = converter.outputSize, size == out else { throw BenchError("Output is not \(out.width)x\(out.height)") }
        let ready = uptime()
        try converter.measure(format, stream: index, trial: self, metrics: metrics, renderer: renderer, output: output)
        try output?.close()
        let elapsed = uptime() - ready
        metrics.sample()
        let frames = metrics.input.count
        let media = Double(metrics.input.last! - metrics.input.first!) * av_q2d(stream.pointee.time_base) + 1 / fps
        let times = [ready-start, elapsed, media, media/elapsed, metrics.read, metrics.decode,
                     metrics.submit, metrics.wait, metrics.gpu, metrics.encoder-metrics.write, metrics.write]
        let labels = ["setup", "wall", "media", "speed", "read", "decode", "submit", "wait", "gpu", "encoder", "write"]
        let summary = zip(labels, times).prefix(stage == .control ? 5 : times.count).map { "\($0)=\(String(format: "%.4f", $1))" }.joined(separator: " ")
        return "\(p.width)x\(p.height) out=\(out.width)x\(out.height) fps=\(fps) target=\(target) frames=\(frames) bytes=\(metrics.bytes) \(summary) peakMiB=\(metrics.peak) thermal=\(initial)->\(ProcessInfo.processInfo.thermalState.rawValue)"
    }
}

final class Metrics {
    var read = 0.0, decode = 0.0, submit = 0.0, wait = 0.0, gpu = 0.0, encoder = 0.0, write = 0.0
    var input = [Int64](), output = [Int64]()
    var packets = 0, bytes = 0, peak = 0
    func sample() { peak = max(peak, RemuxSession.footprintMB()) }
}

@main
final class Benchmark: UIResponder, UIApplicationDelegate {
    var window: UIWindow?
    let label = UILabel()

    func application(_ application: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        let window = UIWindow(frame: UIScreen.main.bounds)
        let controller = UIViewController()
        window.rootViewController = controller
        self.window = window
        window.makeKeyAndVisible()
        application.isIdleTimerDisabled = true
        label.frame = window.bounds.insetBy(dx: 80, dy: 80)
        label.numberOfLines = 0
        label.textColor = .white
        controller.view.addSubview(label)
        Task { await run() }
        return true
    }

    func applicationDidReceiveMemoryWarning(_ application: UIApplication) {
        NSLog("[SDRBench] MEMORY WARNING")
    }

    func report(_ message: String) {
        label.text = message
        NSLog("[SDRBench] %@", message)
    }

    func run() async {
        let args = ProcessInfo.processInfo.arguments
        func argument(_ name: String, _ fallback: String) -> String {
            guard let i = args.firstIndex(of: name) else { return fallback }
            return i + 1 < args.count ? args[i+1] : ""
        }
        let selected = argument("--trial", "all")
        let cap = Int32(argument("--height", "0")) ?? -1
        // The shader reads the source at the output's own coordinates, so a smaller output would be a crop.
        let trials = Trial.matrix.filter { (selected == "all" || selected == $0.name) && (cap == 0 || $0.stage != .shader) }
        guard let file = Bundle.main.path(forResource: "input", ofType: "video"),
              let rounds = Int(argument("--rounds", "1")), rounds > 0,
              let rate = Int(argument("--rate", "39871461")), rate > 0, cap >= 0, cap % 2 == 0, !trials.isEmpty else {
            report("ABORT invalid arguments or missing input")
            return
        }
        report(MTLCreateSystemDefaultDevice()?.name ?? "Unknown GPU")
        var failures = 0
        for round in 1...rounds {
            for trial in round.isMultiple(of: 2) ? Array(trials.reversed()) : trials {
                let id = "round=\(round) \(trial.name)"
                report("RUN \(id)")
                do {
                    let result = try await Task.detached(priority: .userInitiated) {
                        try autoreleasepool { try trial.run(file, rate: rate, cap: cap) }
                    }.value
                    report("RESULT \(id) \(result)")
                } catch {
                    failures += 1
                    report("FAIL \(id) \(error)")
                }
            }
        }
        report("DONE failures=\(failures)")
    }
}
