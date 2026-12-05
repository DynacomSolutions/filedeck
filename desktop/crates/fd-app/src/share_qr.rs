use std::io::{Cursor, Read};

use fd_client::share_link::ShareLink;
use image::{GrayImage, ImageReader, Limits};
use qrcode::{Color, QrCode};
use rune::Pixels;

const MAX_FILE_BYTES: u64 = 32 * 1024 * 1024;
const QUIET: usize = 4;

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
    let mut limits = Limits::default();
    limits.max_image_width = Some(8192);
    limits.max_image_height = Some(8192);
    limits.max_alloc = Some(128 * 1024 * 1024);
    reader.limits(limits);
    let gray = reader.decode().map_err(|_| invalid())?.into_luma8();
    let mut prepared = rqrr::PreparedImage::prepare(gray);
    let mut link = None;
    for grid in prepared.detect_grids() {
        let Ok((_, text)) = grid.decode() else {
            continue;
        };
        let Ok(decoded) = ShareLink::decode(&text) else {
            continue;
        };
        if link.as_ref().is_some_and(|previous| previous != &decoded) {
            return Err(
                "This image has several FileDeck links. Choose an image with one link.".to_owned(),
            );
        }
        link = Some(decoded);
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
        ] {
            let mut png = Cursor::new(Vec::new());
            image.write_to(&mut png, image::ImageFormat::Png)?;
            assert_eq!(scan_image(png.get_ref())?, link);
        }
        assert!(scan_image(b"invalid image").is_err());
        Ok(())
    }
}
