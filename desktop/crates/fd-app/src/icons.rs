//! Vector icons, drawn by Rune from inline SVG in the element's colour.
//!
//! All icons sit on a 24 point grid with a 2 point round stroke, as the icon set of the web
//! app does. The FileDeck mark is `web/public/logo-mark.svg`.

use rune::{Color, El, Icon, icon};

macro_rules! glyph {
    ($name:ident, $label:literal, $body:literal) => {
        pub static $name: Icon = Icon {
            name: $label,
            view: 24.0,
            body: concat!(
                r#"<g fill="none" stroke="currentColor" stroke-width="2" "#,
                r#"stroke-linecap="round" stroke-linejoin="round">"#,
                $body,
                "</g>"
            ),
        };
    };
}

glyph!(
    MARK,
    "filedeck",
    r#"<path d="M8 3h8M5.5 6.5h13"/><path d="M3 19v-8a1 1 0 0 1 1-1h4a1 1 0 0 1 .7.3L10.5 12H20a1 1 0 0 1 1 1v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>"#
);
glyph!(
    SUN,
    "sun",
    r#"<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/>"#
);
glyph!(
    DOWNLOAD,
    "download",
    r#"<path d="M12 3v12M7 10l5 5 5-5M5 21h14"/>"#
);
glyph!(
    MOON,
    "moon",
    r#"<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>"#
);
glyph!(
    DEVICES,
    "devices",
    r#"<rect width="20" height="14" x="2" y="3" rx="2"/><path d="M8 21h8M12 17v4"/>"#
);
glyph!(
    FOLDER,
    "folder",
    r#"<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.7-.9L9.6 3.9A2 2 0 0 0 7.9 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>"#
);
glyph!(
    FILE,
    "file",
    r#"<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/>"#
);
glyph!(
    SIZES,
    "sizes",
    r#"<path d="M3 3v16a2 2 0 0 0 2 2h16"/><path d="M18 17V9M13 17V5M8 17v-3"/>"#
);
glyph!(
    DISK,
    "disk",
    r#"<path d="M22 12H2"/><path d="M5.5 5.1 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.5-6.9A2 2 0 0 0 16.8 4H7.2a2 2 0 0 0-1.7 1.1z"/><path d="M6 16h.01M10 16h.01"/>"#
);
glyph!(
    TRASH,
    "cleanup",
    r#"<path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/><path d="M10 11v6M14 11v6"/>"#
);
glyph!(
    SETTINGS,
    "settings",
    r#"<path d="M21 4h-7M10 4H3M21 12h-9M8 12H3M21 20h-5M12 20H3M14 2v4M8 10v4M16 18v4"/>"#
);
glyph!(
    REFRESH,
    "refresh",
    r#"<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/>"#
);
glyph!(UP, "up", r#"<path d="m5 12 7-7 7 7"/><path d="M12 19V5"/>"#);
glyph!(PLUS, "add", r#"<path d="M5 12h14M12 5v14"/>"#);
glyph!(
    SERVER,
    "server",
    r#"<rect width="20" height="8" x="2" y="2" rx="2"/><rect width="20" height="8" x="2" y="14" rx="2"/><path d="M6 6h.01M6 18h.01"/>"#
);
glyph!(
    PHONE,
    "phone",
    r#"<rect width="14" height="20" x="5" y="2" rx="2"/><path d="M12 18h.01"/>"#
);
glyph!(
    LAPTOP,
    "laptop",
    r#"<path d="M20 16V7a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v9m16 0H4m16 0 1.3 2.5a1 1 0 0 1-.9 1.5H3.6a1 1 0 0 1-.9-1.5L4 16"/>"#
);
glyph!(
    CHECK_BOX,
    "selected",
    r#"<rect width="18" height="18" x="3" y="3" rx="2"/><path d="m9 12 2 2 4-4"/>"#
);
glyph!(
    EMPTY_BOX,
    "not selected",
    r#"<rect width="18" height="18" x="3" y="3" rx="2"/>"#
);
glyph!(
    EXTERNAL,
    "open in a window",
    r#"<path d="M15 3h6v6M10 14 21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>"#
);
glyph!(MENU, "menu", r#"<path d="M4 6h16M4 12h16M4 18h16"/>"#);
glyph!(
    SPLIT,
    "split",
    r#"<rect width="18" height="18" x="3" y="3" rx="2"/><path d="M12 3v18"/>"#
);
glyph!(CLOSE, "close", r#"<path d="M18 6 6 18M6 6l12 12"/>"#);

/// One icon, `size` points square, in `color`.
pub fn glyph(i: &'static Icon, size: f32, color: Color) -> El {
    icon(i, size).color(color)
}
