import UniformTypeIdentifiers

enum QrPhotoRejection: UInt8 {
    case unreadable = 3
    case tooLarge = 5
    case unsupported = 6
}

func qrPhotoRejection(
    byteCount: Int,
    metadata: () -> (type: String, frames: Int, animatedWebP: Bool)?
) -> QrPhotoRejection? {
    guard byteCount > 0 else { return .unreadable }
    guard byteCount <= 16 * 1024 * 1024 else { return .tooLarge }
    guard let photo = metadata() else { return .unreadable }
    if photo.type == UTType.gif.identifier || photo.frames > 1 || photo.animatedWebP {
        return .unsupported
    }
    return photo.frames == 1 ? nil : .unreadable
}
