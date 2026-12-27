// swift-tools-version: 6.0
import PackageDescription

// Host-side test package for Tomo's own native modules. The engine's package is
// packages/tomo-engine; it also supplies the Libarchive xcframework linked here.
let package = Package(
    name: "TomoBooks",
    platforms: [.macOS(.v14)],
    products: [
        .library(name: "TomoBooks", targets: ["TomoBooks"]),
        .library(name: "TomoTunerGroups", targets: ["TomoTunerGroups"]),
    ],
    dependencies: [
        .package(name: "TomoEngine", path: "../../packages/tomo-engine"),
    ],
    targets: [
        .target(
            name: "TomoMacTabBar",
            path: "MacTabBar",
            exclude: ["MacTabBar.swift", "MacTabBar.m"],
            swiftSettings: [.swiftLanguageMode(.v5)]
        ),
        .testTarget(
            name: "TomoMacTabBarTests",
            dependencies: ["TomoMacTabBar"],
            path: "Tests/TomoMacTabBarTests",
            swiftSettings: [.swiftLanguageMode(.v5)]
        ),
        // A Jellyfin M3U tuner's groups and channel ids (plugins/withTunerGroups.js copies the
        // same files into the app), over the engine's playlist loader.
        .target(
            name: "TomoTunerGroups",
            dependencies: [.product(name: "TomoLiveSources", package: "TomoEngine")],
            path: "TunerGroups",
            exclude: ["TunerGroupsModule.swift", "TunerGroups.m"],
            swiftSettings: [.swiftLanguageMode(.v5)]
        ),
        .testTarget(
            name: "TomoTunerGroupsTests",
            dependencies: ["TomoTunerGroups", .product(name: "TomoLiveSources", package: "TomoEngine")],
            path: "Tests/TomoTunerGroupsTests",
            swiftSettings: [.swiftLanguageMode(.v5)]
        ),
        // The Top Shelf's channel edits file (plugins/withTopShelfExtension.js copies the same file
        // into the extension). Its one Foundation-only file; the provider around it needs TVServices.
        .target(
            name: "TomoTopShelfEdits",
            path: "TopShelf",
            sources: ["ShelfChannelEdits.swift"],
            swiftSettings: [.swiftLanguageMode(.v5)]
        ),
        .testTarget(
            name: "TomoTopShelfEditsTests",
            dependencies: ["TomoTopShelfEdits"],
            path: "Tests/TomoTopShelfEditsTests",
            swiftSettings: [.swiftLanguageMode(.v5)]
        ),
        // The audio player's lyric timeline: which line and how much of it is sung at a time.
        // Its one Foundation-only file; the views around it need UIKit.
        .target(
            name: "TomoLyrics",
            path: "AudioQueuePlayer",
            sources: ["LyricsTimeline.swift"],
            swiftSettings: [.swiftLanguageMode(.v5)]
        ),
        .testTarget(
            name: "TomoLyricsTests",
            dependencies: ["TomoLyrics"],
            path: "Tests/TomoLyricsTests",
            swiftSettings: [.swiftLanguageMode(.v5)]
        ),
        // The subtitle panel's state (plugins/withSubtitleSearch.js copies the same files into
        // the app). Only its Foundation file builds here; the panel around it needs UIKit.
        .target(
            name: "TomoSubtitleSearch",
            path: "SubtitleSearch",
            sources: ["SubtitlePanelState.swift"],
            swiftSettings: [.swiftLanguageMode(.v5)]
        ),
        .testTarget(
            name: "TomoSubtitleSearchTests",
            dependencies: ["TomoSubtitleSearch"],
            path: "Tests/TomoSubtitleSearchTests",
            swiftSettings: [.swiftLanguageMode(.v5)]
        ),
        // The JPEG writer alone; the module file beside it needs React.
        .target(
            name: "TomoImageWriter",
            path: "ImageWriter",
            sources: ["JPEGWriter.swift"],
            swiftSettings: [.swiftLanguageMode(.v5)]
        ),
        .testTarget(
            name: "TomoImageWriterTests",
            dependencies: ["TomoImageWriter"],
            path: "Tests/TomoImageWriterTests",
            swiftSettings: [.swiftLanguageMode(.v5)]
        ),
        // The multi-audio manifest parser and generator alone; the loader beside them needs React.
        .target(
            name: "TomoMultiAudioManifest",
            dependencies: [.product(name: "TomoEngine", package: "TomoEngine")],
            path: "MultiAudioResourceLoader",
            sources: ["HLSManifestGenerator.swift", "HLSManifestParser.swift"],
            swiftSettings: [.swiftLanguageMode(.v5)]
        ),
        .testTarget(
            name: "TomoMultiAudioManifestTests",
            dependencies: ["TomoMultiAudioManifest"],
            path: "Tests/TomoMultiAudioManifestTests",
            swiftSettings: [.swiftLanguageMode(.v5)]
        ),
        // The book reader's page renderer (plugins/withBookRenderer.js copies the same
        // files into the app). No UIKit outside the native module, so it tests on the host.
        .target(
            name: "TomoBooks",
            dependencies: [.product(name: "Libarchive", package: "TomoEngine")],
            path: "BookRenderer",
            exclude: ["BookRenderer.swift", "BookRenderer.m"],
            swiftSettings: [.swiftLanguageMode(.v5)],
            linkerSettings: [
                .linkedLibrary("iconv"),
                .linkedLibrary("z"),
                .linkedLibrary("bz2"),
                .linkedFramework("CoreText"),
                .linkedFramework("ImageIO"),
                .linkedFramework("CoreGraphics"),
            ]
        ),
        .testTarget(
            name: "TomoBooksTests",
            dependencies: ["TomoBooks"],
            path: "Tests/TomoBooksTests",
            swiftSettings: [.swiftLanguageMode(.v5)]
        ),
    ]
)
