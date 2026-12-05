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
//! 5. `fd_ios_destroy` when the view goes away.
//!
//! The crate is empty on targets other than Apple's, so it builds in every workspace job.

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

#[cfg(target_vendor = "apple")]
#[allow(unsafe_code)]
mod host {
    use std::ffi::c_void;
    use std::sync::Arc;

    use fd_app::{AppState, app_spec};
    use rune::embed::LayerHost;

    use super::touch_phase_from_code;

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
    use super::touch_phase_from_code;
    use rune::TouchPhase;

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
}
