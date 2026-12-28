import Foundation
@testable import TomoEngine

func fail(_ message: String, code: Int32) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(code)
}

let validator = "/usr/local/bin/mediastreamvalidator"
let arguments = CommandLine.arguments
guard arguments.count == 3 else { fail("usage: hls-validate <media file> <output directory>", code: 64) }
let input = arguments[1]
let output = URL(fileURLWithPath: arguments[2], isDirectory: true)
guard FileManager.default.isReadableFile(atPath: input) else { fail("cannot read \(input)", code: 66) }
guard FileManager.default.isExecutableFile(atPath: validator) else { fail("no mediastreamvalidator at \(validator)", code: 69) }
try FileManager.default.createDirectory(at: output, withIntermediateDirectories: true)

var config = RemuxConfig(
    inputUrl: input, audioTracks: [], durationSeconds: 0, subtitles: [], videoRange: "", supplementalCodecs: "", codecs: "",
    width: 0, height: 0, frameRate: 0, bandwidth: 0, readAheadSegments: 20, tiers: [], startOffsetSeconds: 0)
config.describesInput = true
let session = try RemuxSession(config: config)
session.start()
guard session.segmentURL(0) != nil else {
    session.stop()
    fail("the engine produced no first segment", code: 70)
}
let server = LocalHTTPServer { (path: String, query: [String: String]) -> LocalHTTPResponse in
    let parts = path.split(separator: "/").map(String.init)
    guard parts.count == 2, parts[0] == session.token else { return .notFound }
    return session.route(parts[1], query: query)
}
let port = try server.start()
let base = "http://127.0.0.1:\(port)/\(session.token)/"

let process = Process()
process.executableURL = URL(fileURLWithPath: validator)
process.arguments = ["--timeout", "none", "-O", output.appendingPathComponent("validation_data.json").path, base + "master.m3u8"]
process.currentDirectoryURL = output
try process.run()
process.waitUntilExit()

var pending = ["master.m3u8"]
var saved: Set<String> = []
while let name = pending.popLast() {
    guard saved.insert(name).inserted, let url = URL(string: base + name), let data = try? Data(contentsOf: url) else { continue }
    try data.write(to: output.appendingPathComponent(name))
    for line in String(decoding: data, as: UTF8.self).split(separator: "\n") {
        if let start = line.range(of: "URI=\""), let end = line[start.upperBound...].firstIndex(of: "\"") {
            let uri = String(line[start.upperBound..<end])
            if uri.hasSuffix(".m3u8") { pending.append(uri) }
        } else if !line.hasPrefix("#"), line.hasSuffix(".m3u8") {
            pending.append(String(line))
        }
    }
}
server.stop()
session.stop()
print("\(saved.count) playlists and validation_data.json are in \(output.path)")
exit(process.terminationStatus)
