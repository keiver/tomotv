//
//  JPEGWriter.swift
//  TomoTV
//
//  Any image file as a JPEG no larger than a given size on its longer edge, blurred or sharp.
//

import CoreImage
import Foundation
import ImageIO
import UniformTypeIdentifiers

enum JPEGWriter {
    struct Failure: LocalizedError {
        let errorDescription: String?
    }

    /// The source's orientation is applied to the pixels. `blur` is the Gaussian sigma as a share of the written longer edge; 0 writes it sharp.
    static func write(from source: URL, to destination: URL, maxPixel: Int, blur: Double) throws {
        guard let input = CGImageSourceCreateWithURL(source as CFURL, nil) else {
            throw Failure(errorDescription: "The file is not an image")
        }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixel,
        ]
        guard var image = CGImageSourceCreateThumbnailAtIndex(input, 0, options as CFDictionary) else {
            throw Failure(errorDescription: "The image could not be decoded")
        }
        if blur > 0 {
            let whole = CIImage(cgImage: image)
            let sigma = blur * Double(max(image.width, image.height))
            let blurred = whole.clampedToExtent().applyingGaussianBlur(sigma: sigma).cropped(to: whole.extent)
            guard let output = CIContext().createCGImage(blurred, from: whole.extent) else {
                throw Failure(errorDescription: "The image could not be blurred")
            }
            image = output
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
