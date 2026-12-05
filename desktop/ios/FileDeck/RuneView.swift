import UIKit

/// A `UIView` backed by a `CAMetalLayer`. Rune draws into the layer (crates/fd-ios), the display
/// link drives the frames, and UIKit touches go to Rune unchanged.
final class RuneView: UIView {
    override class var layerClass: AnyClass { CAMetalLayer.self }

    private var handle: UnsafeMutableRawPointer?
    private var displayLink: CADisplayLink?
    private var lastSize = CGSize.zero
    private var lastScale: CGFloat = 0
    var pickQr: ((UInt64) -> Void)?

    private var metalLayer: CAMetalLayer { layer as! CAMetalLayer }

    override init(frame: CGRect) {
        super.init(frame: frame)
        isMultipleTouchEnabled = true
        isOpaque = true
        backgroundColor = UIColor(named: "LaunchBackground")
        let centre = NotificationCenter.default
        centre.addObserver(
            self, selector: #selector(appDidEnterBackground),
            name: UIApplication.didEnterBackgroundNotification, object: nil)
        centre.addObserver(
            self, selector: #selector(appWillEnterForeground),
            name: UIApplication.willEnterForegroundNotification, object: nil)
    }

    required init?(coder: NSCoder) { fatalError("RuneView is created in code") }

    deinit {
        NotificationCenter.default.removeObserver(self)
        stop()
        if let handle { fd_ios_destroy(handle) }
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        if window == nil {
            stop()
        } else {
            setNeedsLayout()
            start()
        }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard window != nil, bounds.width > 0, bounds.height > 0 else { return }
        let scale = window?.screen.scale ?? UIScreen.main.scale
        metalLayer.contentsScale = scale
        if let handle {
            if bounds.size != lastSize || scale != lastScale {
                fd_ios_resize(handle, Float(bounds.width), Float(bounds.height), Float(scale))
            }
        } else {
            let dark = traitCollection.userInterfaceStyle != .light
            handle = fd_ios_create(
                Unmanaged.passUnretained(metalLayer).toOpaque(),
                Float(bounds.width), Float(bounds.height), Float(scale), dark)
        }
        lastSize = bounds.size
        lastScale = scale
    }

    // MARK: Frame loop

    private func start() {
        guard displayLink == nil else { return }
        let link = CADisplayLink(target: self, selector: #selector(tick))
        link.add(to: .main, forMode: .common)
        displayLink = link
    }

    private func stop() {
        displayLink?.invalidate()
        displayLink = nil
    }

    @objc private func tick() {
        guard let handle else { return }
        _ = fd_ios_frame(handle)
        let request = fd_ios_take_qr_picker(handle)
        if request != 0 { pickQr?(request) }
        let count = copyBuffer.withUnsafeMutableBufferPointer {
            fd_ios_take_share_copy(handle, $0.baseAddress, $0.count)
        }
        if count > 0 {
            UIPasteboard.general.string = String(decoding: copyBuffer.prefix(count), as: UTF8.self)
        }
    }

    // A validated name and its encoded node path fit in this buffer.
    private var copyBuffer = [UInt8](repeating: 0, count: 8192)

    func finishQr(_ request: UInt64, kind: UInt8, data: Data? = nil) -> Bool {
        guard let handle else { return false }
        if let data {
            return data.withUnsafeBytes { bytes in
                fd_ios_qr_result(handle, request, kind, bytes.bindMemory(to: UInt8.self).baseAddress, bytes.count)
            }
        } else {
            return fd_ios_qr_result(handle, request, kind, nil, 0)
        }
    }

    // Metal refuses drawables while the app is in the background.
    @objc private func appDidEnterBackground() { displayLink?.isPaused = true }
    @objc private func appWillEnterForeground() { displayLink?.isPaused = false }

    // MARK: Touch

    private func forward(_ touches: Set<UITouch>, phase: UInt8) {
        guard let handle else { return }
        for touch in touches {
            let point = touch.location(in: self)
            let id = UInt64(UInt(bitPattern: Unmanaged.passUnretained(touch).toOpaque()))
            fd_ios_touch(handle, id, phase, Float(point.x), Float(point.y), touch.timestamp)
        }
    }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent?) { forward(touches, phase: 0) }
    override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent?) { forward(touches, phase: 1) }
    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent?) { forward(touches, phase: 2) }
    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent?) { forward(touches, phase: 3) }
}
