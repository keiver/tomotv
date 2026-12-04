//
//  ImagePicker.swift
//  TomoTV
//
//  The system photo picker for one image, handed to JavaScript as a copy in the temporary folder.
//

import Foundation
import React
import UIKit

#if !os(tvOS)
import PhotosUI
import UniformTypeIdentifiers
#endif

@objc(ImagePicker)
class ImagePicker: NSObject {
    private var pending: (resolve: RCTPromiseResolveBlock, reject: RCTPromiseRejectBlock)?

    /// Resolves the copy's file URL, or nil when the viewer chose nothing.
    @objc
    func pick(
        _ resolve: @escaping RCTPromiseResolveBlock,
        rejecter reject: @escaping RCTPromiseRejectBlock
    ) {
        #if os(tvOS)
        reject("unavailable", "tvOS has no photo picker", nil)
        #else
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            guard let top = self.topViewController() else {
                reject("no_presenter", "nothing on screen to present over", nil)
                return
            }
            self.settle(nil)
            var configuration = PHPickerConfiguration()
            configuration.filter = .images
            configuration.selectionLimit = 1
            let picker = PHPickerViewController(configuration: configuration)
            picker.delegate = self
            picker.presentationController?.delegate = self
            self.pending = (resolve, reject)
            top.present(picker, animated: true)
        }
        #endif
    }

    #if !os(tvOS)
    private func settle(_ uri: String?) {
        pending?.resolve(uri)
        pending = nil
    }

    private func topViewController() -> UIViewController? {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        let window = scenes.flatMap(\.windows).first(where: \.isKeyWindow) ?? scenes.first?.windows.first
        var top = window?.rootViewController
        while let presented = top?.presentedViewController {
            top = presented
        }
        return top
    }
    #endif
}

#if !os(tvOS)
extension ImagePicker: PHPickerViewControllerDelegate, UIAdaptivePresentationControllerDelegate {
    func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
        picker.dismiss(animated: true)
        guard let request = pending else { return }
        pending = nil
        guard let provider = results.first?.itemProvider else {
            request.resolve(nil)
            return
        }
        _ = provider.loadFileRepresentation(forTypeIdentifier: UTType.image.identifier) { url, error in
            guard let url else {
                request.reject("load_failed", error?.localizedDescription ?? "The picture could not be read", error)
                return
            }
            // loadFileRepresentation(forTypeIdentifier:) deletes its file when this handler returns.
            let destination = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString).appendingPathExtension(url.pathExtension)
            do {
                try FileManager.default.copyItem(at: url, to: destination)
                request.resolve(destination.absoluteString)
            } catch {
                request.reject("copy_failed", error.localizedDescription, error)
            }
        }
    }

    func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
        settle(nil)
    }
}
#endif
