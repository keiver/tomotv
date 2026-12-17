//
//  ImageWriter.swift
//  TomoTV
//
//  Rewrites an image file as a JPEG at a given size and blur, off the main thread.
//

import Foundation
import React

@objc(ImageWriter)
class ImageWriter: NSObject {
    private let queue = DispatchQueue(label: "tv.tomo.image-writer", qos: .userInitiated)

    /// `source` and `destination` are file URLs.
    @objc
    func write(
        _ source: String,
        destination: String,
        maxPixel: NSNumber,
        blur: NSNumber,
        resolver resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        guard let from = URL(string: source), let to = URL(string: destination), from.isFileURL, to.isFileURL else {
            reject("bad_path", "source and destination must be file URLs", nil)
            return
        }
        queue.async {
            do {
                try JPEGWriter.write(from: from, to: to, maxPixel: maxPixel.intValue, blur: blur.doubleValue)
                resolve(nil)
            } catch {
                reject("write_failed", error.localizedDescription, error)
            }
        }
    }
}
