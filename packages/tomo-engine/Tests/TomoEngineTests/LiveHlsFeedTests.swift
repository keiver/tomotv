import CommonCrypto
import Foundation
import Network
import XCTest
@testable import TomoEngine

/// The live HLS client over a loopback origin: it parses an AES-128 media playlist with a mid-stream
/// EXT-X-DISCONTINUITY, decrypts each segment, and re-stamps the two segments onto one continuous
/// timeline so the reset at the discontinuity becomes a forward step, with the discontinuity's start
/// recorded for the generation roll. The served playlist has its key and discontinuity stripped.
final class LiveHlsFeedTests: XCTestCase {
    private let key = Data((0..<16).map { UInt8($0 + 1) })
    private var origin: StaticHttpOrigin!

    override func tearDown() {
        origin?.stop()
        origin = nil
        super.tearDown()
    }

    func testDecryptsAndReStampsAcrossADiscontinuity() throws {
        let zeros = Data(repeating: 0, count: 15) + Data([0x01])
        let seg0 = encrypt(Data(pesPacket(pts: 90_000) + pesPacket(pts: 93_600)), iv: zeros)
        let seg1 = encrypt(Data(pesPacket(pts: 3_000) + pesPacket(pts: 6_600)), iv: zeros) // the provider reset
        let playlist = """
        #EXTM3U
        #EXT-X-VERSION:3
        #EXT-X-TARGETDURATION:2
        #EXT-X-MEDIA-SEQUENCE:0
        #EXT-X-KEY:METHOD=AES-128,URI="key",IV=0x00000000000000000000000000000001
        #EXT-X-PROGRAM-DATE-TIME:2026-12-09T16:00:00.000Z
        #EXTINF:2.000,
        seg0.ts
        #EXT-X-DISCONTINUITY
        #EXT-X-PROGRAM-DATE-TIME:2026-12-09T16:00:02.000Z
        #EXTINF:2.000,
        seg1.ts
        """
        origin = try StaticHttpOrigin(routes: [
            "/video.m3u8": ("application/vnd.apple.mpegurl", Data(playlist.utf8)),
            "/key": ("application/octet-stream", key),
            "/seg0.ts": ("video/mp2t", seg0),
            "/seg1.ts": ("video/mp2t", seg1),
        ])

        let feed = LiveHlsFeed(headers: [:])
        feed.addRendition(id: LiveHlsFeed.videoId, sourceURL: URL(string: "\(origin.base)/video.m3u8")!)

        let served = try XCTUnwrap(feed.mediaPlaylistResponse(id: LiveHlsFeed.videoId)).flatMap { String(data: $0, encoding: .utf8) }
        let loopback = try XCTUnwrap(served)
        XCTAssertTrue(loopback.contains("lv-0.ts"))
        XCTAssertTrue(loopback.contains("lv-1.ts"))
        XCTAssertTrue(loopback.contains("#EXT-X-MEDIA-SEQUENCE:0"))
        XCTAssertFalse(loopback.contains("#EXT-X-KEY"))
        XCTAssertFalse(loopback.contains("#EXT-X-DISCONTINUITY"))

        let first = TsTimestampShift.observe([UInt8](try XCTUnwrap(feed.segmentResponse(id: LiveHlsFeed.videoId, mediaSequence: 0))))
        let second = TsTimestampShift.observe([UInt8](try XCTUnwrap(feed.segmentResponse(id: LiveHlsFeed.videoId, mediaSequence: 1))))
        XCTAssertEqual(feed.segmentBytesRead, Int64(seg0.count + seg1.count))
        _ = feed.segmentResponse(id: LiveHlsFeed.videoId, mediaSequence: 1)
        XCTAssertEqual(feed.segmentBytesRead, Int64(seg0.count + seg1.count), "cached data is not new progress")
        XCTAssertEqual(first.firstPts, 0) // the first segment anchors the output timeline at 0
        XCTAssertEqual(second.firstPts, 180_000) // 2 s later on the output clock, not the provider's reset to 3000
        XCTAssertGreaterThan(second.firstPts!, first.lastPts!) // the reset became a forward step

        XCTAssertTrue(feed.discontinuityStartsMicros().contains(2_000_000)) // the discontinuity's output start

        // Both files have been fetched, but the first keyframe still needs disc 0's offset.
        XCTAssertEqual(feed.videoReStampOffset(atMicros: 0), -90_000)
        XCTAssertEqual(feed.videoReStampOffset(atMicros: 1_999_999), -90_000)
        XCTAssertEqual(feed.videoReStampOffset(atMicros: 2_000_000), 177_000)
    }

    /// The audio playlist is numbered one ahead of the video, each dates only its first segment, and both are
    /// read from the same number: the video starts on its second segment, which has no date tag.
    func testAVideoJoinedOnASegmentWithNoDateTagLandsOnTheAudioTimeline() throws {
        let providerClock: Int64 = 43_000 * 90_000
        let window = { (first: Int, name: String) in
            """
            #EXTM3U
            #EXT-X-VERSION:3
            #EXT-X-TARGETDURATION:5
            #EXT-X-MEDIA-SEQUENCE:\(first)
            #EXT-X-DISCONTINUITY-SEQUENCE:7
            #EXT-X-PROGRAM-DATE-TIME:2026-12-09T16:00:00.000Z
            #EXTINF:5.000,
            \(name)\(first).ts
            #EXTINF:5.000,
            \(name)\(first + 1).ts
            """
        }
        origin = try StaticHttpOrigin(routes: [
            "/audio.m3u8": ("application/vnd.apple.mpegurl", Data(window(101, "a").utf8)),
            "/video.m3u8": ("application/vnd.apple.mpegurl", Data(window(100, "v").utf8)),
            "/a101.ts": ("video/mp2t", Data(pesPacket(pts: providerClock) + pesPacket(pts: providerClock + 3_600))),
            "/v101.ts": ("video/mp2t", Data(pesPacket(pts: providerClock + 450_000) + pesPacket(pts: providerClock + 453_600))),
        ])

        let feed = LiveHlsFeed(headers: [:])
        feed.addRendition(id: "la0", sourceURL: URL(string: "\(origin.base)/audio.m3u8")!)
        feed.addRendition(id: LiveHlsFeed.videoId, sourceURL: URL(string: "\(origin.base)/video.m3u8")!)
        XCTAssertNotNil(feed.mediaPlaylistResponse(id: "la0"))
        XCTAssertNotNil(feed.mediaPlaylistResponse(id: LiveHlsFeed.videoId))

        let audio = TsTimestampShift.observe([UInt8](try XCTUnwrap(feed.segmentResponse(id: "la0", mediaSequence: 101))))
        let video = TsTimestampShift.observe([UInt8](try XCTUnwrap(feed.segmentResponse(id: LiveHlsFeed.videoId, mediaSequence: 101))))
        XCTAssertEqual(audio.firstPts, 0) // the audio's dated first segment opens the output timeline
        XCTAssertEqual(video.firstPts, 450_000) // 5 s after it, as on the provider's clock
        XCTAssertTrue(feed.discontinuityStartsMicros().contains(5_000_000))
    }

    func testASegmentServedAfterASkippedOneEndsAHole() throws {
        let playlist = "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:10\n#EXT-X-DISCONTINUITY-SEQUENCE:7\n"
            + (10..<14).map { "#EXTINF:2.000,\ns\($0).ts\n" }.joined()
        var routes: [String: (String, Data)] = ["/video.m3u8": ("application/vnd.apple.mpegurl", Data(playlist.utf8))]
        for n in [10, 11, 13] {
            let pts = Int64(n - 10) * 180_000 + 900_000
            routes["/s\(n).ts"] = ("video/mp2t", Data(pesPacket(pts: pts) + pesPacket(pts: pts + 3_600)))
        }
        origin = try StaticHttpOrigin(routes: routes)
        let feed = LiveHlsFeed(headers: [:])
        feed.addRendition(id: LiveHlsFeed.videoId, sourceURL: URL(string: "\(origin.base)/video.m3u8")!)
        XCTAssertNotNil(feed.mediaPlaylistResponse(id: LiveHlsFeed.videoId))

        XCTAssertNotNil(feed.segmentResponse(id: LiveHlsFeed.videoId, mediaSequence: 10))
        let second = try XCTUnwrap(feed.segmentResponse(id: LiveHlsFeed.videoId, mediaSequence: 11))
        XCTAssertNil(feed.segmentResponse(id: LiveHlsFeed.videoId, mediaSequence: 12))
        XCTAssertEqual(feed.holeEndsMicros(), [], "consecutive segments leave no hole")
        XCTAssertNotNil(feed.segmentResponse(id: LiveHlsFeed.videoId, mediaSequence: 13))
        let start = try XCTUnwrap(TsTimestampShift.observe([UInt8](second)).firstPts)
        XCTAssertEqual(feed.holeEndsMicros(), [(start + 360_000) * 1_000_000 / 90_000])
    }

    func testAnFmp4PlaylistServedThroughNamesItsHeaderFileByItsFullAddress() throws {
        let playlist = """
        #EXTM3U
        #EXT-X-VERSION:6
        #EXT-X-TARGETDURATION:2
        #EXT-X-MEDIA-SEQUENCE:0
        #EXT-X-MAP:URI="init.mp4"
        #EXTINF:2.000,
        seg0.m4s
        """
        origin = try StaticHttpOrigin(routes: ["/video/index.m3u8": ("application/vnd.apple.mpegurl", Data(playlist.utf8))])

        let feed = LiveHlsFeed(headers: [:])
        feed.addRendition(id: LiveHlsFeed.videoId, sourceURL: URL(string: "\(origin.base)/video/index.m3u8")!)

        let served = String(decoding: try XCTUnwrap(feed.mediaPlaylistResponse(id: LiveHlsFeed.videoId)), as: UTF8.self)
        XCTAssertTrue(served.contains("#EXT-X-MAP:URI=\"\(origin.base)/video/init.mp4\""), served)
        XCTAssertTrue(served.contains("\(origin.base)/video/seg0.m4s"), served)
    }

    func testASegmentKeepsItsOffsetAfterItsDiscontinuityTagLeavesThePlaylistUncounted() throws {
        let window = { (first: Int, entries: [String]) -> Data in
            let lines = entries.flatMap { $0 == "|" ? ["#EXT-X-DISCONTINUITY"] : ["#EXTINF:2.000,", "\($0).ts"] }
            return Data((["#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-TARGETDURATION:2", "#EXT-X-MEDIA-SEQUENCE:\(first)"] + lines).joined(separator: "\n").utf8)
        }
        origin = try StaticHttpOrigin(routes: [
            "/video.m3u8": ("application/vnd.apple.mpegurl", window(0, ["show0", "|", "ad0"])),
            "/show0.ts": ("video/mp2t", Data(pesPacket(pts: 900_000) + pesPacket(pts: 903_600))),
            "/ad0.ts": ("video/mp2t", Data(pesPacket(pts: 3_000) + pesPacket(pts: 6_600))),
            "/ad1.ts": ("video/mp2t", Data(pesPacket(pts: 183_000) + pesPacket(pts: 186_600))),
            "/show1.ts": ("video/mp2t", Data(pesPacket(pts: 1_440_000) + pesPacket(pts: 1_443_600))),
        ])
        let feed = LiveHlsFeed(headers: [:])
        feed.addRendition(id: LiveHlsFeed.videoId, sourceURL: URL(string: "\(origin.base)/video.m3u8")!)
        let firstPts = { (sequence: Int) in
            TsTimestampShift.observe([UInt8](try XCTUnwrap(feed.segmentResponse(id: LiveHlsFeed.videoId, mediaSequence: sequence)))).firstPts
        }
        let readAgain = { (body: Data) in
            self.origin.publish(body, at: "/video.m3u8")
            Thread.sleep(forTimeInterval: 1.1) // the feed serves a playlist it read for a second
            XCTAssertNotNil(feed.mediaPlaylistResponse(id: LiveHlsFeed.videoId))
        }

        XCTAssertNotNil(feed.mediaPlaylistResponse(id: LiveHlsFeed.videoId))
        XCTAssertEqual(try firstPts(0), 900_000)
        XCTAssertEqual(try firstPts(1), 903_600) // the ad opens where the show's last timestamp stood

        readAgain(window(1, ["ad0", "ad1"]))
        XCTAssertEqual(try firstPts(2), 1_083_600) // 2 s into the ad, on the ad's offset

        readAgain(window(1, ["ad0", "ad1", "|", "show1"]))
        XCTAssertEqual(try firstPts(3), 1_087_200) // the show opens where the ad's last timestamp stood
        XCTAssertEqual(feed.discontinuityStartsMicros().count, 3)
    }

    func testAPlaylistWhoseFirstDiscontinuityShowsAtALaterReadIsTakenOnTheProvidersClock() throws {
        for dated in [false, true] {
            let window = { (entries: [String]) -> Data in
                var lines = ["#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-TARGETDURATION:2", "#EXT-X-MEDIA-SEQUENCE:0"]
                for (index, entry) in entries.enumerated() {
                    if entry == "ad0" { lines.append("#EXT-X-DISCONTINUITY") }
                    if dated { lines.append("#EXT-X-PROGRAM-DATE-TIME:2026-12-09T16:00:0\(2 * index).000Z") }
                    lines += ["#EXTINF:2.000,", "\(entry).ts"]
                }
                return Data(lines.joined(separator: "\n").utf8)
            }
            origin?.stop()
            origin = try StaticHttpOrigin(routes: [
                "/video.m3u8": ("application/vnd.apple.mpegurl", window(["show0", "show1"])),
                "/show0.ts": ("video/mp2t", Data(pesPacket(pts: 900_000) + pesPacket(pts: 903_600))),
                "/show1.ts": ("video/mp2t", Data(pesPacket(pts: 1_080_000) + pesPacket(pts: 1_083_600))),
                "/ad0.ts": ("video/mp2t", Data(pesPacket(pts: 3_000) + pesPacket(pts: 6_600))),
            ])
            let feed = LiveHlsFeed(headers: [:])
            feed.addRendition(id: LiveHlsFeed.videoId, sourceURL: URL(string: "\(origin.base)/video.m3u8")!)
            let served = { String(decoding: try XCTUnwrap(feed.mediaPlaylistResponse(id: LiveHlsFeed.videoId)), as: UTF8.self) }
            let firstPts = { (sequence: Int) in
                TsTimestampShift.observe([UInt8](try XCTUnwrap(feed.segmentResponse(id: LiveHlsFeed.videoId, mediaSequence: sequence)))).firstPts
            }

            XCTAssertTrue(try served().contains("\(origin.base)/show1.ts"))
            XCTAssertFalse(feed.isRestamping())

            origin.publish(window(["show0", "show1", "ad0"]), at: "/video.m3u8")
            Thread.sleep(forTimeInterval: 1.1) // the feed serves a playlist it read for a second
            XCTAssertTrue(try served().contains("lv-2.ts"), "dated \(dated)")
            XCTAssertEqual(try firstPts(0), 900_000, "dated \(dated)")
            XCTAssertEqual(try firstPts(1), 1_080_000, "dated \(dated)") // the show keeps the provider's clock
            // The ad opens 2 s after the show's last segment by its date, or where the show's last timestamp stood.
            let adStart: Int64 = dated ? 1_260_000 : 1_083_600
            XCTAssertEqual(try firstPts(2), adStart, "dated \(dated)")
            XCTAssertEqual(feed.discontinuityStartsMicros(), [adStart * 1_000_000 / 90_000], "dated \(dated)")
            XCTAssertEqual(feed.holeEndsMicros(), [], "the segment the take already held was served, not skipped")
            XCTAssertNil(feed.videoReStampOffset(atMicros: 12_000_000))
            XCTAssertEqual(feed.videoReStampOffset(atMicros: adStart * 1_000_000 / 90_000), adStart - 3_000, "dated \(dated)")
        }
    }

    // MARK: - Synthetic MPEG-TS

    private func pesPacket(pts: Int64) -> [UInt8] {
        var p: [UInt8] = [0x47, 0x41, 0x00, 0x10] // PUSI, PID 0x100, payload only
        p += [0x00, 0x00, 0x01, 0xE0, 0x00, 0x00, 0x80, 0x80, 0x05] // PES start, video stream, PTS-only flags
        p += stamp(prefix: 0x02, pts)
        return p + Array(repeating: 0xFF, count: 188 - p.count)
    }

    private func stamp(prefix: UInt8, _ v: Int64) -> [UInt8] {
        let top: UInt8 = (prefix << 4) | (UInt8((v >> 30) & 0x07) << 1) | 0x01
        let b1 = UInt8((v >> 22) & 0xFF)
        let b2: UInt8 = (UInt8((v >> 15) & 0x7F) << 1) | 0x01
        let b3 = UInt8((v >> 7) & 0xFF)
        let b4: UInt8 = (UInt8(v & 0x7F) << 1) | 0x01
        return [top, b1, b2, b3, b4]
    }

    private func encrypt(_ data: Data, iv: Data) -> Data {
        var out = Data(count: data.count + kCCBlockSizeAES128)
        var moved = 0
        let outCount = out.count
        _ = out.withUnsafeMutableBytes { outPtr in
            data.withUnsafeBytes { dataPtr in
                key.withUnsafeBytes { keyPtr in
                    iv.withUnsafeBytes { ivPtr in
                        CCCrypt(CCOperation(kCCEncrypt), CCAlgorithm(kCCAlgorithmAES), CCOptions(kCCOptionPKCS7Padding),
                                keyPtr.baseAddress, key.count, ivPtr.baseAddress,
                                dataPtr.baseAddress, data.count,
                                outPtr.baseAddress, outCount, &moved)
                    }
                }
            }
        }
        out.removeSubrange(moved..<out.count)
        return out
    }
}

/// A loopback HTTP origin that answers each GET with the body its path holds, for driving the live feed.
final class StaticHttpOrigin {
    private let listener: NWListener
    private let queue = DispatchQueue(label: "static-http-origin")
    private var routes: [String: (type: String, body: Data)]

    init(routes: [String: (type: String, body: Data)]) throws {
        self.routes = routes
        listener = try NWListener(using: .tcp, on: .any)
        let ready = DispatchSemaphore(value: 0)
        listener.newConnectionHandler = { [weak self] connection in self?.serve(connection) }
        listener.stateUpdateHandler = { state in if case .ready = state { ready.signal() } }
        listener.start(queue: queue)
        ready.wait()
    }

    var base: String { "http://127.0.0.1:\(listener.port?.rawValue ?? 0)" }

    func stop() { listener.cancel() }

    func publish(_ body: Data, at path: String) {
        queue.sync { routes[path] = (routes[path]?.type ?? "application/octet-stream", body) }
    }

    private func serve(_ connection: NWConnection) {
        connection.start(queue: queue)
        connection.receive(minimumIncompleteLength: 1, maximumLength: 8192) { [weak self] data, _, _, error in
            guard let self, error == nil, let data, let head = String(data: data, encoding: .utf8) else { connection.cancel(); return }
            let target = head.components(separatedBy: "\r\n").first?.split(separator: " ").dropFirst().first.map(String.init) ?? ""
            let path = String(target.split(separator: "?").first ?? "")
            if let route = self.routes[path] {
                var response = Data("HTTP/1.1 200 OK\r\nContent-Type: \(route.type)\r\nContent-Length: \(route.body.count)\r\nConnection: close\r\n\r\n".utf8)
                response.append(route.body)
                connection.send(content: response, isComplete: true, completion: .contentProcessed { _ in })
            } else {
                connection.send(content: Data("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".utf8),
                                isComplete: true, completion: .contentProcessed { _ in })
            }
        }
    }
}
