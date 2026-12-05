use std::io::{Cursor, Read};

use fd_client::share_link::ShareLink;
use image::{GrayImage, ImageDecoder, ImageReader, Limits};
use qrcode::{Color, QrCode};
use rune::Pixels;

const MAX_FILE_BYTES: u64 = 32 * 1024 * 1024;
const MAX_IMAGE_EDGE: u32 = 4096;
const MAX_IMAGE_PIXELS: u64 = 12_600_000;
const MAX_DECODER_ALLOC: u64 = 128 * 1024 * 1024;
const MAX_SCAN_EDGE: u32 = 1024;
const MAX_FINDER_PATTERNS: usize = 32;
const QUIET: usize = 4;
const IMAGE_SIZE_ERROR: &str = "Choose an image up to 4,096 pixels per side and 12.6 megapixels.";

fn image_size_allowed(width: u32, height: u32) -> bool {
    width > 0
        && height > 0
        && width.max(height) <= MAX_IMAGE_EDGE
        && u64::from(width) * u64::from(height) <= MAX_IMAGE_PIXELS
}

// The lossy WebP decoder can allocate from the frame header before comparing it
// to the container dimensions. Check the frame headers before pixel decoding.
fn webp_frames_fit(mut chunks: &[u8], allow_frame_chunks: bool) -> Option<bool> {
    while !chunks.is_empty() {
        let (header, rest) = chunks.split_at_checked(8)?;
        let len = u32::from_le_bytes(header[4..8].try_into().ok()?) as usize;
        let data = rest.get(..len)?;
        match &header[..4] {
            b"VP8 " => {
                let width = u16::from_le_bytes(data.get(6..8)?.try_into().ok()?) & 0x3fff;
                let height = u16::from_le_bytes(data.get(8..10)?.try_into().ok()?) & 0x3fff;
                if !image_size_allowed(width.into(), height.into()) {
                    return Some(false);
                }
            }
            b"ANMF" if allow_frame_chunks => {
                if !webp_frames_fit(data.get(16..)?, false)? {
                    return Some(false);
                }
            }
            _ => {}
        }
        chunks = rest.get(len.checked_add(len % 2)?..)?;
    }
    Some(true)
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

pub(crate) fn scan_file(file: rune::FileHandle) -> Result<ShareLink, String> {
    let fail = |_| "Could not read the selected image.".to_owned();
    let mut bytes = Vec::new();
    file.reader()
        .map_err(fail)?
        .take(MAX_FILE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(fail)?;
    scan_image(&bytes)
}

pub(crate) fn scan_image(bytes: &[u8]) -> Result<ShareLink, String> {
    if bytes.len() as u64 > MAX_FILE_BYTES {
        return Err("Choose an image smaller than 32 MB.".to_owned());
    }
    let invalid = || "Choose a supported image with a readable QR code.".to_owned();
    let mut reader = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|_| invalid())?;
    let format = reader.format();
    if format == Some(image::ImageFormat::Png) {
        // Check IHDR before the PNG decoder reads compressed metadata.
        if bytes.get(8..16) != Some(b"\0\0\0\rIHDR") {
            return Err(invalid());
        }
        let dimensions = bytes.get(16..24).ok_or_else(invalid)?;
        let width = u32::from_be_bytes(dimensions[..4].try_into().map_err(|_| invalid())?);
        let height = u32::from_be_bytes(dimensions[4..].try_into().map_err(|_| invalid())?);
        if !image_size_allowed(width, height) {
            return Err(IMAGE_SIZE_ERROR.to_owned());
        }
    }
    let mut limits = Limits::default();
    limits.max_alloc = Some(MAX_DECODER_ALLOC);
    reader.limits(limits.clone());
    let mut decoder = reader.into_decoder().map_err(|_| invalid())?;
    let (width, height) = decoder.dimensions();
    // The pixel cap also limits decoder buffers outside the allocation budget.
    // One full RGBA8 buffer can use at most 50.4 MB.
    if !image_size_allowed(width, height) {
        return Err(IMAGE_SIZE_ERROR.to_owned());
    }
    if format == Some(image::ImageFormat::WebP) {
        let riff_len = u32::from_le_bytes(
            bytes
                .get(4..8)
                .and_then(|bytes| bytes.try_into().ok())
                .ok_or_else(invalid)?,
        ) as usize;
        let riff_end = riff_len.checked_add(8).ok_or_else(invalid)?;
        let chunks = bytes.get(12..riff_end).ok_or_else(invalid)?;
        if !webp_frames_fit(chunks, true).ok_or_else(invalid)? {
            return Err(IMAGE_SIZE_ERROR.to_owned());
        }
    }
    limits.max_image_width = Some(MAX_IMAGE_EDGE);
    limits.max_image_height = Some(MAX_IMAGE_EDGE);
    limits
        .reserve(decoder.total_bytes())
        .map_err(|_| invalid())?;
    decoder.set_limits(limits).map_err(|_| invalid())?;
    let image = image::DynamicImage::from_decoder(decoder).map_err(|_| invalid())?;
    let gray = if image.width().max(image.height()) > MAX_SCAN_EDGE {
        image.thumbnail(MAX_SCAN_EDGE, MAX_SCAN_EDGE).into_luma8()
    } else {
        image.into_luma8()
    };
    let mut scanner = quircs::Quirc::default();
    let mut link = None;
    for code in scanner.identify(gray.width() as usize, gray.height() as usize, gray.as_raw()) {
        let Some(decoded) = code.ok().and_then(|code| {
            let data = code.decode().ok()?;
            ShareLink::decode(std::str::from_utf8(&data.payload).ok()?).ok()
        }) else {
            continue;
        };
        if link.as_ref().is_some_and(|previous| previous != &decoded) {
            return Err(
                "This image has several FileDeck links. Choose an image with one link.".to_owned(),
            );
        }
        link = Some(decoded);
    }
    // quircs stops recording locator patterns at this limit. Other codes can be hidden.
    if scanner.num_capstones() >= MAX_FINDER_PATTERNS {
        return Err("This image has too many QR patterns. Crop it around one QR code.".to_owned());
    }
    link.ok_or_else(|| "No readable FileDeck QR code found in this image.".to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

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
    fn scan_checks_webp_and_png_headers_before_decoding_pixels()
    -> Result<(), Box<dyn std::error::Error>> {
        let mut webp = Vec::new();
        image::codecs::webp::WebPEncoder::new_lossless(&mut webp).encode(
            &vec![255; 6000 * 6000],
            6000,
            6000,
            image::ExtendedColorType::L8,
        )?;
        let mut png = Cursor::new(Vec::new());
        GrayImage::new(4096, 4096).write_to(&mut png, image::ImageFormat::Png)?;

        for bytes in [&webp, png.get_ref()] {
            let start = std::time::Instant::now();
            assert_eq!(scan_image(bytes).err().as_deref(), Some(IMAGE_SIZE_ERROR));
            assert!(start.elapsed() < std::time::Duration::from_secs(2));
        }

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
        let start = std::time::Instant::now();
        let result = scan_image(png.get_ref());
        assert!(start.elapsed() < std::time::Duration::from_secs(5));
        assert_eq!(
            result.err().as_deref(),
            Some("This image has too many QR patterns. Crop it around one QR code.")
        );
        Ok(())
    }
}
