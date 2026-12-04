import CoreGraphics
import ImageIO
import UniformTypeIdentifiers
import XCTest

@testable import TomoImagePicker

final class ImageDownscaleTests: XCTestCase {
    private var folder: URL!

    override func setUpWithError() throws {
        folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try FileManager.default.removeItem(at: folder)
    }

    /// A PNG of the given size; `orientation` is written as its EXIF orientation.
    private func png(width: Int, height: Int, orientation: Int? = nil) throws -> URL {
        let context = try XCTUnwrap(CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
        context.setFillColor(red: 0.2, green: 0.4, blue: 0.6, alpha: 1)
        context.fill(CGRect(x: 0, y: 0, width: width, height: height))
        let image = try XCTUnwrap(context.makeImage())
        let url = folder.appendingPathComponent("\(UUID().uuidString).png")
        let output = try XCTUnwrap(CGImageDestinationCreateWithURL(url as CFURL, UTType.png.identifier as CFString, 1, nil))
        let properties = orientation.map { [kCGImagePropertyOrientation: $0] as CFDictionary }
        CGImageDestinationAddImage(output, image, properties)
        XCTAssertTrue(CGImageDestinationFinalize(output))
        return url
    }

    private func written(_ url: URL) throws -> (type: String, width: Int, height: Int) {
        let source = try XCTUnwrap(CGImageSourceCreateWithURL(url as CFURL, nil))
        let properties = try XCTUnwrap(CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any])
        return (
            try XCTUnwrap(CGImageSourceGetType(source)) as String,
            try XCTUnwrap(properties[kCGImagePropertyPixelWidth] as? Int),
            try XCTUnwrap(properties[kCGImagePropertyPixelHeight] as? Int)
        )
    }

    func testALargeImageIsWrittenAsAJPEGWithItsLongerEdgeAtTheLimit() throws {
        let destination = folder.appendingPathComponent("out.jpg")
        try ImageDownscale.writeJPEG(from: png(width: 4000, height: 2000), to: destination, maxPixel: 1000)
        let result = try written(destination)
        XCTAssertEqual(result.type, UTType.jpeg.identifier)
        XCTAssertEqual(result.width, 1000)
        XCTAssertEqual(result.height, 500)
    }

    func testAnImageSmallerThanTheLimitKeepsItsSize() throws {
        let destination = folder.appendingPathComponent("out.jpg")
        try ImageDownscale.writeJPEG(from: png(width: 300, height: 200), to: destination, maxPixel: 1000)
        let result = try written(destination)
        XCTAssertEqual(result.width, 300)
        XCTAssertEqual(result.height, 200)
    }

    func testARotatedImageIsWrittenUpright() throws {
        let destination = folder.appendingPathComponent("out.jpg")
        try ImageDownscale.writeJPEG(from: png(width: 400, height: 200, orientation: 6), to: destination, maxPixel: 1000)
        let result = try written(destination)
        XCTAssertEqual(result.width, 200)
        XCTAssertEqual(result.height, 400)
    }

    func testAFileThatIsNotAnImageThrows() throws {
        let text = folder.appendingPathComponent("notes.txt")
        try Data("not an image".utf8).write(to: text)
        XCTAssertThrowsError(try ImageDownscale.writeJPEG(from: text, to: folder.appendingPathComponent("out.jpg"), maxPixel: 1000))
    }
}
