// C ABI of crates/fd-ios (libfd_ios.a). All calls come from the main thread.
#include <stdbool.h>
#include <stdint.h>

/// Creates the Rune UI on a CAMetalLayer. Returns NULL on failure.
void *fd_ios_create(void *layer, float width, float height, float scale, bool dark);
void fd_ios_resize(void *handle, float width, float height, float scale);
/// Runs one frame. Returns true when the frame drew.
bool fd_ios_frame(void *handle);
/// phase: 0 began, 1 moved, 2 ended, 3 cancelled.
void fd_ios_touch(void *handle, uint64_t id, uint8_t phase, float x, float y, double time_secs);
void fd_ios_destroy(void *handle);
