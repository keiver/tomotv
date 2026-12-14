import XCTest
@testable import TomoEngine

/// Only a variant the master declares SDR, or leaves undeclared, gets its init retagged; a
/// PQ or HLG variant carries content that matches its declaration and plays as HDR.
final class PlaylistShimTests: XCTestCase {
    func testDeclaredRangeDecidesTheRetag() {
        XCTAssertFalse(PlaylistShim.declaresHdr(#"#EXT-X-STREAM-INF:BANDWIDTH=8192000,VIDEO-RANGE=SDR,CODECS="hvc1.1.4.L120.B0,mp4a.40.2",RESOLUTION=1920x1080"#))
        XCTAssertFalse(PlaylistShim.declaresHdr(#"#EXT-X-STREAM-INF:BANDWIDTH=20192000,CODECS="avc1.424029,mp4a.40.2""#))
        XCTAssertTrue(PlaylistShim.declaresHdr(#"#EXT-X-STREAM-INF:BANDWIDTH=91171290,VIDEO-RANGE=PQ,CODECS="hvc1.2.4.L153.B0,mp4a.40.2",RESOLUTION=3840x2160"#))
        XCTAssertTrue(PlaylistShim.declaresHdr("#EXT-X-STREAM-INF:BANDWIDTH=1,VIDEO-RANGE=HLG"))
    }

    override func setUp() {
        ShimServerStub.reset()
        URLProtocol.registerClass(ShimServerStub.self)
    }

    override func tearDown() {
        URLProtocol.unregisterClass(ShimServerStub.self)
    }

    private func text(_ response: LocalHTTPResponse) -> String {
        if case .data(let data, _) = response { return String(decoding: data, as: UTF8.self) }
        return ""
    }

    private func serve() {
        ShimServerStub.routes = [
            "/master.m3u8": "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nmain.m3u8\n",
            "/main.m3u8": "#EXTM3U\n#EXT-X-MAP:URI=\"init.mp4\"\n#EXTINF:6.0,\ns0.mp4\n#EXTINF:6.0,\ns1.mp4\n#EXTINF:6.0,\ns2.mp4\n#EXT-X-ENDLIST\n",
            "/init.mp4": "init",
            "/s1.mp4": "segment",
        ]
    }

    func testAnEmptyMediaResponseIsNotPublishedOrCached() {
        serve()
        let shim = PlaylistShim(masterUrl: URL(string: "http://shim.test/master.m3u8")!, startOffsetSeconds: 0)
        _ = shim.masterResponse()
        ShimServerStub.routes["/main.m3u8"] = "#EXTM3U\n#EXT-X-TARGETDURATION:6\n"
        guard case .temporarilyUnavailable = shim.mediaResponse(0) else { return XCTFail("empty playlist served") }
        serve()
        XCTAssertTrue(text(shim.mediaResponse(0)).contains("s0.mp4"))
    }

    func testAResumeAsksForTheSegmentHoldingTheResumePointBeforeTheInitFile() {
        serve()
        let shim = PlaylistShim(masterUrl: URL(string: "http://shim.test/master.m3u8")!, startOffsetSeconds: 8)
        _ = shim.masterResponse()
        let playlist = text(shim.mediaResponse(0))
        XCTAssertTrue(playlist.contains("#EXT-X-MAP:URI=\"i0.mp4\""), playlist)
        XCTAssertEqual(text(shim.initResponse(0)), "init")
        XCTAssertEqual(ShimServerStub.hits, ["/master.m3u8", "/main.m3u8", "/s1.mp4", "/init.mp4"])
        XCTAssertEqual(text(shim.initResponse(0)), "init")
        XCTAssertEqual(ShimServerStub.hits.count, 4, "a second request for the init file asked the server again")
    }

    func testAnOpenFromTheStartAsksForNoSegmentAndLeavesTheInitFileWithTheServer() {
        serve()
        let shim = PlaylistShim(masterUrl: URL(string: "http://shim.test/master.m3u8")!, startOffsetSeconds: 0, iframeStreamInf: "#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=1,URI=\"http://shim.test/iframes.m3u8\"")
        _ = shim.masterResponse()
        let playlist = text(shim.mediaResponse(0))
        XCTAssertTrue(playlist.contains("#EXT-X-MAP:URI=\"http://shim.test/init.mp4\""), playlist)
        XCTAssertEqual(ShimServerStub.hits, ["/master.m3u8", "/main.m3u8"])
    }

    func testARetaggedInitFileFromTheStartAsksForNoSegment() {
        serve()
        let shim = PlaylistShim(masterUrl: URL(string: "http://shim.test/master.m3u8")!, startOffsetSeconds: 0, sdrInit: true)
        _ = shim.masterResponse()
        XCTAssertTrue(text(shim.mediaResponse(0)).contains("#EXT-X-MAP:URI=\"i0.mp4\""))
        XCTAssertEqual(text(shim.initResponse(0)), "init")
        XCTAssertEqual(ShimServerStub.hits, ["/master.m3u8", "/main.m3u8", "/init.mp4"])
    }
}

/// Answers the shim's server URLs in-process and records the order they were asked in.
final class ShimServerStub: URLProtocol {
    private static let lock = NSLock()
    private static var storedRoutes: [String: String] = [:]
    private static var storedHits: [String] = []

    static var routes: [String: String] {
        get { lock.lock(); defer { lock.unlock() }; return storedRoutes }
        set { lock.lock(); storedRoutes = newValue; lock.unlock() }
    }
    static var hits: [String] { lock.lock(); defer { lock.unlock() }; return storedHits }

    static func reset() {
        lock.lock()
        storedRoutes = [:]
        storedHits = []
        lock.unlock()
    }

    override class func canInit(with request: URLRequest) -> Bool { request.url?.host == "shim.test" }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let path = request.url?.path ?? ""
        Self.lock.lock()
        Self.storedHits.append(path)
        let body = Self.storedRoutes[path]
        Self.lock.unlock()
        let response = HTTPURLResponse(url: request.url!, statusCode: body == nil ? 404 : 200, httpVersion: "HTTP/1.1", headerFields: nil)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data((body ?? "").utf8))
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}
