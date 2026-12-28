import Foundation
import XCTest

@testable import TomoEngine

/// One session served over the loopback by its own routes. `master` rewrites the master playlist the player reads.
func serveOverLoopback(_ session: RemuxSession, master: ((String) -> String)? = nil, onRequest: ((String) -> Void)? = nil) throws -> (LocalHTTPServer, URL) {
    let server = LocalHTTPServer { (path: String, query: [String: String]) -> LocalHTTPResponse in
        let parts = path.split(separator: "/").map(String.init)
        guard parts.count == 2, parts[0] == session.token else { return .notFound }
        let name = parts[1]
        let asked = query.isEmpty ? name : name + "?" + query.keys.sorted().map { "\($0)=\(query[$0]!)" }.joined(separator: "&")
        onRequest?(asked)
        let response = session.route(name, query: query)
        PlaybackLog.shared.note("GET \(asked): \(PlaybackLog.describe(response))")
        guard name == "master.m3u8", let master, case .data(let body, let contentType) = response else { return response }
        return .data(Data(master(String(decoding: body, as: UTF8.self)).utf8), contentType: contentType)
    }
    let port = try server.start()
    return (server, try XCTUnwrap(URL(string: "http://127.0.0.1:\(port)/\(session.token)/master.m3u8")))
}

/// Spins the main run loop until `condition` holds or the deadline passes.
@discardableResult
func spinMainRunLoop(seconds: TimeInterval, until condition: () -> Bool) -> Bool {
    let deadline = Date().addingTimeInterval(seconds)
    while Date() < deadline {
        if condition() { return true }
        RunLoop.main.run(until: Date().addingTimeInterval(0.25))
    }
    return condition()
}
