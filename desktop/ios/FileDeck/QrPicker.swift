import AVFoundation
import ImageIO
import PhotosUI
import UIKit
import UniformTypeIdentifiers
import VisionKit

final class QrPicker: NSObject, PHPickerViewControllerDelegate, UIDocumentPickerDelegate,
    DataScannerViewControllerDelegate, UIAdaptivePresentationControllerDelegate {
    private weak var presenter: UIViewController?
    private var completion: ((UInt8, Data?) -> Bool)?

    init(presenter: UIViewController) {
        self.presenter = presenter
    }

    func show(completion: @escaping (UInt8, Data?) -> Bool) {
        guard let presenter, presenter.presentedViewController == nil else {
            _ = completion(0, nil)
            return
        }
        self.completion = completion
        let menu = UIAlertController(title: "Add by QR", message: nil, preferredStyle: .alert)
        if DataScannerViewController.isSupported {
            menu.addAction(UIAlertAction(title: "Scan with camera", style: .default) { [weak self] _ in
                self?.requestCamera()
            })
        }
        menu.addAction(UIAlertAction(title: "Choose photo", style: .default) { [weak self] _ in
            self?.choosePhoto()
        })
        menu.addAction(UIAlertAction(title: "Choose file", style: .default) { [weak self] _ in
            self?.chooseFile()
        })
        menu.addAction(UIAlertAction(title: "Cancel", style: .cancel) { [weak self] _ in
            self?.finish(0)
        })
        presenter.present(menu, animated: true)
    }

    private func finish(_ kind: UInt8, _ data: Data? = nil) {
        let callback = completion
        completion = nil
        _ = callback?(kind, data)
    }

    private func choosePhoto() {
        var config = PHPickerConfiguration()
        config.filter = .images
        config.selectionLimit = 1
        config.preferredAssetRepresentationMode = .current
        let picker = PHPickerViewController(configuration: config)
        picker.delegate = self
        picker.presentationController?.delegate = self
        presenter?.present(picker, animated: true)
    }

    private func chooseFile() {
        let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.image], asCopy: true)
        picker.delegate = self
        picker.presentationController?.delegate = self
        presenter?.present(picker, animated: true)
    }

    func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
        picker.dismiss(animated: true)
        guard let provider = results.first?.itemProvider else { finish(0); return }
        guard let type = provider.registeredTypeIdentifiers.first(where: { UTType($0)?.conforms(to: .image) == true })
        else { finish(3); return }
        provider.loadFileRepresentation(forTypeIdentifier: type) { [weak self] url, _ in
            // The provider removes its temporary file when this callback returns.
            let (kind, data) = url.map(Self.imageResult) ?? (3, nil)
            DispatchQueue.main.async { self?.finish(kind, data) }
        }
    }

    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        guard let url = urls.first else { finish(0); return }
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let (kind, data) = Self.imageResult(url)
            DispatchQueue.main.async { self?.finish(kind, data) }
        }
    }

    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) { finish(0) }

    func presentationControllerDidDismiss(_ presentationController: UIPresentationController) { finish(0) }

    /// Convert UIKit photo formats, including HEIC, and apply their stored orientation.
    private static func imageResult(_ url: URL) -> (UInt8, Data?) {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        let maxEdge = 4096
        let maxPixels = 12_600_000
        let sourceOptions = [kCGImageSourceShouldCache: false] as CFDictionary
        let size = (try? url.resourceValues(forKeys: [.fileSizeKey]))?.fileSize ?? 0
        var source: CGImageSource?
        let rejection = qrPhotoRejection(byteCount: size) {
            guard let original = CGImageSourceCreateWithURL(url as CFURL, sourceOptions),
                  let type = CGImageSourceGetType(original)
            else { return nil }
            source = original
            let identifier = type as String
            var animatedWebP = false
            if identifier == UTType.webP.identifier {
                guard let file = try? FileHandle(forReadingFrom: url) else { return nil }
                defer { try? file.close() }
                guard let header = try? file.read(upToCount: 21), header.count == 21 else { return nil }
                // An extended WebP stores its animation flag in the first chunk.
                animatedWebP = header[12..<16].elementsEqual("VP8X".utf8) && header[20] & 0x02 != 0
            }
            return (identifier, CGImageSourceGetCount(original), animatedWebP)
        }
        if let rejection { return (rejection.rawValue, nil) }
        guard let source,
              let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, sourceOptions) as? [CFString: Any],
              let width = properties[kCGImagePropertyPixelWidth] as? Int,
              let height = properties[kCGImagePropertyPixelHeight] as? Int,
              width > 0, height > 0, max(width, height) <= maxEdge,
              width * height <= maxPixels
        else { return (3, nil) }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: 2048,
        ]
        guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary),
              let data = CFDataCreateMutable(nil, 0),
              let destination = CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil)
        else { return (3, nil) }
        CGImageDestinationAddImage(destination, image, [kCGImageDestinationLossyCompressionQuality: 0.95] as CFDictionary)
        guard CGImageDestinationFinalize(destination) else { return (3, nil) }
        return (1, data as Data)
    }

    private func requestCamera() {
        AVCaptureDevice.requestAccess(for: .video) { [weak self] granted in
            DispatchQueue.main.async {
                if granted { self?.showCamera() }
                else { self?.finish(4) }
            }
        }
    }

    private func showCamera() {
        guard let presenter, DataScannerViewController.isAvailable else { finish(4); return }
        let scanner = DataScannerViewController(recognizedDataTypes: [.barcode(symbologies: [.qr])])
        scanner.delegate = self
        scanner.navigationItem.title = "Scan QR code"
        scanner.navigationItem.leftBarButtonItem = UIBarButtonItem(
            barButtonSystemItem: .cancel, target: self, action: #selector(cancelCamera))
        let nav = UINavigationController(rootViewController: scanner)
        nav.presentationController?.delegate = self
        presenter.present(nav, animated: true) { [weak self] in
            do { try scanner.startScanning() }
            catch {
                nav.dismiss(animated: true)
                self?.finish(4)
            }
        }
    }

    @objc private func cancelCamera() {
        presenter?.presentedViewController?.dismiss(animated: true)
        finish(0)
    }

    func dataScanner(
        _ dataScanner: DataScannerViewController, didAdd addedItems: [RecognizedItem], allItems: [RecognizedItem]
    ) {
        for item in addedItems {
            guard case .barcode(let barcode) = item else { continue }
            guard let payload = barcode.payloadStringValue, completion?(2, Data(payload.utf8)) == true else {
                dataScanner.navigationItem.title = "Scan a FileDeck QR code"
                continue
            }
            completion = nil
            dataScanner.stopScanning()
            dataScanner.navigationController?.dismiss(animated: true)
            return
        }
    }

    func dataScanner(_ dataScanner: DataScannerViewController, becameUnavailableWithError error: DataScannerViewController.ScanningUnavailable) {
        dataScanner.navigationController?.dismiss(animated: true)
        finish(4)
    }
}
