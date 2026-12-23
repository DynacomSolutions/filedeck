// C ABI of crates/fd-ios (libfd_ios.a). All calls come from the main thread.
#include <stdbool.h>
#include <stdint.h>
#include <stddef.h>

/// Creates the Rune UI on a CAMetalLayer. Returns NULL on failure.
void *fd_ios_create(void *layer, float width, float height, float scale, bool dark);
void fd_ios_resize(void *handle, float width, float height, float scale);
/// Runs one frame. Returns true when the frame drew.
bool fd_ios_frame(void *handle);
uint64_t fd_ios_take_qr_picker(void *handle);
size_t fd_ios_take_share_copy(void *handle, uint8_t *output, size_t capacity);
/// Kind 2 returns true if Rust accepts the barcode text.
/// Other kinds are 0 cancelled, 1 image bytes, 3 error, and 4 camera unavailable.
bool fd_ios_qr_result(void *handle, uint64_t serial, uint8_t kind, const uint8_t *bytes, size_t length);
/// phase: 0 began, 1 moved, 2 ended, 3 cancelled.
void fd_ios_touch(void *handle, uint64_t id, uint8_t phase, float x, float y, double time_secs);
/// Returns true while a Rune text input (plain or secure) is focused and wants the keyboard.
bool fd_ios_wants_keyboard(void *handle);
/// Returns true while the focused Rune text input is a secure (password/token) field.
bool fd_ios_has_secure_focus(void *handle);
/// Forwards UTF-8 text from UIKeyInput.insertText (including "\n" -> Enter, "\t" -> Tab).
bool fd_ios_insert_text(void *handle, const uint8_t *bytes, size_t length);
/// Forwards a logical key code (0 Backspace, 1 Enter, 2 Tab, 3 Escape, 4 Delete,
/// 5 Left, 6 Right, 7 Up, 8 Down, 9 Home, 10 End) and modifier bits
/// (1 Shift, 2 Ctrl, 4 Alt, 8 Cmd).
bool fd_ios_key(void *handle, uint8_t code, uint8_t mods);
/// Forwards UTF-8 clipboard paste text into the focused Rune text input.
bool fd_ios_paste(void *handle, const uint8_t *bytes, size_t length);
/// Reports the on-screen keyboard bottom overlap in logical points.
void fd_ios_keyboard_inset(void *handle, float points);
void fd_ios_destroy(void *handle);
