import UIKit
import AVFoundation

@main
final class LevelProbe: UIResponder, UIApplicationDelegate {
    var window: UIWindow?
    let playerLayer = AVPlayerLayer()
    let label = UILabel()

    func application(_ application: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        let window = UIWindow(frame: UIScreen.main.bounds)
        let controller = UIViewController()
        window.rootViewController = controller
        self.window = window
        window.makeKeyAndVisible()
        playerLayer.frame = window.bounds
        controller.view.layer.addSublayer(playerLayer)
        label.frame = CGRect(x: 80, y: 60, width: window.bounds.width - 160, height: 100)
        label.backgroundColor = .black
        label.textColor = .white
        label.text = "T98 • Preparing local source"
        controller.view.addSubview(label)
        Task {
            do { try await run() }
            catch { report("ABORT \(error)") }
        }
        return true
    }

    func report(_ message: String) {
        label.text = message
        NSLog("[LevelProbe] %@", message)
    }

    nonisolated static func prepare() throws -> (RemuxSession, String) {
        guard let file = Bundle.main.path(forResource: "T98", ofType: "mkv") else { throw CocoaError(.fileNoSuchFile) }
        let audio = RemuxAudioTrack(index: 1, name: "English", language: "eng", serverAudioUrl: "",
                                    codecs: "fLaC,mp4a.40.2", isDefault: true)
        let video = "hvc1.2.4.L153.B0"
        let config = RemuxConfig(inputUrl: file, audioTracks: [audio], durationSeconds: 11.021, subtitles: [],
                                 videoRange: "PQ", supplementalCodecs: "dvh1.08.06/db1p", codecs: video + "," + audio.codecs,
                                 width: 3840, height: 2160, frameRate: 24000.0 / 1001, bandwidth: 90979290,
                                 readAheadSegments: 20, tiers: [], startOffsetSeconds: 0,
                                 primaryVideoCodecs: video, primaryVideoBandwidth: 89535914, sourceBandwidth: 90979290)
        let session = try RemuxSession(config: config)
        session.start()
        guard session.segmentURL(0) != nil, session.segmentURL(0, prefix: "a0") != nil else {
            session.stop()
            throw CocoaError(.fileReadCorruptFile)
        }
        return (session, session.masterPlaylist())
    }

    func run() async throws {
        let (session, master) = try await Task.detached { try Self.prepare() }.value
        defer { session.stop() }
        NSLog("[LevelProbe] master %@", master)
        let codec = "hvc1.2.4.L183.B0"
        guard let selected = session.sdrSelection, selected.settings.encoder == .hevcMain10,
              master.contains("VIDEO-RANGE=SDR,CODECS=\"" + selected.configuration.codecs),
              master.contains("sdr.m3u8") else {
            report("ABORT • expected a Main 10 SDR rendition")
            return
        }
        let diagnostic = CommandLine.arguments.contains("--compare-levels")
        guard !diagnostic || selected.configuration.codecs == codec else {
            report("ABORT • comparison requires an original L183 SDR rendition")
            return
        }
        let trials = diagnostic ? ["A1-L183", "B1-L153", "B2-L153", "A2-L183"] : ["production"]
        report("SDR \(selected.configuration.codecs) at \(selected.settings.target) b/s")
        // Only the HLS declaration changes. This control cannot establish decoder compatibility.
        let sdrPrefix = "VIDEO-RANGE=SDR,CODECS=\""
        let control = diagnostic ? master.replacingOccurrences(of: sdrPrefix + codec, with: sdrPrefix + "hvc1.2.4.L153.B0") : master
        let server = LocalHTTPServer { path, query in
            let parts = path.split(separator: "/")
            guard parts.count == 2 else { return .notFound }
            NSLog("[LevelProbe] GET %@", path)
            if parts[1] == "master.m3u8" {
                let playlist = diagnostic && parts[0].hasPrefix("B") ? control : master
                return .data(Data(playlist.utf8), contentType: "application/vnd.apple.mpegurl")
            }
            return session.route(String(parts[1]), query: query)
        }
        server.requestObserver = { r in
            NSLog("[LevelProbe] HTTP %@", "\(r.path) \(r.status) \(r.outcome) bytes=\(r.bytes) ms=\(r.doneMs)")
        }
        let port = try server.start()
        defer { server.stop() }
        report("HDR eligible • \(AVPlayer.eligibleForHDRPlayback)")
        for trial in trials {
            let url = URL(string: "http://127.0.0.1:\(port)/\(trial)/master.m3u8")!
            let item = AVPlayerItem(asset: AVURLAsset(url: url))
            item.startsOnFirstEligibleVariant = true
            let player = AVPlayer(playerItem: item)
            playerLayer.player = player
            let start = ProcessInfo.processInfo.systemUptime
            while true {
                let elapsed = ProcessInfo.processInfo.systemUptime - start
                let seconds = item.currentTime().seconds
                report("\(trial) • \(Int(elapsed))s • item \(item.status.rawValue) • pos \(seconds) • picture \(playerLayer.isReadyForDisplay)")
                if item.status == .failed || player.status == .failed || elapsed >= 45 || seconds >= (diagnostic ? 2 : 10.9) { break }
                if item.status == .readyToPlay && player.rate == 0 { player.play() }
                try await Task.sleep(nanoseconds: 1_000_000_000)
            }
            NSLog("[LevelProbe] %@ errors %@", trial, "\(String(describing: item.error)) \(String(describing: player.error)) \(item.errorLog()?.events.map { $0.errorComment ?? $0.errorDomain } ?? [])")
            player.pause()
            playerLayer.player = nil
            player.replaceCurrentItem(with: nil)
            try await Task.sleep(nanoseconds: 1_000_000_000)
        }
        report("DONE")
    }
}
