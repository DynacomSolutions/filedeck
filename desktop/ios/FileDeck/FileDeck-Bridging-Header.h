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
void fd_ios_destroy(void *handle);
