use std::borrow::Cow;
use std::io::{Cursor, Read};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{RecvTimeoutError, channel};
use std::thread;
use std::time::{Duration, Instant};

use fd_client::share_link::ShareLink;
use image::{GrayImage, ImageDecoder, ImageFormat, ImageReader, Limits};
use qrcode::{Color, QrCode};
use rune::Pixels;

const MAX_FILE_BYTES: u64 = 32 * 1024 * 1024;
const MAX_IMAGE_EDGE: u32 = 4096;
const MAX_IMAGE_PIXELS: u64 = 12_600_000;
const MAX_DECODER_ALLOC: u64 = 128 * 1024 * 1024;
const MAX_WEBP_LOSSLESS_EDGE: u32 = 2048;
/// Conservative Huffman charge for image-webp 0.2.4, including sparse group IDs.
/// This limits a 2,048-by-2,048 lossless WebP frame to 1,996 encoded bytes.
const WEBP_HUFFMAN_BYTES_PER_BIT: u64 = 5 * 1024;
const SCAN_BUDGET: Duration = Duration::from_secs(5);
const SCAN_TIMEOUT: &str = "Could not read the code in time.";
const SCAN_CANCELLED: &str = "QR scan cancelled.";
const SCAN_FAILED: &str = "Could not scan the selected image.";
const MAX_SCAN_EDGE: u32 = 1024;
const MAX_FINDER_PATTERNS: usize = 32;
const QUIET: usize = 4;
const IMAGE_SIZE_ERROR: &str = "Choose an image up to 4,096 pixels per side and 12.6 megapixels.";
const LOSSLESS_WEBP_SIZE_ERROR: &str = "Choose a WebP image up to 2,048 pixels per side.";
const WEBP_MEMORY_ERROR: &str =
    "This WebP needs too much memory. Use a PNG or JPEG photo of the code.";
const INVALID_PHOTO: &str = "Choose a supported image with a readable QR code.";
pub(crate) const UNSUPPORTED_PHOTO: &str = "Use a PNG or JPEG photo of the code";

fn image_size_allowed(width: u32, height: u32) -> bool {
    width > 0
        && height > 0
        && width.max(height) <= MAX_IMAGE_EDGE
        && u64::from(width) * u64::from(height) <= MAX_IMAGE_PIXELS
}

// WebP can allocate from the frame header before it compares the frame and canvas.
fn check_static_webp(bytes: &[u8]) -> Result<(), &'static str> {
    let (riff, mut chunks) = bytes.split_at_checked(12).ok_or(INVALID_PHOTO)?;
    let riff_len = u32::from_le_bytes(riff[4..8].try_into().map_err(|_| INVALID_PHOTO)?);
    if usize::try_from(riff_len).ok() != Some(bytes.len() - 8) {
        return Err(INVALID_PHOTO);
    }
    let mut canvas = None;
    let mut frame = None;
    let mut compressed_alpha_len = None;
    let mut first = true;
    while !chunks.is_empty() {
        let (header, rest) = chunks.split_at_checked(8).ok_or(INVALID_PHOTO)?;
        let len = u32::from_le_bytes(header[4..8].try_into().map_err(|_| INVALID_PHOTO)?) as usize;
        let data = rest.get(..len).ok_or(INVALID_PHOTO)?;
        match &header[..4] {
            b"ANIM" | b"ANMF" => return Err(UNSUPPORTED_PHOTO),
            b"VP8X" if first && data.len() == 10 => {
                if data[0] & 0x02 != 0 {
                    return Err(UNSUPPORTED_PHOTO);
                }
                let width = u32::from_le_bytes([data[4], data[5], data[6], 0]) + 1;
                let height = u32::from_le_bytes([data[7], data[8], data[9], 0]) + 1;
                canvas = Some((width, height));
            }
            b"VP8 " if frame.is_none() && data.len() >= 10 => {
                let width = u16::from_le_bytes([data[6], data[7]]) & 0x3fff;
                let height = u16::from_le_bytes([data[8], data[9]]) & 0x3fff;
                frame = Some((u32::from(width), u32::from(height), false, len));
            }
            b"VP8L" if frame.is_none() && data.len() >= 5 && data[0] == 0x2f => {
                let bits = u32::from_le_bytes([data[1], data[2], data[3], data[4]]);
                frame = Some(((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1, true, len));
            }
            b"ALPH" if data.first().is_some_and(|flags| flags & 3 == 1) => {
                compressed_alpha_len = Some(compressed_alpha_len.unwrap_or(0).max(len));
            }
            b"VP8X" | b"VP8 " | b"VP8L" => return Err(INVALID_PHOTO),
            _ => {}
        }
        chunks = rest
            .get(len.checked_add(len % 2).ok_or(INVALID_PHOTO)?..)
            .ok_or(INVALID_PHOTO)?;
        first = false;
    }
    let (width, height, lossless, frame_len) = frame.ok_or(INVALID_PHOTO)?;
    // An ALPH chunk can also use the lossless decoder.
    if !image_size_allowed(width, height) {
        return Err(IMAGE_SIZE_ERROR);
    }
    if (lossless || compressed_alpha_len.is_some()) && width.max(height) > MAX_WEBP_LOSSLESS_EDGE {
        return Err(LOSSLESS_WEBP_SIZE_ERROR);
    }
    if canvas.is_some_and(|size| size != (width, height)) {
        return Err(INVALID_PHOTO);
    }
    // image 0.25.10 applies only dimension limits to image-webp 0.2.4.
    // Bound its allocations before constructing the decoder.
    let pixels = u64::from(width) * u64::from(height);
    let fixed = 2 * 1024 * 1024;
    if !lossless {
        // Output, padded YUV planes and raw alpha use at most seven bytes per
        // pixel plus padding. Partition buffers use at most three copies of
        // the VP8 chunk, or its length plus one incomplete 24-bit partition.
        let frame_len = frame_len as u64;
        let partitions = (3 * frame_len).max(frame_len + (1 << 24));
        if 7 * pixels + partitions + fixed > MAX_DECODER_ALLOC {
            return Err(WEBP_MEMORY_ERROR);
        }
    }
    if let Some(len) = if lossless {
        Some(frame_len)
    } else {
        compressed_alpha_len
    } {
        // Allow 12 bytes per pixel for the output, scratch RGBA, retained VP8
        // planes and lossless transform and entropy images. A complex Huffman
        // tree uses at least 17 input bits and can allocate 2 * 2328 * 16 bytes
        // of nodes plus a 4096-byte lookup table. The charge also covers
        // group vector growth.
        let huffman = len as u64 * 8 * WEBP_HUFFMAN_BYTES_PER_BIT;
        if 12 * pixels + huffman + fixed > MAX_DECODER_ALLOC {
            return Err(WEBP_MEMORY_ERROR);
        }
    }
    Ok(())
}

// Keep only the chunks needed to decode the default PNG image. This avoids
// allocating or expanding ICC profiles and text that the QR scanner never uses.
fn png_pixels(bytes: &[u8]) -> Result<Cow<'_, [u8]>, &'static str> {
    if bytes.get(8..16) != Some(b"\0\0\0\rIHDR") {
        return Err(INVALID_PHOTO);
    }
    let dimensions = bytes.get(16..24).ok_or(INVALID_PHOTO)?;
    let width = u32::from_be_bytes(dimensions[..4].try_into().map_err(|_| INVALID_PHOTO)?);
    let height = u32::from_be_bytes(dimensions[4..].try_into().map_err(|_| INVALID_PHOTO)?);
    if !image_size_allowed(width, height) {
        return Err(IMAGE_SIZE_ERROR);
    }

    let mut offset = 8;
    let mut kept = 0;
    let mut filtered = Vec::new();
    while let Some(header) = bytes.get(offset..offset + 8) {
        let len = u32::from_be_bytes(header[..4].try_into().map_err(|_| INVALID_PHOTO)?) as usize;
        let end = offset
            .checked_add(len)
            .and_then(|n| n.checked_add(12))
            .ok_or(INVALID_PHOTO)?;
        if end > bytes.len() {
            return Err(INVALID_PHOTO);
        }
        match &header[4..] {
            b"IEND" => {
                if kept == 0 {
                    return Ok(Cow::Borrowed(&bytes[..end]));
                }
                filtered.extend_from_slice(&bytes[kept..end]);
                return Ok(Cow::Owned(filtered));
            }
            b"IHDR" | b"PLTE" | b"tRNS" | b"IDAT" => {}
            _ if header[4].is_ascii_uppercase() => return Err(INVALID_PHOTO),
            _ => {
                filtered.extend_from_slice(&bytes[kept..offset]);
                kept = end;
            }
        }
        offset = end;
    }
    Err(INVALID_PHOTO)
}

pub(crate) struct SharePanel {
    pub link: ShareLink,
    pub pixels: Pixels,
    pub size: f32,
}

impl SharePanel {
    pub fn new(link: ShareLink) -> Result<Self, String> {
        let code = QrCode::new(link.encode().as_bytes())
            .map_err(|_| "The sharing details are too long for a QR code.".to_owned())?;
        let image = render(&code, 1, 0, 255);
        let side = image.width();
        let pixels = Pixels::new();
        pixels.set(
            side,
            side,
            image::DynamicImage::ImageLuma8(image)
                .into_rgba8()
                .into_raw(),
        );
        let size = (264 / side).max(1) * side;
        Ok(Self {
            link,
            pixels,
            size: size as f32,
        })
    }
}

/// Render complete modules with a four-module quiet zone on every side.
pub(crate) fn render(code: &QrCode, scale: u32, dark: u8, light: u8) -> GrayImage {
    let side = (code.width() + QUIET * 2) as u32 * scale;
    GrayImage::from_fn(side, side, |x, y| {
        let x = (x / scale) as usize;
        let y = (y / scale) as usize;
        let inside = QUIET..QUIET + code.width();
        let black = inside.contains(&x)
            && inside.contains(&y)
            && code[(x - QUIET, y - QUIET)] == Color::Dark;
        image::Luma([if black { dark } else { light }])
    })
}

fn check_scan(deadline: Instant, cancel: &AtomicBool, now: Instant) -> Result<(), String> {
    if cancel.load(Ordering::Relaxed) {
        return Err(SCAN_CANCELLED.to_owned());
    }
    if now >= deadline {
        return Err(SCAN_TIMEOUT.to_owned());
    }
    Ok(())
}

pub(crate) fn scan_file(
    file: rune::FileHandle,
    cancel: Arc<AtomicBool>,
) -> Result<ShareLink, String> {
    scan_file_with_budget(file, cancel, SCAN_BUDGET)
}

fn scan_file_with_budget(
    file: rune::FileHandle,
    cancel: Arc<AtomicBool>,
    budget: Duration,
) -> Result<ShareLink, String> {
    let deadline = Instant::now() + budget;
    check_scan(deadline, &cancel, Instant::now())?;
    let worker_cancel = Arc::clone(&cancel);
    let (send, receive) = channel();
    // A read or decode can outlast the deadline. The thread owns its buffers
    // and drops them when the scan returns. Leave the thread detached.
    thread::Builder::new()
        .name("filedeck-qr-scan".to_owned())
        .spawn(move || {
            let result = scan_file_checked(file, || {
                check_scan(deadline, &worker_cancel, Instant::now())
            });
            let _ = send.send(result);
        })
        .map_err(|_| SCAN_FAILED.to_owned())?;
    match receive.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
        Ok(result) if Instant::now() < deadline => result,
        Ok(_) | Err(RecvTimeoutError::Timeout) => {
            cancel.store(true, Ordering::Relaxed);
            Err(SCAN_TIMEOUT.to_owned())
        }
        Err(RecvTimeoutError::Disconnected) => Err(SCAN_FAILED.to_owned()),
    }
}

fn scan_file_checked(
    file: rune::FileHandle,
    check: impl Fn() -> Result<(), String>,
) -> Result<ShareLink, String> {
    let fail = |_| "Could not read the selected image.".to_owned();
    check()?;
    let reader = file.reader().map_err(fail)?;
    drop(file);
    check()?;
    let mut bytes = Vec::new();
    reader
        .take(MAX_FILE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(fail)?;
    scan_image_checked(&bytes, check)
}

#[cfg(test)]
pub(crate) fn scan_image(bytes: &[u8]) -> Result<ShareLink, String> {
    let deadline = Instant::now() + SCAN_BUDGET;
    let cancel = AtomicBool::new(false);
    scan_image_checked(bytes, || check_scan(deadline, &cancel, Instant::now()))
}

fn scan_image_checked(
    bytes: &[u8],
    check: impl Fn() -> Result<(), String>,
) -> Result<ShareLink, String> {
    check()?;
    if bytes.len() as u64 > MAX_FILE_BYTES {
        return Err("Choose an image smaller than 32 MB.".to_owned());
    }
    let invalid = || INVALID_PHOTO.to_owned();
    let format = image::guess_format(bytes).map_err(|_| invalid())?;
    check()?;
    let bytes = match format {
        ImageFormat::Png => png_pixels(bytes)?,
        ImageFormat::Jpeg => Cow::Borrowed(bytes),
        ImageFormat::WebP => {
            check_static_webp(bytes)?;
            Cow::Borrowed(bytes)
        }
        _ => return Err(UNSUPPORTED_PHOTO.to_owned()),
    };
    let mut limits = Limits::default();
    limits.max_alloc = Some(MAX_DECODER_ALLOC);
    let mut reader = ImageReader::with_format(Cursor::new(bytes.as_ref()), format);
    // The PNG decoder retains these limits from construction.
    let mut header_limits = limits.clone();
    if format == ImageFormat::Png {
        header_limits
            .reserve(MAX_IMAGE_PIXELS * 8)
            .map_err(|_| invalid())?;
    }
    reader.limits(header_limits);
    check()?;
    let mut decoder = reader.into_decoder().map_err(|_| invalid())?;
    let (width, height) = decoder.dimensions();
    // The pixel cap also limits decoder buffers outside the allocation budget.
    // One full RGBA8 buffer can use at most 50.4 MB.
    if !image_size_allowed(width, height) {
        return Err(IMAGE_SIZE_ERROR.to_owned());
    }
    limits.max_image_width = Some(MAX_IMAGE_EDGE);
    limits.max_image_height = Some(MAX_IMAGE_EDGE);
    limits
        .reserve(decoder.total_bytes())
        .map_err(|_| invalid())?;
    decoder.set_limits(limits).map_err(|_| invalid())?;
    check()?;
    let image = image::DynamicImage::from_decoder(decoder);
    check()?;
    let image = image.map_err(|_| invalid())?;
    let gray = if image.width().max(image.height()) > MAX_SCAN_EDGE {
        image.thumbnail(MAX_SCAN_EDGE, MAX_SCAN_EDGE).into_luma8()
    } else {
        image.into_luma8()
    };
    check()?;
    let mut scanner = quircs::Quirc::default();
    let mut link = None;
    for code in scanner.identify(gray.width() as usize, gray.height() as usize, gray.as_raw()) {
        check()?;
        let decoded = code.ok().and_then(|code| {
            let data = code.decode().ok()?;
            ShareLink::decode(std::str::from_utf8(&data.payload).ok()?).ok()
        });
        check()?;
        let Some(decoded) = decoded else {
            continue;
        };
        if link.as_ref().is_some_and(|previous| previous != &decoded) {
            return Err(
                "This image has several FileDeck links. Choose an image with one link.".to_owned(),
            );
        }
        link = Some(decoded);
    }
    check()?;
    // quircs stops recording locator patterns at this limit. Other codes can be hidden.
    if scanner.num_capstones() >= MAX_FINDER_PATTERNS {
        return Err("This image has too many QR patterns. Crop it around one QR code.".to_owned());
    }
    link.ok_or_else(|| "No readable FileDeck QR code found in this image.".to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::ImageEncoder;

    #[test]
    fn decodes_png_normal_rotated_and_low_contrast() -> Result<(), Box<dyn std::error::Error>> {
        let link = ShareLink::new("Studio α", "https://hub.example", Some("studio / α"))?;
        let code = QrCode::new(link.encode().as_bytes())?;
        let standard = render(&code, 6, 0, 255);
        for image in [
            standard.clone(),
            image::imageops::rotate90(&standard),
            render(&code, 6, 118, 163),
            render(&code, 48, 0, 255),
        ] {
            let mut png = Cursor::new(Vec::new());
            image.write_to(&mut png, image::ImageFormat::Png)?;
            assert_eq!(scan_image(png.get_ref())?, link);
        }
        assert!(scan_image(b"invalid image").is_err());
        Ok(())
    }

    #[test]
    fn scan_rejects_animated_webp_and_wide_gif_frame() -> Result<(), Box<dyn std::error::Error>> {
        // The GIF screen is 1×1. The first frame header declares a 65,535-pixel width.
        let gif = b"GIF89a\x01\x00\x01\x00\x00\x00\x00,\x00\x00\x00\x00\xff\xff\x01\x00\x00";
        let mut still = Cursor::new(Vec::new());
        GrayImage::new(1, 1).write_to(&mut still, ImageFormat::WebP)?;
        let frame = &still.get_ref()[12..];
        let mut chunks = b"VP8X\x0a\x00\x00\x00\x02\x00\x00\x00\x00\x00\x00\x00\x00\x00".to_vec();
        chunks.extend_from_slice(b"ANIM\x06\x00\x00\x00\x00\x00\x00\x00\x00\x00ANMF");
        chunks.extend_from_slice(&(16 + frame.len() as u32).to_le_bytes());
        chunks.extend_from_slice(&[0; 16]); // A 1×1 frame at the top left.
        chunks.extend_from_slice(frame);
        let animated = webp(&chunks);
        let decoder = image::codecs::webp::WebPDecoder::new(Cursor::new(&animated))?;
        assert!(decoder.has_animation());
        chunks[8] = 0; // The animation chunks still identify an animated image.
        for bytes in [gif.as_slice(), &animated, &webp(&chunks)] {
            assert_eq!(scan_image(bytes).err().as_deref(), Some(UNSUPPORTED_PHOTO));
        }
        Ok(())
    }

    fn webp(chunks: &[u8]) -> Vec<u8> {
        let mut bytes = b"RIFF".to_vec();
        bytes.extend_from_slice(&((chunks.len() as u32) + 4).to_le_bytes());
        bytes.extend_from_slice(b"WEBP");
        bytes.extend_from_slice(chunks);
        bytes
    }

    #[test]
    fn scan_checks_webp_and_png_headers_before_decoding_pixels() {
        // The WebP canvas advertises 1×1. The lossless frame advertises 2049×1.
        let mut extended = b"VP8X\x0a\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00\x00".to_vec();
        extended.extend_from_slice(b"VP8L\x05\x00\x00\x00\x2f\x00\x08\x00\x00\x00");
        let mut png = b"\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR".to_vec();
        png.extend_from_slice(&4096_u32.to_be_bytes());
        png.extend_from_slice(&4096_u32.to_be_bytes());
        assert_eq!(
            scan_image(&webp(&extended)).err().as_deref(),
            Some(LOSSLESS_WEBP_SIZE_ERROR)
        );
        assert_eq!(scan_image(&png).err().as_deref(), Some(IMAGE_SIZE_ERROR));
        extended[27] = 1; // An allowed 2×1 frame still disagrees with the canvas.
        extended[28] = 0;
        assert_eq!(
            scan_image(&webp(&extended)).err().as_deref(),
            Some(INVALID_PHOTO)
        );
        extended.truncate(18);
        extended.extend_from_slice(b"VP8 \x0a\x00\x00\x00\x00\x00\x00\x9d\x01\x2a\x01\x10\x01\x00");
        assert_eq!(
            scan_image(&webp(&extended)).err().as_deref(),
            Some(IMAGE_SIZE_ERROR)
        );
    }

    #[test]
    fn scan_rejects_webp_over_decoder_budget_before_opening_decoder() {
        let dimensions = (2047_u32 | (2047 << 14)).to_le_bytes();
        let mut chunks = b"VP8L\x00\x10\x00\x00\x2f".to_vec();
        chunks.extend_from_slice(&dimensions);
        chunks.resize(8 + 4096, 0);
        let bytes = webp(&chunks);
        let checks = std::cell::Cell::new(0);
        let result = scan_image_checked(&bytes, || {
            let step = checks.get() + 1;
            checks.set(step);
            assert!(step <= 2, "the WebP must fail before the decoder opens");
            Ok(())
        });
        assert_eq!(result.err().as_deref(), Some(WEBP_MEMORY_ERROR));
    }

    #[test]
    fn scan_checks_both_lossless_webp_edges() {
        for (width, height, expected) in [
            (2048_u32, 2048_u32, Ok(())),
            (2049, 1, Err(LOSSLESS_WEBP_SIZE_ERROR)),
            (1, 2049, Err(LOSSLESS_WEBP_SIZE_ERROR)),
        ] {
            let dimensions = ((width - 1) | ((height - 1) << 14)).to_le_bytes();
            let mut chunks = b"VP8L\x05\x00\x00\x00\x2f".to_vec();
            chunks.extend_from_slice(&dimensions);
            chunks.push(0);
            assert_eq!(check_static_webp(&webp(&chunks)), expected);
        }
    }

    #[test]
    fn scan_decodes_jpeg_and_static_webp() -> Result<(), Box<dyn std::error::Error>> {
        let link = ShareLink::new("Studio", "https://hub.example", None)?;
        let code = QrCode::new(link.encode().as_bytes())?;
        let mut jpeg = Cursor::new(Vec::new());
        let photo = render(&code, 8, 24, 230);
        photo.write_to(&mut jpeg, image::ImageFormat::Jpeg)?;
        assert_eq!(scan_image(jpeg.get_ref())?, link);
        let mut webp = Cursor::new(Vec::new());
        photo.write_to(&mut webp, image::ImageFormat::WebP)?;
        assert_eq!(scan_image(webp.get_ref())?, link);
        Ok(())
    }

    #[test]
    fn scan_ignores_large_png_icc_metadata() -> Result<(), Box<dyn std::error::Error>> {
        let link = ShareLink::new("Studio", "https://hub.example", None)?;
        let photo = render(&QrCode::new(link.encode().as_bytes())?, 6, 0, 255);
        let mut bytes = Vec::new();
        let mut encoder = image::codecs::png::PngEncoder::new(&mut bytes);
        encoder.set_icc_profile(vec![0; 8 * 1024 * 1024])?;
        encoder.write_image(
            photo.as_raw(),
            photo.width(),
            photo.height(),
            image::ExtendedColorType::L8,
        )?;
        assert!(bytes.windows(4).any(|tag| tag == b"iCCP"));
        assert!(!png_pixels(&bytes)?.windows(4).any(|tag| tag == b"iCCP"));
        assert_eq!(scan_image(&bytes)?, link);
        // Reject a metadata chunk that claims more bytes than the file contains.
        bytes[33..37].copy_from_slice(&u32::MAX.to_be_bytes());
        assert_eq!(scan_image(&bytes).err().as_deref(), Some(INVALID_PHOTO));
        Ok(())
    }

    #[test]
    fn scan_stops_when_deadline_expires() -> Result<(), Box<dyn std::error::Error>> {
        let start = Instant::now();
        let cancel = AtomicBool::new(false);
        let checks = std::cell::Cell::new(0);
        let mut png = Cursor::new(Vec::new());
        GrayImage::new(1, 1).write_to(&mut png, ImageFormat::Png)?;
        let result = scan_image_checked(png.get_ref(), || {
            // Let the header check start, then expire before the decoder opens.
            let step = checks.get() + 1;
            checks.set(step);
            let elapsed = if step < 3 {
                Duration::ZERO
            } else {
                SCAN_BUDGET
            };
            check_scan(start + SCAN_BUDGET, &cancel, start + elapsed)
        });
        assert_eq!(result.err().as_deref(), Some(SCAN_TIMEOUT));
        assert_eq!(checks.get(), 3);
        Ok(())
    }

    #[test]
    fn scan_skips_cancelled_jobs() {
        let file = rune::FileHandle::from_bytes("photo.png", Vec::new());
        let cancel = Arc::new(AtomicBool::new(true));
        assert_eq!(
            scan_file(file, cancel).err().as_deref(),
            Some(SCAN_CANCELLED)
        );
    }

    #[test]
    fn scan_times_out_and_worker_observes_cancellation() -> Result<(), Box<dyn std::error::Error>> {
        struct SlowPhoto {
            cancel: Arc<AtomicBool>,
            observed: std::sync::mpsc::Sender<bool>,
        }

        impl rune::FileHandleProvider for SlowPhoto {
            fn reader(&self) -> std::io::Result<Box<dyn Read + Send>> {
                thread::sleep(Duration::from_secs(5));
                let _ = self.observed.send(self.cancel.load(Ordering::Relaxed));
                Ok(Box::new(std::io::empty()))
            }
        }

        let cancel = Arc::new(AtomicBool::new(false));
        let (observed, worker_cancelled) = channel();
        let file = rune::FileHandle::from_provider(
            "photo.png",
            SlowPhoto {
                cancel: Arc::clone(&cancel),
                observed,
            },
        );
        let start = Instant::now();
        let result = scan_file_with_budget(file, Arc::clone(&cancel), Duration::from_millis(250));
        assert!(
            start.elapsed() < Duration::from_secs(2),
            "scan waited for the slow reader"
        );
        assert_eq!(result.err().as_deref(), Some(SCAN_TIMEOUT));
        assert!(cancel.load(Ordering::Relaxed));
        assert!(worker_cancelled.recv_timeout(Duration::from_secs(10))?);
        Ok(())
    }

    #[test]
    fn scan_file_decodes_png() -> Result<(), Box<dyn std::error::Error>> {
        let link = ShareLink::new("Studio", "https://hub.example", None)?;
        let photo = render(&QrCode::new(link.encode().as_bytes())?, 6, 0, 255);
        let mut png = Cursor::new(Vec::new());
        photo.write_to(&mut png, ImageFormat::Png)?;
        let file = rune::FileHandle::from_bytes("photo.png", png.into_inner());
        assert_eq!(scan_file(file, Arc::new(AtomicBool::new(false)))?, link);
        Ok(())
    }

    #[test]
    fn scan_bounds_work_for_a_large_finder_pattern_image() -> Result<(), Box<dyn std::error::Error>>
    {
        let image = GrayImage::from_fn(3072, 3072, |x, y| {
            let edge = |coord: u32| ((coord / 6) % 10).abs_diff(4);
            let distance = edge(x).max(edge(y));
            image::Luma([if distance == 3 || distance <= 1 {
                0
            } else {
                255
            }])
        });
        let mut png = Cursor::new(Vec::new());
        image.write_to(&mut png, image::ImageFormat::Png)?;
        let file = rune::FileHandle::from_bytes("photo.png", png.into_inner());
        let start = Instant::now();
        let result = scan_file(file, Arc::new(AtomicBool::new(false)));
        assert!(start.elapsed() < Duration::from_secs(10));
        assert_eq!(
            result.err().as_deref(),
            Some("This image has too many QR patterns. Crop it around one QR code.")
        );
        Ok(())
    }
}
