//
//  ImageDownscale.swift
//  TomoTV
//
//  Any image file as a JPEG no larger than a given size on its longer edge.
//

import Foundation
import ImageIO
import UniformTypeIdentifiers

enum ImageDownscale {
    struct Failure: LocalizedError {
        let errorDescription: String?
    }

    /// The source's orientation is applied to the pixels.
    static func writeJPEG(from source: URL, to destination: URL, maxPixel: Int) throws {
        guard let input = CGImageSourceCreateWithURL(source as CFURL, nil) else {
            throw Failure(errorDescription: "The file is not an image")
        }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixel,
        ]
        guard let image = CGImageSourceCreateThumbnailAtIndex(input, 0, options as CFDictionary) else {
            throw Failure(errorDescription: "The image could not be decoded")
        }
        guard let output = CGImageDestinationCreateWithURL(destination as CFURL, UTType.jpeg.identifier as CFString, 1, nil) else {
            throw Failure(errorDescription: "The JPEG could not be created")
        }
        CGImageDestinationAddImage(output, image, [kCGImageDestinationLossyCompressionQuality: 0.9] as CFDictionary)
        guard CGImageDestinationFinalize(output) else {
            throw Failure(errorDescription: "The JPEG could not be written")
        }
    }
}
