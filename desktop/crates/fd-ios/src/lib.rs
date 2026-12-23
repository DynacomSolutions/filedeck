//! C ABI between the FileDeck iOS app (Swift, `desktop/ios`) and the Rune UI.
//!
//! Rune has no windowing backend on iOS. UIKit owns the window and the frame loop, and Rune draws
//! into the `CAMetalLayer` of a `UIView` through `rune::embed::LayerHost`. Swift calls these
//! functions on the main thread only:
//!
//! 1. `fd_ios_create` once the view has a layer and a size,
//! 2. `fd_ios_frame` from every `CADisplayLink` tick,
//! 3. `fd_ios_resize` when the view size or scale changes,
//! 4. `fd_ios_touch` for every `UITouch` phase change,
//! 5. `fd_ios_wants_keyboard`, `fd_ios_has_secure_focus`, `fd_ios_insert_text`, `fd_ios_key`,
//!    `fd_ios_paste`, and `fd_ios_keyboard_inset` for `UIKeyInput` text and keyboard input,
//! 6. `fd_ios_destroy` when the view goes away.
//!
//! The crate is empty on targets other than Apple's, so it builds in every workspace job.

/// Upper bound on a single UTF-8 text or paste payload accepted across the C ABI.
#[cfg(any(target_vendor = "apple", test))]
pub(crate) const MAX_TEXT_BYTES: usize = 64 * 1024;

/// Modifier bit flags shared with `RuneView.swift` and `FileDeck-Bridging-Header.h`.
#[cfg(any(target_vendor = "apple", test))]
pub(crate) const MOD_SHIFT: u8 = 1 << 0;
#[cfg(any(target_vendor = "apple", test))]
pub(crate) const MOD_CTRL: u8 = 1 << 1;
#[cfg(any(target_vendor = "apple", test))]
pub(crate) const MOD_ALT: u8 = 1 << 2;
#[cfg(any(target_vendor = "apple", test))]
pub(crate) const MOD_CMD: u8 = 1 << 3;

/// Key codes shared with `RuneView.swift` and `FileDeck-Bridging-Header.h`.
#[cfg(any(target_vendor = "apple", test))]
pub(crate) const KEY_BACKSPACE: u8 = 0;
#[cfg(any(target_vendor = "apple", test))]
pub(crate) const KEY_ENTER: u8 = 1;
#[cfg(any(target_vendor = "apple", test))]
pub(crate) const KEY_TAB: u8 = 2;
#[cfg(any(target_vendor = "apple", test))]
pub(crate) const KEY_ESCAPE: u8 = 3;
#[cfg(any(target_vendor = "apple", test))]
pub(crate) const KEY_DELETE: u8 = 4;
#[cfg(any(target_vendor = "apple", test))]
pub(crate) const KEY_LEFT: u8 = 5;
#[cfg(any(target_vendor = "apple", test))]
pub(crate) const KEY_RIGHT: u8 = 6;
#[cfg(any(target_vendor = "apple", test))]
pub(crate) const KEY_UP: u8 = 7;
#[cfg(any(target_vendor = "apple", test))]
pub(crate) const KEY_DOWN: u8 = 8;
#[cfg(any(target_vendor = "apple", test))]
pub(crate) const KEY_HOME: u8 = 9;
#[cfg(any(target_vendor = "apple", test))]
pub(crate) const KEY_END: u8 = 10;

/// Maps the phase codes of the C ABI to Rune touch phases.
///
/// 0 = began, 1 = moved, 2 = ended, 3 = cancelled. Other codes map to `None`.
#[cfg(any(target_vendor = "apple", test))]
pub(crate) fn touch_phase_from_code(code: u8) -> Option<rune::TouchPhase> {
    match code {
        0 => Some(rune::TouchPhase::Started),
        1 => Some(rune::TouchPhase::Moved),
        2 => Some(rune::TouchPhase::Ended),
        3 => Some(rune::TouchPhase::Cancelled),
        _ => None,
    }
}

/// Maps a C ABI key code to a Rune logical key. Unknown codes return `None`.
#[cfg(any(target_vendor = "apple", test))]
pub(crate) fn key_from_code(code: u8) -> Option<rune::Key> {
    match code {
        KEY_BACKSPACE => Some(rune::Key::Backspace),
        KEY_ENTER => Some(rune::Key::Enter),
        KEY_TAB => Some(rune::Key::Tab),
        KEY_ESCAPE => Some(rune::Key::Escape),
        KEY_DELETE => Some(rune::Key::Delete),
        KEY_LEFT => Some(rune::Key::Left),
        KEY_RIGHT => Some(rune::Key::Right),
        KEY_UP => Some(rune::Key::Up),
        KEY_DOWN => Some(rune::Key::Down),
        KEY_HOME => Some(rune::Key::Home),
        KEY_END => Some(rune::Key::End),
        _ => None,
    }
}

/// Converts a C ABI modifier bitmask into Rune `Mods`.
#[cfg(any(target_vendor = "apple", test))]
pub(crate) fn mods_from_bits(bits: u8) -> rune::Mods {
    let cmd = bits & MOD_CMD != 0;
    rune::Mods {
        shift: bits & MOD_SHIFT != 0,
        ctrl: bits & MOD_CTRL != 0,
        alt: bits & MOD_ALT != 0,
        cmd,
        logo: cmd,
    }
}

/// Translates `UIKeyInput.insertText` text into a Rune `KeyEvent`.
///
/// iOS delivers software-keyboard Return as `"\n"` (or `"\r"`) and Tab as `"\t"`.
/// Translating those to `Key::Enter` and `Key::Tab` ensures single-line fields submit
/// and focus traversal works as expected.
#[cfg(any(target_vendor = "apple", test))]
pub(crate) fn text_to_key_event(text: &str) -> Option<rune::KeyEvent> {
    match text {
        "" => None,
        "\n" | "\r" => Some(rune::KeyEvent::from(rune::Key::Enter)),
        "\t" => Some(rune::KeyEvent::from(rune::Key::Tab)),
        other => Some(rune::KeyEvent::from(rune::Key::Text(other.to_owned()))),
    }
}

/// Returns true while Rune has an editable text field focused (plain or secure)
/// and wants the iOS software keyboard visible.
#[cfg(any(target_vendor = "apple", test))]
pub(crate) fn wants_keyboard<S: 'static>(rt: &rune::Runtime<S>) -> bool {
    rt.ime_area.is_some() || rt.has_secure_focus()
}

/// Forwards text from `UIKeyInput.insertText` into the Rune runtime.
#[cfg(any(target_vendor = "apple", test))]
pub(crate) fn forward_text<S: 'static>(rt: &mut rune::Runtime<S>, text: &str) -> bool {
    if text.len() > MAX_TEXT_BYTES {
        return false;
    }
    let Some(event) = text_to_key_event(text) else {
        return false;
    };
    rt.key(event);
    true
}

/// Forwards a C ABI key code and modifier bitmask into the Rune runtime.
#[cfg(any(target_vendor = "apple", test))]
pub(crate) fn forward_key<S: 'static>(rt: &mut rune::Runtime<S>, code: u8, mods: u8) -> bool {
    let Some(key) = key_from_code(code) else {
        return false;
    };
    rt.key(rune::KeyEvent {
        key,
        mods: mods_from_bits(mods),
    });
    true
}

/// Forwards clipboard paste text into the Rune runtime.
#[cfg(any(target_vendor = "apple", test))]
pub(crate) fn forward_paste<S: 'static>(rt: &mut rune::Runtime<S>, text: &str) -> bool {
    if text.is_empty() || text.len() > MAX_TEXT_BYTES {
        return false;
    }
    rt.paste(text);
    true
}

#[cfg(target_vendor = "apple")]
#[allow(unsafe_code)]
mod host {
    use std::ffi::c_void;
    use std::sync::Arc;

    use fd_app::{AppState, app_spec};
    use rune::embed::LayerHost;

    use super::{
        MAX_TEXT_BYTES, forward_key, forward_paste, forward_text, touch_phase_from_code,
        wants_keyboard,
    };

    type Host = LayerHost<AppState>;

    /// Creates the FileDeck UI on `layer` (a `CAMetalLayer *`). Returns null on failure.
    ///
    /// `width` and `height` are in points, `scale` is the screen scale (`UIScreen.scale`).
    ///
    /// # Safety
    /// `layer` must be a valid `CAMetalLayer` that outlives the returned handle. The call, and all
    /// later calls with the handle, must come from the main thread.
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn fd_ios_create(
        layer: *mut c_void,
        width: f32,
        height: f32,
        scale: f32,
        dark: bool,
    ) -> *mut c_void {
        let spec = app_spec((width.max(1.0), height.max(1.0)));
        // SAFETY: the caller guarantees `layer` is a live CAMetalLayer used on the main thread.
        let host = unsafe {
            Host::from_core_animation_layer(
                layer,
                &spec,
                AppState::live(),
                (width, height),
                scale,
                dark,
                // The display link ticks all the time, so a wake needs no extra action.
                Arc::new(|| {}),
            )
        };
        match host {
            Ok(host) => Box::into_raw(Box::new(host)).cast(),
            Err(error) => {
                eprintln!("filedeck: could not start the Rune host: {error}");
                std::ptr::null_mut()
            }
        }
    }

    /// Resizes the drawable. `width` and `height` are in points.
    ///
    /// # Safety
    /// `handle` must come from `fd_ios_create` and not be destroyed. Main thread only.
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn fd_ios_resize(
        handle: *mut c_void,
        width: f32,
        height: f32,
        scale: f32,
    ) {
        // SAFETY: the caller guarantees `handle` is a live `Host` from `fd_ios_create`.
        if let Some(host) = unsafe { handle.cast::<Host>().as_mut() } {
            host.resize((width, height), scale);
        }
    }

    /// Runs one frame. Returns true when the frame drew.
    ///
    /// # Safety
    /// `handle` must come from `fd_ios_create` and not be destroyed. Main thread only.
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn fd_ios_frame(handle: *mut c_void) -> bool {
        // SAFETY: the caller guarantees `handle` is a live `Host` from `fd_ios_create`.
        let Some(host) = (unsafe { handle.cast::<Host>().as_mut() }) else {
            return false;
        };
        let drew = host.frame().drew;
        // Rune has no UIKit access here: drop haptics so the queue stays empty.
        drop(host.take_haptics());
        drew
    }

    /// Gets the next pending request for the native QR picker, or zero.
    ///
    /// # Safety
    /// The caller must use a live host handle on the main thread.
    #[cfg(target_os = "ios")]
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn fd_ios_take_qr_picker(handle: *mut c_void) -> u64 {
        let Some(host) = (unsafe { handle.cast::<Host>().as_mut() }) else {
            return 0;
        };
        let mut serial = None;
        host.runtime_mut().update_if(|state, _| {
            serial = state.take_ios_qr_picker();
            false
        });
        serial.unwrap_or(0)
    }

    /// Copies pending UTF-8 sharing details to the native host.
    ///
    /// # Safety
    /// The caller must use a live host handle on the main thread and supply a
    /// buffer with space for at least `capacity` bytes.
    #[cfg(target_os = "ios")]
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn fd_ios_take_share_copy(
        handle: *mut c_void,
        output: *mut u8,
        capacity: usize,
    ) -> usize {
        let Some(host) = (unsafe { handle.cast::<Host>().as_mut() }) else {
            return 0;
        };
        let mut details = None;
        host.runtime_mut().update_if(|state, _| {
            details = state.take_ios_share_copy();
            false
        });
        let Some(details) = details.filter(|s| !output.is_null() && s.len() <= capacity) else {
            return 0;
        };
        // Swift supplies a writeable buffer of the stated size.
        unsafe { std::ptr::copy_nonoverlapping(details.as_ptr(), output, details.len()) };
        details.len()
    }

    /// Returns the selected image or the result of a native camera scan.
    ///
    /// # Safety
    /// The caller must use a live host handle on the main thread. A non-null
    /// `bytes` pointer must remain valid for `length` bytes during the call.
    #[cfg(target_os = "ios")]
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn fd_ios_qr_result(
        handle: *mut c_void,
        serial: u64,
        kind: u8,
        bytes: *const u8,
        length: usize,
    ) -> bool {
        let Some(host) = (unsafe { handle.cast::<Host>().as_mut() }) else {
            return false;
        };
        let data = if bytes.is_null() || length > 32 * 1024 * 1024 {
            None
        } else {
            // Swift retains the buffer for the duration of this call.
            Some(unsafe { std::slice::from_raw_parts(bytes, length) })
        };
        let mut accepted = kind != 2;
        host.runtime_mut().update_if(|state, _| {
            match kind {
                0 => state.ios_qr_image(serial, None, false),
                1 => state.ios_qr_image(serial, data.map(<[u8]>::to_vec), data.is_none()),
                2 => {
                    accepted = data
                        .and_then(|bytes| std::str::from_utf8(bytes).ok())
                        .is_some_and(|text| state.ios_qr_code(serial, text));
                }
                4 => state.ios_qr_camera_unavailable(serial),
                5 => state.ios_qr_image_too_large(serial),
                6 => state.ios_qr_image_unsupported(serial),
                _ => state.ios_qr_image(serial, None, true),
            }
            accepted
        });
        accepted
    }

    /// Sends one touch to the UI. `phase`: 0 began, 1 moved, 2 ended, 3 cancelled.
    /// `x` and `y` are in points, `time_secs` is `UITouch.timestamp`.
    ///
    /// # Safety
    /// `handle` must come from `fd_ios_create` and not be destroyed. Main thread only.
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn fd_ios_touch(
        handle: *mut c_void,
        id: u64,
        phase: u8,
        x: f32,
        y: f32,
        time_secs: f64,
    ) {
        let Some(phase) = touch_phase_from_code(phase) else {
            return;
        };
        // SAFETY: the caller guarantees `handle` is a live `Host` from `fd_ios_create`.
        if let Some(host) = unsafe { handle.cast::<Host>().as_mut() } {
            host.runtime_mut().touch(id, phase, x, y, time_secs);
        }
    }

    /// Returns true while a Rune text input (plain or secure) is focused and wants the keyboard.
    ///
    /// # Safety
    /// `handle` must come from `fd_ios_create` and not be destroyed. Main thread only.
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn fd_ios_wants_keyboard(handle: *mut c_void) -> bool {
        // SAFETY: the caller guarantees `handle` is a live `Host` from `fd_ios_create`.
        let Some(host) = (unsafe { handle.cast::<Host>().as_ref() }) else {
            return false;
        };
        wants_keyboard(host.runtime())
    }

    /// Returns true while the focused Rune text input is a secure (password/token) field.
    ///
    /// # Safety
    /// `handle` must come from `fd_ios_create` and not be destroyed. Main thread only.
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn fd_ios_has_secure_focus(handle: *mut c_void) -> bool {
        // SAFETY: the caller guarantees `handle` is a live `Host` from `fd_ios_create`.
        let Some(host) = (unsafe { handle.cast::<Host>().as_ref() }) else {
            return false;
        };
        host.runtime().has_secure_focus()
    }

    /// Forwards UTF-8 text from `UIKeyInput.insertText` into the Rune runtime.
    ///
    /// # Safety
    /// `handle` must come from `fd_ios_create` and not be destroyed. A non-null `bytes`
    /// pointer must remain valid for `length` bytes for the duration of the call. Main thread only.
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn fd_ios_insert_text(
        handle: *mut c_void,
        bytes: *const u8,
        length: usize,
    ) -> bool {
        if bytes.is_null() || length == 0 || length > MAX_TEXT_BYTES {
            return false;
        }
        // SAFETY: the caller guarantees `handle` is a live `Host` from `fd_ios_create`.
        let Some(host) = (unsafe { handle.cast::<Host>().as_mut() }) else {
            return false;
        };
        // SAFETY: the caller guarantees `bytes` is valid for `length` bytes during this call.
        let slice = unsafe { std::slice::from_raw_parts(bytes, length) };
        let Ok(text) = std::str::from_utf8(slice) else {
            return false;
        };
        forward_text(host.runtime_mut(), text)
    }

    /// Forwards a logical key code and modifier bitmask into the Rune runtime.
    ///
    /// # Safety
    /// `handle` must come from `fd_ios_create` and not be destroyed. Main thread only.
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn fd_ios_key(handle: *mut c_void, code: u8, mods: u8) -> bool {
        // SAFETY: the caller guarantees `handle` is a live `Host` from `fd_ios_create`.
        let Some(host) = (unsafe { handle.cast::<Host>().as_mut() }) else {
            return false;
        };
        forward_key(host.runtime_mut(), code, mods)
    }

    /// Forwards UTF-8 clipboard paste text into the focused Rune text input.
    ///
    /// # Safety
    /// `handle` must come from `fd_ios_create` and not be destroyed. A non-null `bytes`
    /// pointer must remain valid for `length` bytes for the duration of the call. Main thread only.
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn fd_ios_paste(
        handle: *mut c_void,
        bytes: *const u8,
        length: usize,
    ) -> bool {
        if bytes.is_null() || length == 0 || length > MAX_TEXT_BYTES {
            return false;
        }
        // SAFETY: the caller guarantees `handle` is a live `Host` from `fd_ios_create`.
        let Some(host) = (unsafe { handle.cast::<Host>().as_mut() }) else {
            return false;
        };
        // SAFETY: the caller guarantees `bytes` is valid for `length` bytes during this call.
        let slice = unsafe { std::slice::from_raw_parts(bytes, length) };
        let Ok(text) = std::str::from_utf8(slice) else {
            return false;
        };
        forward_paste(host.runtime_mut(), text)
    }

    /// Reports the bottom overlap of the on-screen keyboard in logical points.
    ///
    /// # Safety
    /// `handle` must come from `fd_ios_create` and not be destroyed. Main thread only.
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn fd_ios_keyboard_inset(handle: *mut c_void, points: f32) {
        // SAFETY: the caller guarantees `handle` is a live `Host` from `fd_ios_create`.
        if let Some(host) = unsafe { handle.cast::<Host>().as_mut() } {
            host.runtime_mut().set_keyboard_inset(points);
        }
    }

    /// Releases the UI and its GPU surface.
    ///
    /// # Safety
    /// `handle` must come from `fd_ios_create`, and must not be used again. Main thread only.
    #[unsafe(no_mangle)]
    pub unsafe extern "C" fn fd_ios_destroy(handle: *mut c_void) {
        if !handle.is_null() {
            // SAFETY: the caller hands back the box that `fd_ios_create` leaked.
            drop(unsafe { Box::from_raw(handle.cast::<Host>()) });
        }
    }
}

#[cfg(test)]
mod tests {
    use rune::{
        Cx, El, Env, Key, KeyEvent, Mods, Runtime, TextEdit, TextStyle, TouchPhase, col,
        edit_access, text_input,
    };

    use super::{
        KEY_BACKSPACE, KEY_DELETE, KEY_DOWN, KEY_END, KEY_ENTER, KEY_ESCAPE, KEY_HOME, KEY_LEFT,
        KEY_RIGHT, KEY_TAB, KEY_UP, MOD_ALT, MOD_CMD, MOD_CTRL, MOD_SHIFT, forward_key,
        forward_paste, forward_text, key_from_code, mods_from_bits, text_to_key_event,
        touch_phase_from_code, wants_keyboard,
    };

    #[derive(Default)]
    struct FormState {
        address: TextEdit,
        token: TextEdit,
        submitted: u32,
    }

    fn form_view(state: &FormState, _cx: &mut Cx<FormState>) -> El {
        col()
            .size(390.0, 400.0)
            .gap(12.0)
            .child(
                text_input(&state.address, TextStyle::new(14.0, 400.0))
                    .key("address")
                    .size(300.0, 36.0)
                    .single_line()
                    .on_edit(edit_access(|s: &mut FormState| &mut s.address))
                    .on_submit(|s: &mut FormState, _| s.submitted += 1),
            )
            .child(
                text_input(&state.token, TextStyle::new(14.0, 400.0))
                    .key("token")
                    .size(300.0, 36.0)
                    .single_line()
                    .secure()
                    .on_edit(edit_access(|s: &mut FormState| &mut s.token))
                    .on_submit(|s: &mut FormState, _| s.submitted += 1),
            )
    }

    fn tap_key(rt: &mut Runtime<FormState>, key: &str, t: f64) {
        let Some((x, y)) = rt.find(key) else {
            panic!("missing element key: {key}");
        };
        rt.touch(1, TouchPhase::Started, x, y, t);
        rt.touch(1, TouchPhase::Ended, x, y, t + 0.02);
        rt.frame(t + 0.05);
    }

    #[test]
    fn phase_codes_map_to_rune_phases() {
        assert!(matches!(
            touch_phase_from_code(0),
            Some(TouchPhase::Started)
        ));
        assert!(matches!(touch_phase_from_code(1), Some(TouchPhase::Moved)));
        assert!(matches!(touch_phase_from_code(2), Some(TouchPhase::Ended)));
        assert!(matches!(
            touch_phase_from_code(3),
            Some(TouchPhase::Cancelled)
        ));
        assert!(touch_phase_from_code(4).is_none());
    }

    #[test]
    fn key_codes_and_modifiers_map_cleanly() {
        assert_eq!(key_from_code(KEY_BACKSPACE), Some(Key::Backspace));
        assert_eq!(key_from_code(KEY_ENTER), Some(Key::Enter));
        assert_eq!(key_from_code(KEY_TAB), Some(Key::Tab));
        assert_eq!(key_from_code(KEY_ESCAPE), Some(Key::Escape));
        assert_eq!(key_from_code(KEY_DELETE), Some(Key::Delete));
        assert_eq!(key_from_code(KEY_LEFT), Some(Key::Left));
        assert_eq!(key_from_code(KEY_RIGHT), Some(Key::Right));
        assert_eq!(key_from_code(KEY_UP), Some(Key::Up));
        assert_eq!(key_from_code(KEY_DOWN), Some(Key::Down));
        assert_eq!(key_from_code(KEY_HOME), Some(Key::Home));
        assert_eq!(key_from_code(KEY_END), Some(Key::End));
        assert_eq!(key_from_code(99), None);

        assert_eq!(mods_from_bits(0), Mods::default());
        let all = mods_from_bits(MOD_SHIFT | MOD_CTRL | MOD_ALT | MOD_CMD);
        assert!(all.shift && all.ctrl && all.alt && all.cmd && all.logo);
    }

    #[test]
    fn insert_text_translates_return_and_tab() {
        assert_eq!(text_to_key_event(""), None);
        assert_eq!(text_to_key_event("\n"), Some(KeyEvent::from(Key::Enter)));
        assert_eq!(text_to_key_event("\r"), Some(KeyEvent::from(Key::Enter)));
        assert_eq!(text_to_key_event("\t"), Some(KeyEvent::from(Key::Tab)));
        assert_eq!(
            text_to_key_event("https://hub"),
            Some(KeyEvent::from(Key::Text("https://hub".to_owned())))
        );
    }

    #[test]
    fn text_input_keys_and_wants_keyboard_work_for_plain_and_secure_fields() {
        let mut rt = Runtime::new(
            FormState::default(),
            form_view,
            (390.0, 400.0),
            Env::new(true, 1.0),
        );
        rt.frame(0.0);
        assert!(!wants_keyboard(&rt));
        assert!(!rt.has_secure_focus());

        // Tap the plain address field: keyboard opens and text + backspace + submit work.
        tap_key(&mut rt, "address", 0.1);
        assert!(wants_keyboard(&rt));
        assert!(!rt.has_secure_focus());

        assert!(forward_text(&mut rt, "https://hub.examplex"));
        assert!(forward_key(&mut rt, KEY_BACKSPACE, 0));
        rt.frame(0.2);
        assert_eq!(rt.state.address.text, "https://hub.example");

        assert!(forward_text(&mut rt, "\n"));
        rt.frame(0.3);
        assert_eq!(rt.state.submitted, 1);

        // Tab moves focus to the secure token field; wants_keyboard stays true and secure is true.
        assert!(forward_text(&mut rt, "\t"));
        rt.frame(0.4);
        assert!(wants_keyboard(&rt));
        assert!(rt.has_secure_focus());

        assert!(forward_text(&mut rt, "fds_secret123"));
        rt.frame(0.5);
        assert_eq!(rt.state.token.text, "fds_secret123");

        // Paste appends into the focused field.
        assert!(forward_paste(&mut rt, "_456"));
        rt.frame(0.6);
        assert_eq!(rt.state.token.text, "fds_secret123_456");

        // Escape blurs the field so wants_keyboard returns false.
        assert!(forward_key(&mut rt, KEY_ESCAPE, 0));
        rt.frame(0.7);
        assert!(!wants_keyboard(&rt));
        assert!(!rt.has_secure_focus());

        // Empty, oversized text/paste and unknown key codes return false cleanly.
        let oversized = "a".repeat(super::MAX_TEXT_BYTES + 1);
        assert!(!forward_text(&mut rt, ""));
        assert!(!forward_text(&mut rt, &oversized));
        assert!(!forward_paste(&mut rt, ""));
        assert!(!forward_paste(&mut rt, &oversized));
        assert!(!forward_key(&mut rt, 255, 0));
    }
}
