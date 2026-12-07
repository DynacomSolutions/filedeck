//! The Storage view of the web app, drawn natively: the slices of the sunburst, their rings and
//! colours. It follows `web/src/storageSunburst.ts` and `web/src/storagePalette.ts`; a test in
//! `storage_tests.rs` reads those files and checks the constants here.

use fd_client::groups::{IoPressure, StorageDrive, StorageGroup, StorageNode};
use rune::{Color, Shape};

pub const MODES: [Mode; 3] = [Mode::Size, Mode::Read, Mode::Write];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Mode {
    #[default]
    Size,
    Read,
    Write,
}

impl Mode {
    pub fn label(self) -> &'static str {
        match self {
            Mode::Size => "Size",
            Mode::Read => "Read",
            Mode::Write => "Write",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Level {
    Node,
    Drive,
    Group,
}

/// The radius of the drawing, in the units of the web viewBox.
pub const RADIUS: f32 = 190.0;
/// Where each ring starts and ends, as shares of [`RADIUS`] (web `storageRings`).
pub const NODE_RING: [f32; 2] = [0.5, 0.66];
pub const DRIVE_RING: [f32; 2] = [0.66, 0.83];
pub const GROUP_RING: [f32; 2] = [0.83, 1.0];
/// The gap between rings, in the same units (web `RING_GAP`: 2 of 96).
pub const RING_GAP: f32 = 2.0 * RADIUS / 96.0;

/// The hues of the drives (web `LIGHT` and `DARK` of storagePalette.ts).
pub const LIGHT: [&str; 8] = [
    "#0072B2", "#E69F00", "#009E73", "#CC79A7", "#56B4E9", "#D55E00", "#6A51A3", "#8A6D3B",
];
pub const DARK: [&str; 8] = [
    "#56B4E9", "#F5B841", "#2FBF9B", "#E59BC4", "#8FD0F5", "#F07F3C", "#B39DDB", "#C9A66B",
];

/// A neutral grey for a slice with no sample (web `NEUTRAL`).
pub const NEUTRAL: [&str; 2] = ["#5f6b7a", "#8794a3"];
/// The surface that the pressure bands mix into (web `SURFACE`).
pub const SURFACE: [&str; 2] = ["#ffffff", "#151518"];

#[derive(Debug, Clone)]
pub struct Slice {
    pub id: String,
    pub label: String,
    pub description: String,
    pub level: Level,
    pub node: String,
    pub node_index: usize,
    pub colour_index: usize,
    pub sibling: usize,
    pub start: f32,
    pub end: f32,
    pub bytes: u64,
    pub parent: Option<String>,
    pub drive: Option<StorageDrive>,
    pub group: Option<StorageGroup>,
    pub io: Option<IoPressure>,
    /// The mean read and write of a node, the sum of its drives.
    pub node_io: [Option<f64>; 2],
}

fn node_bytes(n: &StorageNode) -> u64 {
    n.drives.iter().map(StorageDrive::group_bytes).sum()
}

/// The slices of the sunburst, node by node, drive by drive, group by group, and the total.
pub fn slices(nodes: &[StorageNode]) -> (u64, Vec<Slice>) {
    let total: u64 = nodes.iter().map(node_bytes).sum();
    let mut keys: Vec<String> = nodes
        .iter()
        .flat_map(|n| n.drives.iter().map(StorageDrive::label))
        .collect();
    keys.sort();
    keys.dedup();
    let span = |bytes: u64| {
        if total == 0 {
            0.0
        } else {
            bytes as f32 / total as f32 * std::f32::consts::TAU
        }
    };
    let mut angle = -std::f32::consts::FRAC_PI_2;
    let mut out = Vec::new();
    for (node_index, node) in nodes.iter().enumerate() {
        let node_id = format!("[\"{}\"]", node.node);
        let start = angle;
        let size = node_bytes(node);
        let sum = |pick: fn(&IoPressure) -> Option<f64>| {
            let means: Vec<f64> = node
                .drives
                .iter()
                .filter_map(|d| d.io.as_ref().and_then(pick))
                .collect();
            (!means.is_empty()).then(|| means.iter().sum())
        };
        out.push(Slice {
            id: node_id.clone(),
            label: node.node.clone(),
            description: node.node.clone(),
            level: Level::Node,
            node: node.node.clone(),
            node_index,
            colour_index: 0,
            sibling: node_index,
            start,
            end: start + span(size),
            bytes: size,
            parent: None,
            drive: None,
            group: None,
            io: None,
            node_io: [
                sum(|io| io.read.as_ref().map(|s| s.mean)),
                sum(|io| io.write.as_ref().map(|s| s.mean)),
            ],
        });
        for (drive_index, drive) in node.drives.iter().enumerate() {
            let drive_id = format!("[\"{}\",\"{}\"]", node.node, drive.id);
            let drive_start = angle;
            let bytes = drive.group_bytes();
            let label = drive.label();
            let hue = keys.iter().position(|k| *k == label).unwrap_or(0);
            out.push(Slice {
                id: drive_id.clone(),
                label: label.clone(),
                description: format!("{} / {label}", node.node),
                level: Level::Drive,
                node: node.node.clone(),
                node_index,
                colour_index: hue,
                sibling: drive_index,
                start: drive_start,
                end: drive_start + span(bytes),
                bytes,
                parent: Some(node_id.clone()),
                drive: Some(drive.clone()),
                group: None,
                io: drive.io.clone(),
                node_io: [None, None],
            });
            for (group_index, group) in drive.groups.iter().enumerate() {
                let end = angle + span(group.bytes);
                out.push(Slice {
                    id: format!(
                        "[\"{}\",\"{}\",\"{}\",{}]",
                        node.node, drive.id, group.name, group.unattributed
                    ),
                    label: group.name.clone(),
                    description: format!("{} / {label} / {}", node.node, group.name),
                    level: Level::Group,
                    node: node.node.clone(),
                    node_index,
                    colour_index: hue,
                    sibling: group_index,
                    start: angle,
                    end,
                    bytes: group.bytes,
                    parent: Some(drive_id.clone()),
                    drive: None,
                    group: Some(group.clone()),
                    io: group.io.clone(),
                    node_io: [None, None],
                });
                angle = end;
            }
        }
    }
    (total, out)
}

/// The value of a slice in a mode: its bytes, or the mean read or write.
pub fn value(slice: &Slice, mode: Mode) -> Option<f64> {
    let (pick, at): (fn(&IoPressure) -> Option<f64>, usize) = match mode {
        Mode::Size => return Some(slice.bytes as f64),
        Mode::Read => (|io| io.read.as_ref().map(|s| s.mean), 0),
        Mode::Write => (|io| io.write.as_ref().map(|s| s.mean), 1),
    };
    slice.node_io[at].or_else(|| slice.io.as_ref().and_then(pick))
}

/// The largest value of each ring in a mode (web `ringMaximums`).
pub fn ring_maximums(marked: &[&Slice], mode: Mode) -> [Option<f64>; 3] {
    let mut out = [None, None, None];
    for s in marked {
        if s.bytes == 0 || s.group.as_ref().is_some_and(|g| g.unattributed) {
            continue;
        }
        if let Some(v) = value(s, mode) {
            let i = ring_index(s.level);
            out[i] = Some(out[i].map_or(v, |m: f64| m.max(v)));
        }
    }
    out
}

pub fn ring_index(level: Level) -> usize {
    match level {
        Level::Node => 0,
        Level::Drive => 1,
        Level::Group => 2,
    }
}

pub fn ring(level: Level) -> [f32; 2] {
    match level {
        Level::Node => [
            RADIUS * NODE_RING[0],
            RADIUS * NODE_RING[1] - RING_GAP / 2.0,
        ],
        Level::Drive => [
            RADIUS * DRIVE_RING[0] + RING_GAP / 2.0,
            RADIUS * DRIVE_RING[1] - RING_GAP / 2.0,
        ],
        Level::Group => [RADIUS * GROUP_RING[0] + RING_GAP / 2.0, RADIUS],
    }
}

// ---- colours -------------------------------------------------------------------------------

pub fn parse_hex(hex: &str) -> [u8; 3] {
    let n = u32::from_str_radix(hex.trim_start_matches('#'), 16).unwrap_or(0);
    [(n >> 16) as u8, (n >> 8) as u8, n as u8]
}

/// `amount` percent of `towards` mixed into `hex` (web `mix`).
pub fn mix(hex: &str, towards: &str, amount: f32) -> [u8; 3] {
    let (a, b) = (parse_hex(hex), parse_hex(towards));
    let m = |i: usize| {
        (f32::from(a[i]) + (f32::from(b[i]) - f32::from(a[i])) * amount / 100.0)
            .round()
            .clamp(0.0, 255.0) as u8
    };
    [m(0), m(1), m(2)]
}

fn hex_of(c: [u8; 3]) -> String {
    format!("#{:02x}{:02x}{:02x}", c[0], c[1], c[2])
}

fn hsl(h: f32, s: f32, l: f32) -> [u8; 3] {
    let k = |n: f32| (n + h / 30.0) % 12.0;
    let a = s * l.min(1.0 - l);
    let f = |n: f32| l - a * (-1.0_f32).max((k(n) - 3.0).min((9.0 - k(n)).min(1.0)));
    [
        (f(0.0) * 255.0).round() as u8,
        (f(8.0) * 255.0).round() as u8,
        (f(4.0) * 255.0).round() as u8,
    ]
}

/// The hue of the n-th key (web `nodeColour`).
pub fn node_colour(index: usize, dark: bool) -> String {
    let base = if dark { &DARK } else { &LIGHT };
    if let Some(c) = base.get(index) {
        return (*c).to_owned();
    }
    let n = index - base.len();
    let hue = (n as f32 * 137.508 + 20.0) % 360.0;
    let lightness = if dark {
        [66.0, 78.0, 56.0]
    } else {
        [42.0, 56.0, 34.0]
    }[n % 3];
    hex_of(hsl(hue, 0.62, lightness / 100.0))
}

/// A shade of a hue for the n-th child (web `childShade`).
pub fn child_shade(base: &str, index: usize, dark: bool) -> String {
    let amount = [0.0, 14.0, 26.0][index % 3];
    if amount == 0.0 {
        base.to_owned()
    } else {
        hex_of(mix(base, if dark { "#ffffff" } else { "#000000" }, amount))
    }
}

/// The pressure band colour (web `pressureColour`).
pub fn pressure_colour(hue: &str, band: usize, dark: bool) -> String {
    let surface = SURFACE[usize::from(dark)];
    hex_of(mix(surface, hue, [35.0, 55.0, 78.0, 100.0][band.min(3)]))
}

/// The tone of a node arc: two tones in turn (web `nodeTone`).
pub fn node_tone(index: usize, dark: bool) -> f32 {
    if index.is_multiple_of(2) {
        0.42
    } else if dark {
        0.34
    } else {
        0.54
    }
}

/// How a slice is painted.
#[derive(Debug, Clone, PartialEq)]
pub enum Paint {
    Tone(f32),
    Fill(String),
    Hatch,
    Stripes,
}

pub fn paint(slice: &Slice, mode: Mode, maximums: &[Option<f64>; 3], dark: bool) -> Paint {
    if slice.level == Level::Node {
        return Paint::Tone(node_tone(slice.node_index, dark));
    }
    if slice.group.as_ref().is_some_and(|g| g.restricted)
        || slice.drive.as_ref().is_some_and(|d| d.restricted)
    {
        return Paint::Stripes;
    }
    if slice.group.as_ref().is_some_and(|g| g.unattributed) {
        return Paint::Hatch;
    }
    let base = node_colour(slice.colour_index, dark);
    if mode == Mode::Size {
        return Paint::Fill(if slice.level == Level::Drive {
            base
        } else {
            child_shade(&base, slice.sibling, dark)
        });
    }
    match band(slice, mode, maximums) {
        None => Paint::Hatch,
        Some(b) => Paint::Fill(pressure_colour(&base, b, dark)),
    }
}

pub fn band(slice: &Slice, mode: Mode, maximums: &[Option<f64>; 3]) -> Option<usize> {
    let v = value(slice, mode)?;
    let max = maximums[ring_index(slice.level)].unwrap_or(0.0);
    Some(if max > 0.0 {
        ((v / max * 4.0).floor() as usize).min(3)
    } else {
        0
    })
}

pub fn color_of(hex: &str, alpha: f32) -> Color {
    let c = parse_hex(hex);
    crate::theme::rgba(c[0], c[1], c[2], alpha)
}

// ---- drawing -------------------------------------------------------------------------------

/// The outline of an arc of a ring as a polygon, in points. The centre is at `(c, c)`.
pub fn sector(slice: &Slice, scale: f32, centre: f32) -> Option<Vec<[f32; 2]>> {
    let [inner, outer] = ring(slice.level);
    let (start, end) = (
        slice.start,
        slice.end.min(slice.start + std::f32::consts::TAU - 1e-3),
    );
    if end - start <= 0.0 {
        return None;
    }
    let steps = (((end - start) / 0.04).ceil() as usize).clamp(2, 160);
    let at = |r: f32, a: f32| [centre + r * scale * a.cos(), centre + r * scale * a.sin()];
    let mut pts: Vec<[f32; 2]> = (0..=steps)
        .map(|i| at(outer, start + (end - start) * i as f32 / steps as f32))
        .collect();
    pts.extend(
        (0..=steps)
            .rev()
            .map(|i| at(inner, start + (end - start) * i as f32 / steps as f32)),
    );
    Some(pts)
}

/// The whole sunburst as one shape, `size` points square. `selected` and `hover` pick the
/// slices that stay bright, as the web `related` rule does.
pub fn wheel(
    slices: &[Slice],
    mode: Mode,
    dark: bool,
    text: Color,
    page: Color,
    dim: &dyn Fn(&Slice) -> bool,
    size: f32,
) -> Shape {
    let scale = size / (2.0 * RADIUS);
    let centre = size / 2.0;
    let marked: Vec<&Slice> = slices.iter().filter(|s| s.bytes > 0).collect();
    let maximums = ring_maximums(&marked, mode);
    let mut shape = Shape::new();
    for s in &marked {
        let Some(pts) = sector(s, scale, centre) else {
            continue;
        };
        let alpha = if dim(s) { 0.4 } else { 1.0 };
        let color = match paint(s, mode, &maximums, dark) {
            Paint::Tone(t) => Color {
                a: t * alpha,
                ..text
            },
            Paint::Fill(hex) => color_of(&hex, alpha),
            Paint::Hatch => color_of(NEUTRAL[usize::from(dark)], 0.25 * alpha),
            Paint::Stripes => color_of(NEUTRAL[usize::from(dark)], 0.45 * alpha),
        };
        shape = shape.fill(pts.clone(), color);
        // the stroke in the colour of the page separates the arcs
        shape = shape.stroke_with(
            pts,
            true,
            0.75 * RADIUS / 96.0 * scale,
            rune::shape::LineCap::Round,
            page,
        );
    }
    shape
}

pub fn percent(share: f64) -> String {
    let p = share * 100.0;
    if p > 0.0 && p < 0.1 {
        "<0.1%".to_owned()
    } else if p < 10.0 {
        format!("{p:.1}%")
    } else {
        format!("{p:.0}%")
    }
}
