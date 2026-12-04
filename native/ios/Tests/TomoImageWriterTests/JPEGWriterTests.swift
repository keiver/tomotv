import CoreGraphics
import ImageIO
import UniformTypeIdentifiers
import XCTest

@testable import TomoImageWriter

final class JPEGWriterTests: XCTestCase {
    private var folder: URL!

    override func setUpWithError() throws {
        folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try FileManager.default.removeItem(at: folder)
    }

    /// A PNG of the given size, one colour or black and white stripes `stripe` pixels wide; `orientation` is written as its EXIF orientation.
    private func png(width: Int, height: Int, orientation: Int? = nil, stripe: Int? = nil) throws -> URL {
        let context = try XCTUnwrap(CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
        context.setFillColor(red: 0.2, green: 0.4, blue: 0.6, alpha: 1)
        context.fill(CGRect(x: 0, y: 0, width: width, height: height))
        if let stripe {
            for column in stride(from: 0, to: width, by: stripe) {
                let white: CGFloat = (column / stripe).isMultiple(of: 2) ? 1 : 0
                context.setFillColor(red: white, green: white, blue: white, alpha: 1)
                context.fill(CGRect(x: column, y: 0, width: stripe, height: height))
            }
        }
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

    /// The red value of every pixel in the written file's middle row.
    private func middleRow(_ url: URL) throws -> [Int] {
        let source = try XCTUnwrap(CGImageSourceCreateWithURL(url as CFURL, nil))
        let image = try XCTUnwrap(CGImageSourceCreateImageAtIndex(source, 0, nil))
        var pixels = [UInt8](repeating: 0, count: image.width * image.height * 4)
        let context = try XCTUnwrap(CGContext(data: &pixels, width: image.width, height: image.height, bitsPerComponent: 8, bytesPerRow: image.width * 4, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
        context.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
        let start = image.height / 2 * image.width * 4
        return (0..<image.width).map { Int(pixels[start + $0 * 4]) }
    }

    func testALargeImageIsWrittenAsAJPEGWithItsLongerEdgeAtTheLimit() throws {
        let destination = folder.appendingPathComponent("out.jpg")
        try JPEGWriter.write(from: png(width: 4000, height: 2000), to: destination, maxPixel: 1000, blur: 0)
        let result = try written(destination)
        XCTAssertEqual(result.type, UTType.jpeg.identifier)
        XCTAssertEqual(result.width, 1000)
        XCTAssertEqual(result.height, 500)
    }

    func testATallImageIsBoundedOnItsHeight() throws {
        let destination = folder.appendingPathComponent("out.jpg")
        try JPEGWriter.write(from: png(width: 3000, height: 4000), to: destination, maxPixel: 1000, blur: 0)
        let result = try written(destination)
        XCTAssertEqual(result.width, 750)
        XCTAssertEqual(result.height, 1000)
    }

    func testAnImageSmallerThanTheLimitKeepsItsSize() throws {
        let destination = folder.appendingPathComponent("out.jpg")
        try JPEGWriter.write(from: png(width: 300, height: 200), to: destination, maxPixel: 1000, blur: 0)
        let result = try written(destination)
        XCTAssertEqual(result.width, 300)
        XCTAssertEqual(result.height, 200)
    }

    func testARotatedImageIsWrittenUpright() throws {
        let destination = folder.appendingPathComponent("out.jpg")
        try JPEGWriter.write(from: png(width: 400, height: 200, orientation: 6), to: destination, maxPixel: 1000, blur: 0)
        let result = try written(destination)
        XCTAssertEqual(result.width, 200)
        XCTAssertEqual(result.height, 400)
    }

    func testABlurredImageIsAJPEGOfTheSameSizeAsTheSharpOne() throws {
        let destination = folder.appendingPathComponent("out.jpg")
        try JPEGWriter.write(from: png(width: 4000, height: 2000, stripe: 40), to: destination, maxPixel: 1000, blur: 0.04)
        let result = try written(destination)
        XCTAssertEqual(result.type, UTType.jpeg.identifier)
        XCTAssertEqual(result.width, 1000)
        XCTAssertEqual(result.height, 500)
    }

    func testBlurEvensOutStripesTheSharpImageKeeps() throws {
        let source = try png(width: 800, height: 400, stripe: 8)
        let sharp = folder.appendingPathComponent("sharp.jpg")
        let blurred = folder.appendingPathComponent("blurred.jpg")
        try JPEGWriter.write(from: source, to: sharp, maxPixel: 800, blur: 0)
        try JPEGWriter.write(from: source, to: blurred, maxPixel: 800, blur: 0.04)
        // The middle half: at each end the clamped edge repeats the outermost stripe.
        let sharpRow = try middleRow(sharp)[200..<600]
        let blurredRow = try middleRow(blurred)[200..<600]
        XCTAssertGreaterThan(try XCTUnwrap(sharpRow.max()) - XCTUnwrap(sharpRow.min()), 200)
        XCTAssertLessThan(try XCTUnwrap(blurredRow.max()) - XCTUnwrap(blurredRow.min()), 20)
    }

    func testBlurLeavesTheEdgeOfAPlainImageAsBrightAsItsCentre() throws {
        let destination = folder.appendingPathComponent("out.jpg")
        try JPEGWriter.write(from: png(width: 800, height: 400), to: destination, maxPixel: 800, blur: 0.04)
        let row = try middleRow(destination)
        XCTAssertEqual(Double(row[0]), Double(row[row.count / 2]), accuracy: 2)
        XCTAssertGreaterThan(row[0], 40)
    }

    func testAFileThatIsNotAnImageThrows() throws {
        let text = folder.appendingPathComponent("notes.txt")
        try Data("not an image".utf8).write(to: text)
        XCTAssertThrowsError(try JPEGWriter.write(from: text, to: folder.appendingPathComponent("out.jpg"), maxPixel: 1000, blur: 0))
    }
}
