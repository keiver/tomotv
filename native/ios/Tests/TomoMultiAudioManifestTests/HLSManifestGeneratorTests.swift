import XCTest

@testable import TomoMultiAudioManifest

final class HLSManifestGeneratorTests: XCTestCase {
    private func master(subtitles: [(name: String, language: String)]) -> String {
        let renditions = subtitles.enumerated().map { position, subtitle in
            "#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID=\"subs\",NAME=\"\(subtitle.name)\",DEFAULT=NO,FORCED=NO,AUTOSELECT=YES,URI=\"sub\(position).m3u8\",LANGUAGE=\"\(subtitle.language)\""
        }
        let variant = ["#EXT-X-STREAM-INF:BANDWIDTH=4000000,CODECS=\"avc1.640028,mp4a.40.2\",SUBTITLES=\"subs\"", "main.m3u8"]
        return (["#EXTM3U"] + renditions + variant).joined(separator: "\n")
    }

    private func automatic(_ subtitles: [(name: String, language: String)]) throws -> [Bool] {
        let source = master(subtitles: subtitles)
        let combined = try HLSManifestGenerator().combine(
            manifests: [source, source],
            audioTrackInfo: [["Index": 1, "Language": "eng", "DisplayTitle": "English"], ["Index": 2, "Language": "spa", "DisplayTitle": "Spanish"]],
            fetchUrls: ["http://server/videos/1/master.m3u8?AudioStreamIndex=1", "http://server/videos/1/master.m3u8?AudioStreamIndex=2"])
        let lines = combined.split(separator: "\n").filter { $0.hasPrefix("#EXT-X-MEDIA:TYPE=SUBTITLES") }
        XCTAssertEqual(lines.map { $0.contains("AUTOSELECT=NO") }, lines.map { !$0.contains("AUTOSELECT=YES") }, combined)
        return lines.map { $0.contains("AUTOSELECT=YES") }
    }

    func testEachLanguageKeepsOneAutoselectableSubtitle() throws {
        XCTAssertEqual(try automatic([("English", "eng"), ("Commentary", "eng"), ("French", "fra"), ("Spanish", "spa")]), [true, false, true, true])
    }

    func testAnAudioTrackWithNoTitleIsNamedTrackAndItsPosition() throws {
        let source = master(subtitles: [])
        let combined = try HLSManifestGenerator().combine(
            manifests: [source, source],
            audioTrackInfo: [["Index": 1, "Language": "eng", "DisplayTitle": "English"], ["Index": 5, "Language": "spa"]],
            fetchUrls: ["http://server/videos/1/master.m3u8?AudioStreamIndex=1", "http://server/videos/1/master.m3u8?AudioStreamIndex=5"])
        let names = combined.split(separator: "\n").filter { $0.hasPrefix("#EXT-X-MEDIA:TYPE=AUDIO") }.map { $0.contains("NAME=\"Track 2\"") }
        XCTAssertEqual(names, [false, true], combined)
    }

    func testAnUntaggedSubtitleIsNotAutoselectable() throws {
        XCTAssertEqual(try automatic([("English", "eng"), ("Track 3", "Unknown"), ("Track 4", ""), ("Track 5", "und")]), [true, false, false, false])
    }
}
