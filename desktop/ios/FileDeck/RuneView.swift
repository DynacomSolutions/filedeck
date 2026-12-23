import UIKit

/// A `UIView` backed by a `CAMetalLayer`. Rune draws into the layer (crates/fd-ios), the display
/// link drives the frames, UIKit touches go to Rune unchanged, and `UIKeyInput` forwards software
/// and hardware keyboard input whenever Rune focuses a text field.
final class RuneView: UIView, UIKeyInput {
    override class var layerClass: AnyClass { CAMetalLayer.self }

    private static let keyBackspace: UInt8 = 0
    private static let keyEnter: UInt8 = 1
    private static let keyTab: UInt8 = 2
    private static let keyEscape: UInt8 = 3
    private static let keyDelete: UInt8 = 4
    private static let keyLeft: UInt8 = 5
    private static let keyRight: UInt8 = 6
    private static let keyUp: UInt8 = 7
    private static let keyDown: UInt8 = 8
    private static let keyHome: UInt8 = 9
    private static let keyEnd: UInt8 = 10

    private static let modShift: UInt8 = 1 << 0
    private static let modCtrl: UInt8 = 1 << 1
    private static let modAlt: UInt8 = 1 << 2
    private static let modCmd: UInt8 = 1 << 3

    private var handle: UnsafeMutableRawPointer?
    private var displayLink: CADisplayLink?
    private var lastSize = CGSize.zero
    private var lastScale: CGFloat = 0
    private var lastWantsKeyboard = false
    private var pendingTapKeyboardSync = false
    var pickQr: ((UInt64) -> Void)?

    // MARK: UITextInputTraits

    var autocorrectionType: UITextAutocorrectionType = .no
    var autocapitalizationType: UITextAutocapitalizationType = .none
    var spellCheckingType: UITextSpellCheckingType = .no
    var smartQuotesType: UITextSmartQuotesType = .no
    var smartDashesType: UITextSmartDashesType = .no
    var smartInsertDeleteType: UITextSmartInsertDeleteType = .no
    var returnKeyType: UIReturnKeyType = .done
    var isSecureTextEntry: Bool = false

    private lazy var keyboardAccessoryBar: UIToolbar = {
        let bar = UIToolbar(frame: CGRect(x: 0, y: 0, width: 320, height: 44))
        bar.sizeToFit()
        let spacer = UIBarButtonItem(barButtonSystemItem: .flexibleSpace, target: nil, action: nil)
        let done = UIBarButtonItem(barButtonSystemItem: .done, target: self, action: #selector(dismissKeyboard))
        bar.items = [spacer, done]
        return bar
    }()

    override var inputAccessoryView: UIView? { keyboardAccessoryBar }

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
        centre.addObserver(
            self, selector: #selector(keyboardWillChangeFrame(_:)),
            name: UIResponder.keyboardWillChangeFrameNotification, object: nil)
        centre.addObserver(
            self, selector: #selector(keyboardWillHide(_:)),
            name: UIResponder.keyboardWillHideNotification, object: nil)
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
            if isFirstResponder { _ = resignFirstResponder() }
            lastWantsKeyboard = false
            pendingTapKeyboardSync = false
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
        syncKeyboard(
            wantsKeyboard: fd_ios_wants_keyboard(handle),
            secureFocus: fd_ios_has_secure_focus(handle))
        let request = fd_ios_take_qr_picker(handle)
        if request != 0 {
            if isFirstResponder { _ = resignFirstResponder() }
            pickQr?(request)
        }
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

    // MARK: Keyboard and UIKeyInput

    override var canBecomeFirstResponder: Bool { true }

    var hasText: Bool { true }

    func insertText(_ text: String) {
        guard let handle, !text.isEmpty else { return }
        var utf8 = text
        utf8.withUTF8 { buffer in
            _ = fd_ios_insert_text(handle, buffer.baseAddress, buffer.count)
        }
    }

    func deleteBackward() {
        guard let handle else { return }
        _ = fd_ios_key(handle, Self.keyBackspace, 0)
    }

    override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
        if action == #selector(paste(_:)) {
            return handle != nil && UIPasteboard.general.hasStrings
        }
        return super.canPerformAction(action, withSender: sender)
    }

    override func paste(_ sender: Any?) {
        guard let text = UIPasteboard.general.string, !text.isEmpty else { return }
        _ = pasteText(text)
    }

    private func pasteText(_ text: String) -> Bool {
        guard let handle, !text.isEmpty else { return false }
        var utf8 = text
        return utf8.withUTF8 { buffer in
            fd_ios_paste(handle, buffer.baseAddress, buffer.count)
        }
    }

    @objc private func dismissKeyboard() {
        _ = resignFirstResponder()
    }

    private func syncKeyboard(wantsKeyboard: Bool, secureFocus: Bool) {
        let secureChanged = secureFocus != isSecureTextEntry
        if secureChanged {
            isSecureTextEntry = secureFocus
        }
        let shouldResync = pendingTapKeyboardSync
        pendingTapKeyboardSync = false
        if wantsKeyboard {
            if (!lastWantsKeyboard || shouldResync) && window != nil && !isFirstResponder {
                _ = becomeFirstResponder()
            } else if secureChanged && isFirstResponder {
                reloadInputViews()
            }
        } else if lastWantsKeyboard || isFirstResponder {
            _ = resignFirstResponder()
        }
        lastWantsKeyboard = wantsKeyboard
    }

    @objc private func keyboardWillChangeFrame(_ notification: Notification) {
        guard let handle,
              let frameValue = notification.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? NSValue else {
            return
        }
        let localFrame = convert(frameValue.cgRectValue, from: nil)
        let overlap = max(0, bounds.maxY - localFrame.minY)
        fd_ios_keyboard_inset(handle, Float(overlap))
    }

    @objc private func keyboardWillHide(_ notification: Notification) {
        guard let handle else { return }
        fd_ios_keyboard_inset(handle, 0)
    }

    override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
        guard let handle else {
            super.pressesBegan(presses, with: event)
            return
        }
        var unhandled = Set<UIPress>()
        for press in presses {
            guard let key = press.key else {
                unhandled.insert(press)
                continue
            }
            let mods = Self.modifierBits(key.modifierFlags)
            if let code = Self.keyCode(for: key.keyCode) {
                _ = fd_ios_key(handle, code, mods)
            } else if key.modifierFlags.contains(.command),
                      key.charactersIgnoringModifiers.lowercased() == "v",
                      let pasted = UIPasteboard.general.string,
                      !pasted.isEmpty {
                _ = pasteText(pasted)
            } else {
                unhandled.insert(press)
            }
        }
        if !unhandled.isEmpty {
            super.pressesBegan(unhandled, with: event)
        }
    }

    private static func keyCode(for usage: UIKeyboardHIDUsage) -> UInt8? {
        switch usage {
        case .keyboardDeleteOrBackspace: return keyBackspace
        case .keyboardReturnOrEnter, .keypadEnter: return keyEnter
        case .keyboardTab: return keyTab
        case .keyboardEscape: return keyEscape
        case .keyboardDeleteForward: return keyDelete
        case .keyboardLeftArrow: return keyLeft
        case .keyboardRightArrow: return keyRight
        case .keyboardUpArrow: return keyUp
        case .keyboardDownArrow: return keyDown
        case .keyboardHome: return keyHome
        case .keyboardEnd: return keyEnd
        default: return nil
        }
    }

    private static func modifierBits(_ flags: UIKeyModifierFlags) -> UInt8 {
        var bits: UInt8 = 0
        if flags.contains(.shift) { bits |= modShift }
        if flags.contains(.control) { bits |= modCtrl }
        if flags.contains(.alternate) { bits |= modAlt }
        if flags.contains(.command) { bits |= modCmd }
        return bits
    }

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
    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent?) {
        forward(touches, phase: 2)
        pendingTapKeyboardSync = true
    }
    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent?) { forward(touches, phase: 3) }
}
