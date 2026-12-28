// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "HLSValidate",
    platforms: [.macOS(.v14)],
    dependencies: [.package(path: "../../packages/tomo-engine")],
    targets: [
        .executableTarget(
            name: "hls-validate",
            dependencies: [.product(name: "TomoEngine", package: "tomo-engine")],
            path: "Sources",
            swiftSettings: [.swiftLanguageMode(.v5)]
        ),
    ]
)
