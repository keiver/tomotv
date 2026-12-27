import XCTest

@testable import TomoEngine

/// The master playlist is the engine's contract with AVFoundation. Most rules
/// here cost the WHOLE file when broken, not just the track they describe:
/// a malformed EXT-X-MEDIA makes AVFoundation reject the master with -12642.
final class MasterPlaylistTests: XCTestCase {
    private func playlist(
        audio: [RemuxAudioTrack] = [],
        subs: [RemuxSubtitle] = [],
        videoRange: String = "SDR",
        codecs: String = "avc1.640028",
        supplementalCodecs: String = "",
        bandwidth: Int = 8_000_000,
        frameRate: Double = 23.976,
        width: Int = 1920,
        height: Int = 1080,
        prefersSDH: Bool = false
    ) throws -> String {
        let s = try RemuxSession(
            config: makeConfig(
                durationSeconds: 30,
                audioTracks: audio,
                subtitles: subs,
                videoRange: videoRange,
                codecs: codecs,
                supplementalCodecs: supplementalCodecs,
                width: width,
                height: height,
                frameRate: frameRate,
                bandwidth: bandwidth
            ))
        defer { s.stop() }
        return s.masterPlaylist(prefersSDH: prefersSDH)
    }

    private func sub(
        _ index: Int, language: String = "eng", isDefault: Bool = false, isForced: Bool = false,
        localVtt: String = "", isEngineText: Bool = false
    )
        -> RemuxSubtitle
    {
        RemuxSubtitle(
            index: index, name: "Track \(index)", language: language,
            vttUrl: localVtt.isEmpty ? "http://x/\(index).vtt" : "", localVtt: localVtt,
            isDefault: isDefault, isForced: isForced, isImage: false, isEngineText: isEngineText)
    }

    private func audio(_ index: Int, language: String = "eng") -> RemuxAudioTrack {
        RemuxAudioTrack(index: index, name: "Audio \(index)", language: language, serverAudioUrl: "")
    }

    /// Measured on a device 2026-08-13 (T05): a FORCED=YES rendition is withheld
    /// from AVKit's picker AND never applied, so the viewer loses the track.
    func testForcedSubtitleIsNeverEmittedAsForced() throws {
        let out = try playlist(subs: [sub(2, isForced: true)])
        XCTAssertFalse(out.contains("FORCED=YES"))
        XCTAssertTrue(out.contains("FORCED=NO"))
        // The intent rides AUTOSELECT instead: it presents itself unasked.
        XCTAssertTrue(out.contains("AUTOSELECT=YES"))
    }

    /// HLS authoring spec 4.5: an SDH track carries both accessibility characteristics; others carry none.
    func testHearingImpairedSubtitleDeclaresSdhCharacteristics() throws {
        var sdh = sub(3)
        sdh.isHearingImpaired = true
        let lines = try playlist(subs: [sub(2, isForced: true), sdh]).split(separator: "\n").filter { $0.hasPrefix("#EXT-X-MEDIA:TYPE=SUBTITLES") }
        XCTAssertEqual(lines.count, 2)
        XCTAssertFalse(lines[0].contains("CHARACTERISTICS"))
        XCTAssertTrue(lines[1].contains(",CHARACTERISTICS=\"public.accessibility.transcribes-spoken-dialog,public.accessibility.describes-music-and-sound\""))
    }

    private func named(_ index: Int, _ name: String, _ language: String) -> RemuxSubtitle {
        RemuxSubtitle(index: index, name: name, language: language, vttUrl: "http://x/\(index).vtt", localVtt: "",
                      isDefault: false, isForced: false, isImage: false, isEngineText: false)
    }

    private func subtitleLines(_ subs: [RemuxSubtitle], prefersSDH: Bool = false) throws -> [Substring] {
        try playlist(subs: subs, prefersSDH: prefersSDH).split(separator: "\n").filter { $0.hasPrefix("#EXT-X-MEDIA:TYPE=SUBTITLES") }
    }

    /// AVFoundation names a rendition from LANGUAGE and CHARACTERISTICS only, never NAME (measured on the Mac:
    /// three "eng" tracks all read "English"), and AVKit's menu lists one entry per name.
    func testATrackTitleNamingARegionOrScriptGoesIntoItsLanguageTag() throws {
        let lines = try subtitleLines([
            named(11, "Latin American - Spanish - SUBRIP", "spa"), named(12, "Spanish - SUBRIP", "spa"),
            named(13, "European - Spanish - SUBRIP", "spa"),
            named(16, "Canadian - French - SUBRIP", "fra"), named(17, "French - SUBRIP", "fra"),
            named(32, "Brazilian - Portuguese - SUBRIP", "por"), named(33, "European - Portuguese - SUBRIP", "por"),
            named(43, "Simplified - Chinese - SUBRIP", "zho"), named(44, "Traditional - Chinese - SUBRIP", "chi"),
            named(6, "European - Catalan - SUBRIP", "cat"),
        ])
        let languages = lines.map { line in line.components(separatedBy: "LANGUAGE=\"")[1].components(separatedBy: "\"")[0] }
        XCTAssertEqual(languages, ["es-419", "spa", "es-ES", "fr-CA", "fra", "pt-BR", "pt-PT", "zh-Hans", "zh-Hant", "cat"])
    }

    func testATagThatAlreadyNamesARegionIsKept() throws {
        let lines = try subtitleLines([named(2, "Latin American - Spanish", "es-MX")])
        XCTAssertTrue(lines[0].contains("LANGUAGE=\"es-MX\""), String(lines[0]))
    }

    /// HLS authoring spec 4.5. Device log 2026-11-02: Jellyfin reported IsHearingImpaired false for a track titled "SDH".
    func testATrackTitledSdhDeclaresSdhCharacteristics() throws {
        let lines = try subtitleLines([named(3, "English - SUBRIP", "eng"), named(4, "SDH - English - SUBRIP", "eng")])
        XCTAssertFalse(lines[0].contains("CHARACTERISTICS"))
        XCTAssertTrue(lines[1].contains(",CHARACTERISTICS=\"public.accessibility.transcribes-spoken-dialog,public.accessibility.describes-music-and-sound\""))
    }

    /// RFC 8216: DEFAULT=YES requires AUTOSELECT=YES. The pair inverted makes
    /// AVFoundation reject the entire master playlist with a bare -12642.
    func testDefaultYesIsNeverPairedWithAutoselectNo() throws {
        let out = try playlist(
            audio: [audio(1), audio(2)],
            subs: [sub(3, isDefault: true), sub(4), sub(5, isForced: true)])
        for line in out.split(separator: "\n") where line.hasPrefix("#EXT-X-MEDIA") {
            if line.contains("DEFAULT=YES") {
                XCTAssertTrue(line.contains("AUTOSELECT=YES"), "illegal pairing: \(line)")
            }
        }
    }

    private func audioDefaults(_ master: String, group: String = "audio") -> [Bool] {
        master.split(separator: "\n").filter { $0.contains("TYPE=AUDIO,GROUP-ID=\"\(group)\"") }.map { $0.contains("DEFAULT=YES,AUTOSELECT=YES") }
    }

    func testTheAudioTrackMarkedDefaultCarriesTheFlagWhereItSits() throws {
        var french = audio(2, language: "fra")
        french.isDefault = true
        let out = try playlist(audio: [audio(1), french, audio(3)])
        XCTAssertEqual(audioDefaults(out), [false, true, false], out)
        let names = out.split(separator: "\n").filter { $0.contains("TYPE=AUDIO") }.map { $0.contains("NAME=\"Audio 2\"") }
        XCTAssertEqual(names, [false, true, false], out)
    }

    func testTheFirstAudioTrackCarriesTheFlagWhenNoneIsMarked() throws {
        XCTAssertEqual(audioDefaults(try playlist(audio: [audio(1), audio(2), audio(3)])), [true, false, false])
    }

    func testOnlyTheFirstOfTwoAudioTracksMarkedDefaultCarriesTheFlag() throws {
        var second = audio(2)
        second.isDefault = true
        var third = audio(3)
        third.isDefault = true
        XCTAssertEqual(audioDefaults(try playlist(audio: [audio(1), second, third])), [false, true, false])
    }

    func testTheServerAudioGroupMarksTheSameTrackDefault() throws {
        var second = serverAudio(4)
        second.isDefault = true
        let session = try gateway(audio: [serverAudio(1), second, serverAudio(7)])
        defer { session.stop() }
        let master = session.masterPlaylist()
        XCTAssertEqual(audioDefaults(master), [false, true, false], master)
        XCTAssertEqual(audioDefaults(master, group: "audio-lo"), [false, true, false], master)
    }

    private func automatic(_ subs: [RemuxSubtitle]) throws -> [Bool] {
        try subtitleLines(subs).map { $0.contains("AUTOSELECT=YES") }
    }

    func testEveryLanguageKeepsOneAutoselectableSubtitle() throws {
        XCTAssertEqual(try automatic([sub(1, isDefault: true), sub(2, language: "fra"), sub(3, language: "spa", isForced: true)]), [true, true, true])
    }

    func testAnUntaggedSubtitleIsAutoselectableOnlyAsTheDefault() throws {
        XCTAssertEqual(try automatic([sub(1, language: ""), sub(2, language: "und"), sub(3, language: "")]), [false, false, false])
        let lines = try subtitleLines([sub(1, language: ""), sub(2, language: "und", isDefault: true), sub(3)])
        XCTAssertEqual(lines.map { $0.contains("AUTOSELECT=YES") }, [false, true, true])
        XCTAssertTrue(lines[1].contains("DEFAULT=YES,AUTOSELECT=YES"), String(lines[1]))
    }

    func testALaterSubtitleOfTheSameLanguageIsNotAutoselectable() throws {
        let subs = [sub(1, language: "fra"), sub(2), sub(3, language: "fra"), sub(4), sub(5, language: "ENG"), sub(6, isForced: true)]
        XCTAssertEqual(try automatic(subs), [true, true, false, false, false, false])
        XCTAssertEqual(try subtitleLines(subs).map { $0.contains("DEFAULT=NO,AUTOSELECT=NO") }, [false, false, true, true, true, true])
    }

    func testTheDefaultSubtitleIsTheAutoselectableOneOfItsLanguage() throws {
        let lines = try subtitleLines([sub(1), sub(2, isDefault: true), sub(3)])
        XCTAssertEqual(lines.map { $0.contains("DEFAULT=YES,AUTOSELECT=YES") }, [false, true, false])
        XCTAssertEqual(lines.map { $0.contains("DEFAULT=NO,AUTOSELECT=NO") }, [true, false, true])
    }

    func testALanguagesAutoselectableSubtitleFollowsTheViewersSdhSetting() throws {
        var sdh = sub(2)
        sdh.isHearingImpaired = true
        let subs = [sub(1), sdh, sub(3, language: "spa")]
        for (prefersSDH, expected) in [(false, [true, false, true]), (true, [false, true, true])] {
            let lines = try subtitleLines(subs, prefersSDH: prefersSDH)
            XCTAssertEqual(lines.map { $0.contains("AUTOSELECT=YES") }, expected, "prefers SDH: \(prefersSDH)")
            XCTAssertTrue(lines[1].contains("CHARACTERISTICS="), String(lines[1]))
        }
    }

    func testAPlainSubtitleIsAutoselectableAheadOfAnEarlierSdhOne() throws {
        var sdh = sub(1)
        sdh.isHearingImpaired = true
        XCTAssertEqual(try subtitleLines([sdh, sub(2)]).map { $0.contains("AUTOSELECT=YES") }, [false, true])
        XCTAssertEqual(try subtitleLines([sdh]).map { $0.contains("AUTOSELECT=YES") }, [true])
    }

    func testAPlainDefaultStaysTheDefaultWhenTheViewerPrefersSdh() throws {
        var sdh = sub(2)
        sdh.isHearingImpaired = true
        let preferred = try subtitleLines([sub(1, isDefault: true), sdh], prefersSDH: true)
        XCTAssertTrue(preferred[0].contains("DEFAULT=YES,AUTOSELECT=YES"), String(preferred[0]))
        XCTAssertTrue(preferred[1].contains("DEFAULT=NO,AUTOSELECT=NO"), String(preferred[1]))
        let plain = try subtitleLines([sub(1, isDefault: true), sdh])
        XCTAssertTrue(plain[0].contains("DEFAULT=YES,AUTOSELECT=YES"), String(plain[0]))
        XCTAssertTrue(plain[1].contains("DEFAULT=NO,AUTOSELECT=NO"), String(plain[1]))
    }

    func testAnSdhDefaultStaysAutoselectableWhenTheViewerDoesNotPreferSdh() throws {
        var sdh = sub(2, isDefault: true)
        sdh.isHearingImpaired = true
        let lines = try subtitleLines([sub(1), sdh])
        XCTAssertTrue(lines[0].contains("DEFAULT=NO,AUTOSELECT=NO"), String(lines[0]))
        XCTAssertTrue(lines[1].contains("DEFAULT=YES,AUTOSELECT=YES"), String(lines[1]))
    }

    func testARegionVariantIsItsOwnLanguage() throws {
        XCTAssertEqual(try automatic([named(11, "Latin American - Spanish", "spa"), named(12, "Spanish", "spa"), named(13, "Spanish 2", "spa")]), [true, true, false])
    }

    func testTwoSpellingsOfOneLanguageShareOneAutoselectableSubtitle() throws {
        let subs = ["eng", "en", "fre", "fr", "fra", "ger", "de"].enumerated().map { sub($0.offset + 1, language: $0.element) }
        XCTAssertEqual(try automatic(subs), [true, false, true, false, false, true, false])
    }

    /// Matroska happily flags several subtitle tracks default at once. Emitting
    /// them all costs the whole file, so the first wins and the rest demote.
    func testOnlyOneSubtitleRenditionIsDefault() throws {
        let out = try playlist(subs: [sub(1, isDefault: true), sub(2, isDefault: true), sub(3, isDefault: true)])
        let defaults = out.split(separator: "\n")
            .filter { $0.hasPrefix("#EXT-X-MEDIA:TYPE=SUBTITLES") && $0.contains("DEFAULT=YES") }
        XCTAssertEqual(defaults.count, 1)
    }

    /// Apple's authoring spec requires LANGUAGE on every non-video EXT-X-MEDIA.
    /// "und" is the BCP 47 subtag for an untagged track.
    func testUntaggedTracksDeclareUnd() throws {
        let out = try playlist(audio: [audio(1, language: ""), audio(2)], subs: [sub(3, language: "")])
        XCTAssertTrue(out.contains("LANGUAGE=\"und\""))
    }

    /// A lone audio track is muxed into the variant; the group shape only
    /// appears with several tracks (or a Slipstream tier, covered on device).
    func testAudioGroupAppearsOnlyWithSeveralTracks() throws {
        XCTAssertFalse(try playlist(audio: [audio(1)]).contains("GROUP-ID=\"audio\""))
        let many = try playlist(audio: [audio(1), audio(2)])
        XCTAssertTrue(many.contains("GROUP-ID=\"audio\""))
        XCTAssertTrue(many.contains(",AUDIO=\"audio\""))
    }

    func testMissingRatesUseActualMediaAndCountMuxedAudioOnce() throws {
        var track = audio(1)
        track.bandwidth = 192_000
        let session = try RemuxSession(config: makeConfig(durationSeconds: 12, audioTracks: [track], bandwidth: 0))
        defer { session.stop() }
        for name in ["master.m3u8", "master1.m3u8"] {
            guard case .temporarilyUnavailable = session.route(name) else { return XCTFail(name) }
        }
        session.renditionBitrates["", default: SegmentBitrates()].record(index: 0, bytes: 900_000, duration: 6)
        XCTAssertTrue(session.masterPlaylist().contains("BANDWIDTH=1200000,AVERAGE-BANDWIDTH=1200000"))
        XCTAssertTrue(try playlist(bandwidth: 3_000_000).contains("BANDWIDTH=3000000"))
    }

    func testLiveMasterCanUseTheFirstPartBeforeACompleteSegment() throws {
        let session = try RemuxSession(config: makeConfig(durationSeconds: 0, bandwidth: 0, isLive: true))
        defer { session.stop() }
        session.inputStreamsResolved = true
        let video = RemuxSession.Rendition(prefix: "", inputStreams: [0], transcoder: nil)
        video.partEndSeconds = 0.5
        session.publishLivePart(Data(count: 100_000), in: video, segment: 0, start: 0, closing: false)
        XCTAssertTrue(session.masterPlaylist().contains("BANDWIDTH=1600000,AVERAGE-BANDWIDTH=1600000"))
    }

    func testPeakUsesSegmentBytesAndDurationsRatherThanAverage() {
        var rates = SegmentBitrates()
        rates.record(index: 0, bytes: 300_000, duration: 6)
        rates.record(index: 1, bytes: 900_000, duration: 6)
        rates.record(index: 2, bytes: 150_000, duration: 6)
        XCTAssertEqual(rates.peak(targetDuration: 12), 1_200_000)
    }

    func testPeakCombinesShortContiguousSegmentsWithinTargetWindow() {
        var rates = SegmentBitrates()
        rates.record(index: 0, bytes: 90_000, duration: 1)
        rates.record(index: 1, bytes: 90_000, duration: 1)
        rates.record(index: 2, bytes: 120_000, duration: 4)
        XCTAssertEqual(rates.peak(targetDuration: 12), 400_000)
        rates.record(index: 2, bytes: 60_000, duration: 4)
        XCTAssertEqual(rates.peak(targetDuration: 12), 320_000)
    }

    func testPeakDoesNotJoinSamplesAcrossASeekGap() {
        var rates = SegmentBitrates()
        rates.record(index: 0, bytes: 90_000, duration: 3)
        rates.record(index: 2, bytes: 120_000, duration: 3)
        XCTAssertNil(rates.peak(targetDuration: 12))
        rates.record(index: 1, bytes: 30_000, duration: 3)
        XCTAssertEqual(rates.peak(targetDuration: 12), 213_334)
    }

    func testIndexedPeakIncludesBurstsBeyondTheOpeningBuffer() {
        let points: [SegmentBitrates.IndexPoint] = [
            .init(seconds: 0, position: 0),
            .init(seconds: 60, position: 3_000_000),
            .init(seconds: 66, position: 6_000_000),
            .init(seconds: 72, position: 6_300_000),
        ]
        XCTAssertEqual(SegmentBitrates.indexedPeak(points: points, durations: [60, 6, 6], targetDuration: 12), 4_000_000)
    }

    func testIndexedPeakIncludesWholeIntervalsAtSegmentBoundaries() {
        let points: [SegmentBitrates.IndexPoint] = [
            .init(seconds: 0, position: 0),
            .init(seconds: 4, position: 100_000),
            .init(seconds: 8, position: 700_000),
            .init(seconds: 12, position: 800_000),
        ]
        XCTAssertEqual(SegmentBitrates.indexedPeak(points: points, durations: [6, 6], targetDuration: 12), 933_334)
    }

    func testIndexedPeakUsesPlaylistPrecisionAtExactCuts() {
        let cut = 6.006
        for instant in [cut.nextUp, cut.nextDown] {
            let points: [SegmentBitrates.IndexPoint] = [
                .init(seconds: 0, position: 0),
                .init(seconds: instant, position: 600_600),
                .init(seconds: 12.012, position: 1_201_200),
            ]
            XCTAssertEqual(SegmentBitrates.indexedPeak(points: points, durations: [cut, cut], targetDuration: 7), 800_000)
        }
    }

    func testPeakWindowIncludesTheLastPermittedHalfSecond() {
        for (length, expected) in [(3.5, 640_000), (3.500001, 488_889)] {
            var rates = SegmentBitrates()
            rates.record(index: 0, bytes: 450_000, duration: length)
            rates.record(index: 1, bytes: 100_000, duration: 5.5)
            rates.record(index: 2, bytes: 450_000, duration: 3.5)
            let points: [SegmentBitrates.IndexPoint] = [
                .init(seconds: 0, position: 0),
                .init(seconds: length, position: 450_000),
                .init(seconds: length + 5.5, position: 550_000),
                .init(seconds: length + 9, position: 1_000_000),
            ]
            XCTAssertEqual(rates.peak(targetDuration: 8), expected)
            XCTAssertEqual(SegmentBitrates.indexedPeak(points: points, durations: [length, 5.5, 3.5], targetDuration: 8), expected)
        }
    }

    func testInvalidByteIndexDoesNotProduceAPeak() {
        let points: [SegmentBitrates.IndexPoint] = [
            .init(seconds: 0, position: 1_000),
            .init(seconds: 6, position: 0),
        ]
        XCTAssertNil(SegmentBitrates.indexedPeak(points: points, durations: [6], targetDuration: 12))
    }

    private func splitAudioOriginal(video: Int, source: Int, indexed: Int) throws -> String {
        let surround = RemuxAudioTrack(index: 1, name: "Surround", language: "eng", serverAudioUrl: "", bandwidth: 2_000_000)
        let stereo = RemuxAudioTrack(index: 2, name: "Stereo", language: "eng", serverAudioUrl: "", bandwidth: 640_000)
        var config = makeConfig(durationSeconds: 12, audioTracks: [surround, stereo])
        config.primaryVideoBandwidth = video
        config.sourceBandwidth = source
        let session = try RemuxSession(config: config)
        defer { session.stop() }
        session.indexedSourcePeak = indexed
        return try XCTUnwrap(variants(session.masterPlaylist(), uri: "media.m3u8").first)
    }

    /// The indexed peak spans every stream of the file, so the audio the group adds is not in it a second time.
    func testIndexedPeakCountsSplitAudioOnce() throws {
        let known = try splitAudioOriginal(video: 20_000_000, source: 21_500_000, indexed: 25_500_000)
        XCTAssertTrue(known.contains(":BANDWIDTH=26000000,AVERAGE-BANDWIDTH=22000000,"), known)
        let unknown = try splitAudioOriginal(video: 0, source: 0, indexed: 9_000_000)
        XCTAssertTrue(unknown.contains(":BANDWIDTH=9000000,AVERAGE-BANDWIDTH=8000000,"), unknown)
    }

    func testMeasuredPeaksKeepOriginalAndBridgeAveragesSeparate() throws {
        let session = try gateway(audio: [serverAudio(1), serverAudio(2)])
        defer { session.stop() }
        session.renditionBitrates["", default: SegmentBitrates()].record(index: 0, bytes: 7_500_000, duration: 6)
        session.renditionBitrates["a0", default: SegmentBitrates()].record(index: 0, bytes: 600_000, duration: 6)
        session.renditionBitrates["a1", default: SegmentBitrates()].record(index: 0, bytes: 720_000, duration: 6)
        let originals = variants(session.masterPlaylist(), uri: "media.m3u8")
        XCTAssertTrue(originals[0].contains(":BANDWIDTH=10960000,AVERAGE-BANDWIDTH=6640000,"))
        XCTAssertTrue(originals[1].contains(":BANDWIDTH=10120000,AVERAGE-BANDWIDTH=6120000,"))
    }

    func testContainerPeakAlreadyIncludesAudio() throws {
        let session = try gateway(audio: [serverAudio(1)])
        defer { session.stop() }
        session.indexedSourcePeak = 9_000_000
        let originals = variants(session.masterPlaylist(), uri: "media.m3u8")
        XCTAssertEqual(originals.count, 2)
        XCTAssertTrue(try XCTUnwrap(originals.first).contains(":BANDWIDTH=9000000,"))
        XCTAssertTrue(try XCTUnwrap(originals.last).contains(":BANDWIDTH=8480000,"))
        session.renditionBitrates["", default: SegmentBitrates()].record(index: 0, bytes: 7_500_000, duration: 6)
        let measured = variants(session.masterPlaylist(), uri: "media.m3u8")
        XCTAssertTrue(try XCTUnwrap(measured.first).contains(":BANDWIDTH=10640000,"))
        XCTAssertTrue(try XCTUnwrap(measured.last).contains(":BANDWIDTH=10120000,"))
    }

    func testMuxedAudioIsNotAddedToMeasuredPrimaryTwice() throws {
        let session = try RemuxSession(config: makeConfig(durationSeconds: 18, audioTracks: [serverAudio(1)], bandwidth: 640_000))
        defer { session.stop() }
        session.renditionBitrates["", default: SegmentBitrates()].record(index: 0, bytes: 900_000, duration: 6)
        XCTAssertTrue(session.masterPlaylist().contains(":BANDWIDTH=1200000,AVERAGE-BANDWIDTH=640000,"))
    }

    /// With the attribute absent AVFoundation offers an empty legible option
    /// that AVKit lists as "CC" and that draws nothing (measured on T88).
    func testClosedCaptionsAreDeclaredNone() throws {
        XCTAssertTrue(try playlist().contains("CLOSED-CAPTIONS=NONE"))
    }

    /// AVFoundation hard-fails PQ content in a variant that does not declare it
    /// (-12927). Audio-only sessions pass an empty range and omit the attribute.
    func testVideoRangeIsDeclaredWhenPresentAndOmittedWhenEmpty() throws {
        XCTAssertTrue(try playlist(videoRange: "PQ").contains("VIDEO-RANGE=PQ"))
        XCTAssertFalse(try playlist(videoRange: "").contains("VIDEO-RANGE"))
    }

    /// Trailing zeros trimmed so 24.0 reads as 24 and 23.976 survives.
    func testFrameRateTrimsTrailingZeros() throws {
        XCTAssertTrue(try playlist(frameRate: 24.0).contains("FRAME-RATE=24,"))
        XCTAssertTrue(try playlist(frameRate: 23.976).contains("FRAME-RATE=23.976,"))
    }

    func testResolutionOmittedWhenUnknown() throws {
        XCTAssertFalse(try playlist(width: 0, height: 0).contains("RESOLUTION="))
        XCTAssertTrue(try playlist().contains("RESOLUTION=1920x1080"))
    }

    /// Dolby Vision profile 8.1/8.4 rides alongside CODECS, never replacing it:
    /// the base layer is real HDR10, so a player that ignores the attribute
    /// keeps playing exactly what it plays today.
    func testDolbyVisionRidesAlongsideCodecsWithoutReplacingThem() throws {
        let out = try playlist(videoRange: "PQ", codecs: "hvc1.2.4.L150.B0,ec-3", supplementalCodecs: "dvh1.08.06/db1p")
        XCTAssertTrue(out.contains("CODECS=\"hvc1.2.4.L150.B0,ec-3\""))
        XCTAssertTrue(out.contains("SUPPLEMENTAL-CODECS=\"dvh1.08.06/db1p\""))
        XCTAssertTrue(out.contains("VIDEO-RANGE=PQ"))
    }

    func testSupplementalCodecsIsOmittedWhenAbsent() throws {
        XCTAssertFalse(try playlist().contains("SUPPLEMENTAL-CODECS"))
    }

    /// It names the same rendition's optional decode, so it cannot appear
    /// without the CODECS it supplements.
    func testSupplementalCodecsNeverAppearsWithoutCodecs() throws {
        let out = try playlist(codecs: "", supplementalCodecs: "dvh1.08.06/db1p")
        XCTAssertFalse(out.contains("SUPPLEMENTAL-CODECS"))
    }

    private func subtitlePlaylist(_ sub: RemuxSubtitle) throws -> String {
        let s = try RemuxSession(config: makeConfig(durationSeconds: 30, subtitles: [sub]))
        defer { s.stop() }
        return try XCTUnwrap(s.subtitlePlaylist(streamIndex: sub.index))
    }

    func testStreamedTextTrackResolvesToTheLoopback() throws {
        let out = try subtitlePlaylist(sub(3))
        XCTAssertTrue(out.contains("sub3.vtt"))
        XCTAssertFalse(out.contains("http://x/"))
    }

    /// A downloaded track resolves to our own loopback path instead. AVFoundation will not
    /// follow a file:// segment out of an http playlist: it fails the asset with -12881,
    /// which took the whole video down, not just the subtitle.
    func testDownloadedTextTrackResolvesToTheLoopback() throws {
        let out = try subtitlePlaylist(sub(3, localVtt: "file:///downloads/a/sub.3.vtt"))
        XCTAssertTrue(out.contains("sub3.vtt"))
        XCTAssertFalse(out.contains("file://"))
        XCTAssertFalse(out.contains("http://x/"))
    }

    /// A ladder session: its default link is under the carry margin (6.64 Mb/s x 1.2), or the master names the copy alone.
    private func gateway(audio: [RemuxAudioTrack], videoRange: String = "SDR", link: Double = 6_000_000) throws -> RemuxSession {
        var config = makeConfig(
            durationSeconds: 18, audioTracks: audio, videoRange: videoRange,
            codecs: "hvc1.2.4.L150.B0,ec-3", supplementalCodecs: videoRange == "PQ" ? "dvh1.08.06/db1p" : "",
            bandwidth: 6_640_000,
            tiers: [
                TierConfig(playlistUrl: "http://tier.test/t0.m3u8", bandwidth: 260_000, codecs: "avc1.64000C,mp4a.40.2", width: 256, height: 144),
                TierConfig(playlistUrl: "http://tier.test/t1.m3u8", bandwidth: 1_620_000, codecs: "avc1.64001F,mp4a.40.2", width: 854, height: 480),
            ])
        config.primaryVideoCodecs = "hvc1.2.4.L150.B0"
        config.primaryVideoBandwidth = 6_000_000
        let session = try RemuxSession(config: config)
        session.gridResolved = true
        session.adoptedStarts = [0, 6, 12]
        session.adoptedDurations = [6, 6, 6]
        session.sourceReady = true
        session.sourceState = .ready
        session.copyVerdict = .listed
        session.testLinkBps = link
        session.linkProbeDone = true
        session.openingRung = 0
        return session
    }

    private func serverAudio(_ index: Int, name: String = "English", usesServerAudio: Bool = false) -> RemuxAudioTrack {
        var track = RemuxAudioTrack(index: index, name: name, language: "eng", serverAudioUrl: "http://tier.test/audio\(index).m3u8")
        track.serverAudioChannels = 2
        track.usesServerAudio = usesServerAudio
        track.codecs = usesServerAudio ? "mp4a.40.2" : "ec-3"
        track.bandwidth = usesServerAudio ? 120_000 : 640_000
        track.identity = "source:\(index)"
        return track
    }

    private func variants(_ master: String, uri: String) -> [String] {
        let lines = master.components(separatedBy: "\n")
        return lines.indices.filter { $0 > 0 && lines[$0] == uri }.map { lines[$0 - 1] }
    }

    func testOriginalVideoHasBothAudioAssociationsAndEachRungAppearsOnce() throws {
        let session = try gateway(audio: [serverAudio(1)])
        defer { session.stop() }
        let master = session.masterPlaylist()
        let originals = variants(master, uri: "media.m3u8")
        XCTAssertEqual(originals.count, 2)
        XCTAssertTrue(originals[0].contains("AUDIO=\"audio\""))
        XCTAssertTrue(originals[0].contains("CODECS=\"hvc1.2.4.L150.B0,ec-3\""))
        XCTAssertTrue(originals[0].contains("BANDWIDTH=6640000,"))
        XCTAssertTrue(originals[1].contains("AUDIO=\"audio-lo\""))
        XCTAssertTrue(originals[1].contains("CODECS=\"hvc1.2.4.L150.B0,mp4a.40.2\""))
        XCTAssertTrue(originals[1].contains("BANDWIDTH=6120000,"))
        XCTAssertTrue(originals[1].contains("AVERAGE-BANDWIDTH=6120000,"))
        for uri in ["t0.m3u8", "t1.m3u8"] {
            let entries = variants(master, uri: uri)
            XCTAssertEqual(entries.count, 1)
            XCTAssertTrue(entries.first?.contains("AUDIO=\"audio-lo\"") == true)
            XCTAssertFalse(entries.first?.contains("ec-3") == true)
        }
    }

    func testLocalSdrScoreWhenOpeningServerVariantFails() throws {
        let session = try gateway(audio: [serverAudio(1)], videoRange: "PQ")
        defer { session.stop() }
        session.sdrSelection = makeSdrSelection()
        session.rungsUnavailable.insert(1)
        var failure = SupplierRecoveryState()
        failure.record(.http(404), now: Date())
        session.supplierRecovery[.rung(0)] = failure
        let master = session.masterPlaylist()
        XCTAssertTrue(variants(master, uri: "t0.m3u8").isEmpty)
        XCTAssertTrue(try XCTUnwrap(variants(master, uri: "media.m3u8").first).contains(",SCORE=4"))
        XCTAssertTrue(try XCTUnwrap(variants(master, uri: "sdr.m3u8").first).contains(",SCORE=1"))
    }

    func testSdrSettingsKeepTheSourceSizeAndVideoRate() {
        let full = VideoTranscoder.SDRSettings(width: 3840, height: 2160, frameRate: 24, sourceVideoRate: 90_000_000)
        XCTAssertEqual(full.width, 3840)
        XCTAssertEqual(full.height, 2160)
        XCTAssertEqual(full.target, 90_000_000)
        let unknown = VideoTranscoder.SDRSettings(width: 3840, height: 2160, frameRate: 30, sourceVideoRate: 0)
        XCTAssertEqual(unknown.target, 0)
        let small = VideoTranscoder.SDRSettings(width: 960, height: 540, frameRate: 24, sourceVideoRate: 0)
        XCTAssertEqual(small.target, 0)
        let low = VideoTranscoder.SDRSettings(width: 1920, height: 1080, frameRate: 24, sourceVideoRate: 900_000)
        XCTAssertEqual(low.target, 900_000)
    }

    func testLocalSdrLineDeclaresItsEncoderCodecsAtTheSourceSize() throws {
        let audio = RemuxAudioTrack(index: 1, name: "Stereo", language: "eng", serverAudioUrl: "", codecs: "mp4a.40.2")
        var config = makeConfig(durationSeconds: 12, audioTracks: [audio], videoRange: "PQ", width: 3840, height: 2160)
        config.primaryVideoBandwidth = 31_000_000
        let session = try RemuxSession(config: config)
        defer { session.stop() }
        session.sdrSelection = makeSdrSelection(width: 3840, height: 2160, videoRate: config.primaryVideoBandwidth, codecs: "hvc1.2.4.L150.B0")
        let master = session.masterPlaylist()
        let line = try XCTUnwrap(variants(master, uri: "sdr.m3u8").first)
        for uri in ["media.m3u8", "sdr.m3u8"] {
            XCTAssertTrue(try XCTUnwrap(variants(master, uri: uri).first).contains(",AVERAGE-BANDWIDTH=31000000,"))
        }
        XCTAssertTrue(line.contains(",VIDEO-RANGE=SDR,CODECS=\"hvc1.2.4.L150.B0,mp4a.40.2\",RESOLUTION=3840x2160,"), line)
    }

    func testPrimaryEstimateUsesNegotiatedRateBeforeDeferredInit() throws {
        let audio = RemuxAudioTrack(index: 1, name: "Stereo", language: "eng", serverAudioUrl: "", bandwidth: 200_000)
        var config = makeConfig(durationSeconds: 12, audioTracks: [audio], bandwidth: 44_000_000)
        config.primaryVideoBandwidth = 43_800_000
        let session = try RemuxSession(config: config)
        defer { session.stop() }
        let output = VideoCodecDeclaration.Configuration(codecs: "hvc1.2.4.L153.B0", width: 1920, height: 1080, isBT709VideoRange: false)
        session.primarySelection = .init(target: 40_000_000, configuration: output)
        let primary = try XCTUnwrap(variants(session.masterPlaylist(), uri: "media.m3u8").first)
        XCTAssertTrue(primary.contains(output.codecs), primary)
        XCTAssertTrue(primary.contains("AVERAGE-BANDWIDTH=40200000,"), primary)
        XCTAssertEqual(session.sourceBandwidth, 44_000_000)
    }

    func testLocalSdrNegotiatedRateOnlyChangesSdrEstimate() throws {
        let audio = RemuxAudioTrack(index: 1, name: "Stereo", language: "eng", serverAudioUrl: "", bandwidth: 200_000)
        var config = makeConfig(durationSeconds: 12, audioTracks: [audio], videoRange: "PQ")
        config.primaryVideoBandwidth = 92_000_000
        let session = try RemuxSession(config: config)
        defer { session.stop() }
        session.sdrSelection = makeSdrSelection(videoRate: 61_000_000)
        let master = session.masterPlaylist()
        XCTAssertTrue(try XCTUnwrap(variants(master, uri: "media.m3u8").first).contains("AVERAGE-BANDWIDTH=92200000,"))
        XCTAssertTrue(try XCTUnwrap(variants(master, uri: "sdr.m3u8").first).contains(":BANDWIDTH=61200000,AVERAGE-BANDWIDTH=61200000,"), master)
    }

    func testLocalHdrPreferenceAndSharedAudioMeasurements() throws {
        let audio = RemuxAudioTrack(index: 1, name: "Stereo", language: "eng", serverAudioUrl: "", bandwidth: 200_000)
        let session = try RemuxSession(config: makeConfig(durationSeconds: 12, audioTracks: [audio], videoRange: "PQ"))
        defer { session.stop() }
        session.sdrSelection = makeSdrSelection()
        let initial = session.masterPlaylist()
        XCTAssertTrue(initial.contains("#EXT-X-VERSION:10"))
        XCTAssertTrue(try XCTUnwrap(variants(initial, uri: "media.m3u8").first).contains(",SCORE=2,"))
        let sdr = try XCTUnwrap(variants(initial, uri: "sdr.m3u8").first)
        XCTAssertTrue(sdr.contains(":BANDWIDTH=8000000,AVERAGE-BANDWIDTH=8000000,SCORE=1,"), sdr)
        XCTAssertNil(session.sdrPipeline)
        session.renditionBitrates["sdr", default: SegmentBitrates()].record(index: 0, bytes: 750_000, duration: 6)
        XCTAssertEqual(variants(session.masterPlaylist(), uri: "sdr.m3u8").first, sdr)
        session.renditionBitrates["sdr", default: SegmentBitrates()].record(index: 1, bytes: 375_000, duration: 6)
        for index in 0...1 {
            session.renditionBitrates["a0", default: SegmentBitrates()].record(index: index, bytes: 75_000, duration: 6)
            session.renditionBitrates["", default: SegmentBitrates()].record(index: index, bytes: 3_000_000, duration: 6)
        }
        let measured = session.masterPlaylist()
        XCTAssertTrue(try XCTUnwrap(variants(measured, uri: "sdr.m3u8").first).contains(":BANDWIDTH=1100000,AVERAGE-BANDWIDTH=850000,"))
        XCTAssertTrue(try XCTUnwrap(variants(measured, uri: "media.m3u8").first).contains(":BANDWIDTH=4100000,AVERAGE-BANDWIDTH=4100000,"))
    }

    func testLocalSdrSeparatesMeasuredPeakAndAverage() throws {
        let session = try RemuxSession(config: makeConfig(durationSeconds: 12, videoRange: "PQ"))
        defer { session.stop() }
        session.sdrSelection = makeSdrSelection()
        session.renditionBitrates["sdr", default: SegmentBitrates()].record(index: 0, bytes: 15_000_000, duration: 6)
        session.renditionBitrates["sdr", default: SegmentBitrates()].record(index: 1, bytes: 1_500_000, duration: 6)
        let line = try XCTUnwrap(variants(session.masterPlaylist(), uri: "sdr.m3u8").first)
        XCTAssertTrue(line.contains("BANDWIDTH=20000000,AVERAGE-BANDWIDTH=11000000,"), line)
        XCTAssertTrue(line.contains(",SCORE=1,"))
    }

    func testLocalSdrIsListedOnlyWhenServerSdrIsAbsent() throws {
        for link in [6_000_000.0, 30_000_000.0] {
            let session = try gateway(audio: [serverAudio(1)], videoRange: "PQ", link: link)
            defer { session.stop() }
            session.sdrSelection = makeSdrSelection()
            let master = session.masterPlaylist()
            XCTAssertFalse(variants(master, uri: "media.m3u8").isEmpty)
            let server = !variants(master, uri: "t0.m3u8").isEmpty
            XCTAssertEqual(server, link == 6_000_000)
            XCTAssertEqual(variants(master, uri: "sdr.m3u8").count, server ? 0 : 1)
            XCTAssertNil(session.sdrPipeline)
        }
    }

    func testHdrMetadataStaysOnBothOriginalEntriesAndNotTheSdrRungs() throws {
        for range in ["PQ", "HLG"] {
            let session = try gateway(audio: [serverAudio(1)], videoRange: range)
            defer { session.stop() }
            let master = session.masterPlaylist()
            for original in variants(master, uri: "media.m3u8") {
                XCTAssertTrue(original.contains("VIDEO-RANGE=\(range)"))
                XCTAssertTrue(original.contains("RESOLUTION=1920x1080"))
                XCTAssertTrue(original.contains("FRAME-RATE=23.976"))
                XCTAssertEqual(original.contains("SUPPLEMENTAL-CODECS=\"dvh1.08.06/db1p\""), range == "PQ")
            }
            for uri in ["t0.m3u8", "t1.m3u8"] {
                let rung = try XCTUnwrap(variants(master, uri: uri).first)
                XCTAssertTrue(rung.contains("VIDEO-RANGE=SDR"))
                XCTAssertFalse(rung.contains("SUPPLEMENTAL-CODECS"))
                XCTAssertFalse(rung.contains("hvc1"))
            }
        }
    }

    func testQualityScoresPreferOriginalAudioEvenWhenTheServerAssociationCostsMore() throws {
        for audioBandwidth in [32_001, 120_000, 640_000] {
            var audio = serverAudio(1)
            audio.codecs = "mp4a.40.5"
            audio.bandwidth = audioBandwidth
            let session = try gateway(audio: [audio])
            defer { session.stop() }
            let master = session.masterPlaylist()
            let originals = variants(master, uri: "media.m3u8")
            XCTAssertEqual(originals.count, 2)
            XCTAssertTrue(originals[0].contains(",SCORE=4"))
            XCTAssertTrue(originals[0].contains("BANDWIDTH=\(6_000_000 + audioBandwidth),"))
            XCTAssertTrue(originals[1].contains(",SCORE=3"))
            XCTAssertTrue(originals[1].contains("BANDWIDTH=6120000,"))
            XCTAssertTrue(try XCTUnwrap(variants(master, uri: "t0.m3u8").first).contains(",SCORE=1"))
            XCTAssertTrue(try XCTUnwrap(variants(master, uri: "t1.m3u8").first).contains(",SCORE=2"))
            XCTAssertTrue(master.components(separatedBy: "\n").filter { $0.hasPrefix("#EXT-X-STREAM-INF:") }.allSatisfy { $0.contains(",SCORE=") })
            XCTAssertTrue(master.contains("#EXT-X-VERSION:10\n"))
        }
    }

    func testServerBackedTrackKeepsItsCataloguePositionInBothGroups() throws {
        let session = try gateway(audio: [serverAudio(1), serverAudio(4, usesServerAudio: true), serverAudio(7)])
        defer { session.stop() }
        let master = session.masterPlaylist()
        let sourceTracks = master.components(separatedBy: "\n").filter { $0.contains("GROUP-ID=\"audio\"") }
        XCTAssertEqual(sourceTracks.count, 3)
        XCTAssertTrue(sourceTracks[0].contains("URI=\"a0.m3u8\""))
        XCTAssertTrue(sourceTracks[1].contains("URI=\"a1s.m3u8\""))
        XCTAssertTrue(sourceTracks[2].contains("URI=\"a2.m3u8\""))
        let serverTracks = master.components(separatedBy: "\n").filter { $0.contains("GROUP-ID=\"audio-lo\"") }
        XCTAssertEqual(serverTracks.count, 3)
        for position in sourceTracks.indices {
            XCTAssertTrue(serverTracks[position].contains("URI=\"a\(position)s.m3u8\""))
            let name = try XCTUnwrap(sourceTracks[position].components(separatedBy: "NAME=\"").last?.components(separatedBy: "\"").first)
            XCTAssertTrue(serverTracks[position].contains("NAME=\"\(name)\""))
        }
        XCTAssertTrue(variants(master, uri: "media.m3u8")[0].contains("CODECS=\"hvc1.2.4.L150.B0,ec-3,mp4a.40.2\""))
    }

    func testSingleServerBackedTrackUsesAnAudioGroupWithoutALadder() throws {
        let master = try playlist(audio: [serverAudio(4, usesServerAudio: true)])
        XCTAssertTrue(master.contains("GROUP-ID=\"audio\""))
        XCTAssertTrue(master.contains("URI=\"a0s.m3u8\""))
        XCTAssertFalse(master.contains("GROUP-ID=\"audio-lo\""))
        XCTAssertEqual(variants(master, uri: "media.m3u8").count, 1)
    }

    func testEncodedAudioCodecAlternativesAreFlattenedWithoutDuplicates() throws {
        var encoded = serverAudio(1)
        encoded.codecs = "fLaC,mp4a.40.2"
        encoded.bandwidth = 4_000_000
        let session = try gateway(audio: [encoded, serverAudio(4, usesServerAudio: true)])
        defer { session.stop() }
        let original = try XCTUnwrap(variants(session.masterPlaylist(), uri: "media.m3u8").first)
        XCTAssertTrue(original.contains("CODECS=\"hvc1.2.4.L150.B0,fLaC,mp4a.40.2\""))
        XCTAssertTrue(original.contains("BANDWIDTH=10000000,"))
    }

    func testNamesAreSafeAndUniqueAfterSanitization() {
        let names = RemuxSession.renditionNames([
            (name: "English\"\r\n", index: 1),
            (name: "English'", index: 2),
            (name: "English' (2)", index: 3),
            (name: "", index: 4),
        ])
        XCTAssertEqual(Set(names).count, names.count)
        XCTAssertTrue(names.allSatisfy { !$0.contains("\"") && !$0.contains("\n") && !$0.contains("\r") })
        XCTAssertEqual(names[0], "English'")
        XCTAssertEqual(names[1], "English' (2)")
        XCTAssertEqual(names[3], "Track 4")
    }

    func testResolvedOutputReplacesGuessedCodecsAndDeclaresNativeChannels() throws {
        var encoded = serverAudio(1)
        encoded.codecs = "fLaC,mp4a.40.2"
        let session = try gateway(audio: [encoded])
        defer { session.stop() }
        session.resolvedVideoCodecs = "hvc1.1.6.L93.80"
        session.resolvedAudioCodecs = ["a0": "fLaC"]
        session.resolvedAudioChannels = ["a0": 6]
        let master = session.masterPlaylist()
        let originals = variants(master, uri: "media.m3u8")
        XCTAssertTrue(originals[0].contains("CODECS=\"hvc1.1.6.L93.80,fLaC\""))
        XCTAssertTrue(originals[1].contains("CODECS=\"hvc1.1.6.L93.80,mp4a.40.2\""))
        XCTAssertTrue(master.components(separatedBy: "\n").first { $0.contains("GROUP-ID=\"audio\"") }?.contains("CHANNELS=\"6\"") == true)
        XCTAssertTrue(master.components(separatedBy: "\n").first { $0.contains("GROUP-ID=\"audio-lo\"") }?.contains("CHANNELS=\"2\"") == true)
    }

    /// A link that carries the copy never reaches a server rung: the master names the copy alone, with
    /// no rung, no server audio group and no bridge, and says so to the app. Under the margin the ladder opens it.
    func testALinkThatCarriesTheCopyGetsTheCopyAlone() throws {
        XCTAssertEqual(RemuxSession.copyLeadsMargin, 1.2)
        XCTAssertEqual(RemuxSession.openingRungShare, 6)
        for multiplier in [1.19, 1.2, 30.0] {
            let session = try gateway(audio: [serverAudio(1)], link: 6_640_000 * multiplier)
            defer { session.stop() }
            var reports: [[String: Any]] = []
            session.onTier = { reports.append($0) }
            let master = session.masterPlaylist()
            let uris = master.components(separatedBy: "\n").filter { !$0.isEmpty && !$0.hasPrefix("#") }
            if multiplier < 1.2 {
                XCTAssertEqual(uris.first, "t0.m3u8", "\(multiplier)x")
                XCTAssertEqual(reports.last?["state"] as? String, "listed")
                XCTAssertFalse(session.copyOnlyMaster)
            } else {
                XCTAssertEqual(uris, ["media.m3u8"], "\(multiplier)x")
                XCTAssertFalse(master.contains("audio-lo"), "\(multiplier)x")
                XCTAssertFalse(master.contains("a0s.m3u8"), "\(multiplier)x")
                XCTAssertFalse(master.contains("SCORE="), "\(multiplier)x")
                XCTAssertEqual(reports.last?["state"] as? String, "copy")
                XCTAssertNil(reports.last?["reason"])
                XCTAssertTrue(session.copyOnlyMaster)
            }
        }
    }

    /// A link that carries the copy latches no opening rung, so no server transcode starts.
    func testALinkThatCarriesTheCopyStartsNoOpeningRung() throws {
        let session = try gateway(audio: [serverAudio(1)], link: 200_000_000)
        defer { session.stop() }
        session.openingRung = nil
        session.chooseOpeningRung(linkBps: 200_000_000)
        XCTAssertNil(session.openingRung)
        session.chooseOpeningRung(linkBps: 6_000_000)
        XCTAssertNotNil(session.openingRung, "under the margin the ladder opens the session")
    }

    /// With the copy as the only variant, a link reading under the margin cannot defer it: there is nowhere else to go.
    func testACopyOnlySessionNeverDefersItsCopyOnTheLink() throws {
        let session = try gateway(audio: [serverAudio(1)], link: 200_000_000)
        defer { session.stop() }
        _ = session.masterPlaylist()
        XCTAssertTrue(session.copyOnlyMaster)
        session.testLinkBps = 1_000_000
        XCTAssertNil(session.copyResponseDeferral())
        XCTAssertTrue(session.awaitCopyAdmission(until: Date()), "the copy the master lists alone is admitted on any link")
        session.sourceState = .retryWait
        session.sourceRetryAt = .distantPast
        XCTAssertTrue(session.wakeSourceIfAffordable(), "a retrying copy-only source wakes on any link")
    }

    func testRetryWaitingSourceWithoutALadderRemainsListedAndRecoverable() throws {
        let session = try RemuxSession(config: makeConfig(durationSeconds: 18))
        defer { session.stop() }
        session.sourceState = .retryWait
        session.recovering = true
        session.sourceRetryAt = Date().addingTimeInterval(10)
        let master = session.masterPlaylist()
        XCTAssertFalse(session.hasFailed)
        XCTAssertEqual(session.sourceState, .retryWait)
        XCTAssertTrue(session.recovering)
        XCTAssertTrue(session.reportsCopyListed)
        XCTAssertEqual(variants(master, uri: "media.m3u8").count, 1)
        XCTAssertFalse(session.wakeSourceIfAffordable(now: session.sourceRetryAt.addingTimeInterval(-1)))
        XCTAssertTrue(session.wakeSourceIfAffordable(now: session.sourceRetryAt))
    }

    func testRetryWaitingSourceSurvivesADeclinedConfiguredLadder() throws {
        let session = try gateway(audio: [serverAudio(1)])
        defer { session.stop() }
        session.adoptedStarts = []
        session.adoptedDurations = []
        session.sourceState = .retryWait
        session.sourceReady = false
        session.recovering = true
        let master = session.masterPlaylist()
        XCTAssertFalse(session.hasFailed)
        XCTAssertEqual(session.sourceState, .retryWait)
        XCTAssertTrue(session.reportsCopyListed)
        XCTAssertFalse(master.contains("\nt0.m3u8\n"))
        XCTAssertFalse(variants(master, uri: "media.m3u8").isEmpty)
    }

    private func serverOnlyGateway(audio: [RemuxAudioTrack] = []) throws -> RemuxSession {
        var config = makeConfig(
            durationSeconds: 18, audioTracks: audio, codecs: "", bandwidth: 8_000_000,
            tiers: [TierConfig(playlistUrl: "http://tier.test/t0.m3u8", bandwidth: 400_000,
                               codecs: audio.isEmpty ? "avc1.640015" : "avc1.640015,mp4a.40.2", width: 426, height: 240)])
        config.serverVideoOnly = true
        let session = try RemuxSession(config: config)
        session.gridResolved = true
        session.adoptedStarts = [0, 6, 12]
        session.adoptedDurations = [6, 6, 6]
        session.copyVerdict = .withheld
        session.testLinkBps = 1_500_000
        session.linkProbeDone = true
        session.openingRung = 0
        return session
    }

    func testServerVideoOnlyWithoutAudioDeclaresOnlyVideoRungs() throws {
        let session = try serverOnlyGateway()
        defer { session.stop() }
        let master = session.masterPlaylist()
        let rung = try XCTUnwrap(variants(master, uri: "t0.m3u8").first)
        XCTAssertEqual(session.sourceState, .unavailable)
        XCTAssertFalse(session.hasFailed)
        XCTAssertFalse(session.reportsCopyListed)
        XCTAssertFalse(master.contains("media.m3u8"))
        XCTAssertFalse(master.contains("TYPE=AUDIO"))
        XCTAssertFalse(rung.contains(",AUDIO="))
        XCTAssertTrue(rung.contains("CODECS=\"avc1.640015\""))
        XCTAssertTrue(rung.contains("VIDEO-RANGE=SDR"))
        XCTAssertTrue(rung.contains("CLOSED-CAPTIONS=NONE"))
    }

    func testServerVideoOnlyUsesEveryServerAudioTrackWithoutListingTheOriginal() throws {
        let session = try serverOnlyGateway(audio: [serverAudio(1, usesServerAudio: true), serverAudio(4, usesServerAudio: true)])
        defer { session.stop() }
        let master = session.masterPlaylist()
        XCTAssertFalse(master.contains("media.m3u8"))
        let tracks = master.components(separatedBy: "\n").filter { $0.contains("GROUP-ID=\"audio-lo\"") }
        XCTAssertEqual(tracks.count, 2)
        XCTAssertTrue(tracks[0].contains("URI=\"a0s.m3u8\""))
        XCTAssertTrue(tracks[1].contains("URI=\"a1s.m3u8\""))
        XCTAssertTrue(variants(master, uri: "t0.m3u8").first?.contains("AUDIO=\"audio-lo\"") == true)
    }

    func testUnavailableOriginalIsNotInventedWhenEveryRungIsRetired() throws {
        let session = try serverOnlyGateway()
        defer { session.stop() }
        session.rungsUnavailable.insert(0)
        let master = session.masterPlaylist()
        XCTAssertFalse(master.contains("media.m3u8"))
        XCTAssertFalse(session.reportsCopyListed)
    }
}
