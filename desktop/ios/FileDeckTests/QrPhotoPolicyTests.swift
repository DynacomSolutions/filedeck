import UniformTypeIdentifiers
import XCTest

final class QrPhotoPolicyTests: XCTestCase {
    func testAcceptsExactly16MiB() {
        XCTAssertNil(qrPhotoRejection(byteCount: 16 * 1024 * 1024) {
            (UTType.jpeg.identifier, 1, false)
        })
    }

    func testRejects16MiBPlusOneBeforeReadingMetadata() {
        XCTAssertEqual(qrPhotoRejection(byteCount: 16 * 1024 * 1024 + 1) {
            XCTFail("Oversized files must be rejected before ImageIO opens them")
            return nil
        }, .tooLarge)
    }

    func testRejectsSingleFrameGIF() {
        XCTAssertEqual(qrPhotoRejection(byteCount: 1024) {
            (UTType.gif.identifier, 1, false)
        }, .unsupported)
    }

    func testRejectsAnimatedImages() {
        XCTAssertEqual(qrPhotoRejection(byteCount: 1024) {
            (UTType.png.identifier, 2, false)
        }, .unsupported)
        XCTAssertEqual(qrPhotoRejection(byteCount: 1024) {
            (UTType.webP.identifier, 1, true)
        }, .unsupported)
    }
}
