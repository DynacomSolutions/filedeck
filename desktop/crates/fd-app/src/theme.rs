//! FileDeck design tokens, copied from the web app (`web/public/assets/theme.css`).
//!
//! Dark is the default look: pure black page, raised dark surfaces, one blue
//! accent. The light theme follows the `data-theme="light"` block of the same file.

use rune::Color;
use rune::tok::TextStyle;

/// sRGB byte to linear light.
fn lin(byte: u8) -> f32 {
    let v = f32::from(byte) / 255.0;
    if v <= 0.04045 {
        v / 12.92
    } else {
        ((v + 0.055) / 1.055).powf(2.4)
    }
}

/// `#rrggbb` as a colour.
pub fn rgb(r: u8, g: u8, b: u8) -> Color {
    rgba(r, g, b, 1.0)
}

pub fn rgba(r: u8, g: u8, b: u8, a: f32) -> Color {
    Color {
        r: lin(r),
        g: lin(g),
        b: lin(b),
        a,
    }
}

/// Every colour the app draws with.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Palette {
    pub dark: bool,
    /// Page background (`--bg`).
    pub bg: Color,
    /// The duller band: sidebar section headers and the column header row (`--band`, the
    /// page background token).
    pub band: Color,
    /// Header, sidebar and cards (`--surface`).
    pub surface: Color,
    /// Controls and inputs (`--surface-2`).
    pub surface2: Color,
    /// Hover and pressed controls (`--surface-3`).
    pub surface3: Color,
    pub border: Color,
    pub border_strong: Color,
    pub fg: Color,
    pub fg_soft: Color,
    pub muted: Color,
    pub accent: Color,
    /// Text on the page that has the accent role (`--accent-text`).
    pub accent_text: Color,
    /// Fill of a primary button (`--accent-fill`).
    pub accent_fill: Color,
    pub accent_tint: Color,
    pub accent_line: Color,
    /// Text on an accent fill.
    pub on_accent: Color,
    pub ok: Color,
    pub danger: Color,
}

pub fn palette(dark: bool) -> Palette {
    if dark {
        Palette {
            dark,
            bg: rgb(0x0c, 0x0c, 0x0e),
            band: rgb(0x0c, 0x0c, 0x0e),
            surface: rgb(0x15, 0x15, 0x18),
            surface2: rgb(0x1e, 0x1e, 0x22),
            surface3: rgb(0x29, 0x29, 0x2e),
            border: rgb(0x24, 0x24, 0x24),
            border_strong: rgba(255, 255, 255, 0.18),
            fg: rgb(0xff, 0xff, 0xff),
            fg_soft: rgba(255, 255, 255, 0.78),
            muted: rgb(0x8c, 0x8c, 0x92),
            accent: rgb(0x4f, 0x8c, 0xff),
            accent_text: rgb(0xa7, 0xc7, 0xff),
            accent_fill: rgb(0x25, 0x63, 0xeb),
            accent_tint: rgba(0x4f, 0x8c, 0xff, 0.12),
            accent_line: rgba(0x4f, 0x8c, 0xff, 0.38),
            on_accent: rgb(0xff, 0xff, 0xff),
            ok: rgb(0x7e, 0xe0, 0xc0),
            danger: rgb(0xff, 0x8f, 0x8f),
        }
    } else {
        Palette {
            dark,
            bg: rgb(0xe9, 0xeb, 0xef),
            band: rgb(0xe9, 0xeb, 0xef),
            surface: rgb(0xff, 0xff, 0xff),
            surface2: rgb(0xf3, 0xf4, 0xf6),
            surface3: rgb(0xe4, 0xe6, 0xea),
            border: rgba(0, 0, 0, 0.13),
            border_strong: rgba(0, 0, 0, 0.30),
            fg: rgb(0, 0, 0),
            fg_soft: rgba(0, 0, 0, 0.72),
            muted: rgba(0, 0, 0, 0.58),
            accent: rgb(0x4f, 0x8c, 0xff),
            accent_text: rgb(0x1d, 0x3f, 0x9e),
            accent_fill: rgb(0x25, 0x63, 0xeb),
            accent_tint: rgba(0x4f, 0x8c, 0xff, 0.09),
            accent_line: rgba(0x1d, 0x3f, 0x9e, 0.45),
            on_accent: rgb(0xff, 0xff, 0xff),
            ok: rgb(0x0f, 0x76, 0x4f),
            danger: rgb(0xb4, 0x23, 0x18),
        }
    }
}

/// Corner radii from the web theme: `--radius` 8, `--radius-btn` and `--radius-sm` 6.
pub const RADIUS: f32 = 8.0;
pub const RADIUS_BTN: f32 = 6.0;

/// The width where the sidebar takes over from the phone drawer layout, in points.
pub const WIDE_BREAKPOINT: f32 = 720.0;
/// Sidebar width. The web sidebar is 15 rem.
pub const SIDEBAR_WIDTH: f32 = 240.0;
/// Width of the Jobs panel: 20 rem (`.jobs-panel` flex-basis in web/src/styles.css).
pub const JOBS_PANEL_WIDTH: f32 = 320.0;
/// The fixed header above the panels (`.site-header__inner`).
pub const HEADER_H: f32 = 52.0;
/// The gutter around the panels (`.main` padding).
pub const GUTTER: f32 = 10.0;
/// Height of the header of a file panel: two rows of 44 points (`.fp-bar`).
pub const BAR_H: f32 = 88.0;
/// Height of one row of that header (`.fp-row`, `.fp-tools`).
pub const BAR_ROW_H: f32 = 44.0;
/// Height of a raised pill button in the header, on a desktop (`.site-header__actions`).
pub const HEADER_BTN_H: f32 = 36.0;
/// Height and width of a toolbar button: the web button is 44 points with a 4 point inset
/// highlight, so the drawn button is 36.
pub const TOOL_H: f32 = 36.0;
/// Height of a row of the sidebar tree and of its section bands.
pub const TREE_ROW_H: f32 = 40.0;
/// Height of a row of the file table, on a desktop. A phone uses [`TOUCH`].
pub const ROW_H: f32 = 38.0;
/// Height of the sticky column header of the file table.
pub const TABLE_HEAD_H: f32 = 40.0;
/// The strip at the top of a macOS window that the system buttons (traffic lights) cover.
/// They sit in the top left corner, 78 points wide and 28 points high.
pub const MAC_TITLEBAR: f32 = 28.0;

/// The top inset of the app. A macOS window draws its content under the title bar, so the
/// inset is never less than [`MAC_TITLEBAR`] there: the system buttons then sit above the
/// logo and never over it.
pub fn titlebar_inset(safe_top: f32, mac: bool) -> f32 {
    if mac {
        safe_top.max(MAC_TITLEBAR)
    } else {
        safe_top
    }
}
/// Touch targets are 48 points, the Android minimum (the web app's `button.btn` is 44).
pub const TOUCH: f32 = 48.0;
/// A phone is the mobile layout until its short side reaches this size, in points.
pub const TABLET_SHORT_SIDE: f32 = 600.0;

pub const H1: TextStyle = TextStyle::new(20.0, 700.0);
pub const H2: TextStyle = TextStyle::new(15.0, 700.0);
pub const BODY: TextStyle = TextStyle::new(14.0, 500.0);
pub const SMALL: TextStyle = TextStyle::new(12.0, 500.0);
/// The small upper-case section label of the web sidebar (`.side h2`).
pub const SECTION: TextStyle = TextStyle::new(11.0, 700.0).tracking(1.2);
/// The brand name in the sidebar header: bold, upper case, tracked.
pub const BRAND: TextStyle = TextStyle::new(15.0, 700.0).tracking(2.2);
pub const NAV: TextStyle = TextStyle::new(11.0, 600.0);
/// Text of a desktop control and a table cell (`13px` in the web app).
pub const CELL: TextStyle = TextStyle::new(13.0, 500.0);
pub const CELL_BOLD: TextStyle = TextStyle::new(13.0, 700.0);
/// The sticky column header of the file table: 11 px upper case.
pub const COLUMN: TextStyle = TextStyle::new(11.0, 700.0).tracking(1.1);

/// Relative luminance of a colour held in linear light.
#[cfg(test)]
fn luminance(c: Color) -> f32 {
    0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b
}

/// WCAG contrast ratio of `fg` on an opaque `bg`.
#[cfg(test)]
fn contrast(fg: Color, bg: Color) -> f32 {
    let (a, b) = (luminance(fg), luminance(bg));
    let (hi, lo) = if a > b { (a, b) } else { (b, a) };
    (hi + 0.05) / (lo + 0.05)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dark_muted_text_passes_wcag_aa_on_every_dark_surface() {
        let p = palette(true);
        for (name, bg) in [
            ("bg", p.bg),
            ("surface", p.surface),
            ("surface2", p.surface2),
        ] {
            let ratio = contrast(p.muted, bg);
            assert!(ratio >= 4.5, "muted on {name} is {ratio:.2}:1");
        }
    }

    #[test]
    fn light_muted_and_accent_text_pass_wcag_aa_on_every_light_surface() {
        let p = palette(false);
        for (name, bg) in [
            ("bg", p.bg),
            ("surface", p.surface),
            ("surface2", p.surface2),
        ] {
            let muted_ratio = contrast(p.muted, bg);
            assert!(
                muted_ratio >= 4.5,
                "light muted on {name} is {muted_ratio:.2}:1"
            );
            let accent_ratio = contrast(p.accent_text, bg);
            assert!(
                accent_ratio >= 4.5,
                "light accent_text on {name} is {accent_ratio:.2}:1"
            );
        }
    }

    #[test]
    fn a_macos_window_keeps_28_points_free_for_the_system_buttons() {
        assert!(titlebar_inset(0.0, true) >= 28.0);
        assert!(titlebar_inset(10.0, true) >= 28.0);
        assert_eq!(titlebar_inset(40.0, true), 40.0);
        assert_eq!(titlebar_inset(0.0, false), 0.0);
    }

    #[test]
    fn the_panel_bar_is_two_rows() {
        assert_eq!(BAR_H, BAR_ROW_H * 2.0);
        const { assert!(TOOL_H <= 36.0 && HEADER_BTN_H <= 40.0 && ROW_H == 38.0) };
    }

    #[test]
    fn touch_targets_reach_48_points() {
        const { assert!(TOUCH >= 48.0) };
    }

    #[test]
    fn dark_palette_matches_the_web_tokens() {
        let p = palette(true);
        assert_eq!(p.bg.hex(), "#0c0c0eff");
        assert_eq!(p.surface.hex(), "#151518ff");
        assert_eq!(p.surface2.hex(), "#1e1e22ff");
        assert_eq!(p.accent.hex(), "#4f8cffff");
        assert_eq!(p.accent_fill.hex(), "#2563ebff");
    }

    #[test]
    fn light_palette_matches_the_web_tokens() {
        let p = palette(false);
        assert_eq!(p.bg.hex(), "#e9ebefff");
        assert_eq!(p.surface.hex(), "#ffffffff");
        assert_eq!(p.accent_text.hex(), "#1d3f9eff");
    }
}
