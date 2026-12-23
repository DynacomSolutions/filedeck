//! State and background loaders for the preview and properties side panel.

use std::io::Cursor;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use fd_client::{
    ClientError, EntryProps, FileRead, GitInfo, PermsChange, PermsResult, SizeJobView,
};
use image::{ImageDecoder, ImageFormat, ImageReader, Limits};
use rune::{Pixels, TextEdit};

use crate::worker::{Job, Ticket};
use crate::workspace::TabId;

use super::{AppState, Pane, ViewData};

/// Maximum text bytes fetched for inline preview (matches web `bytes=0-262143`).
pub const PREVIEW_TEXT_MAX_BYTES: usize = 262_144;
/// Maximum image bytes fetched for inline image preview.
pub const PREVIEW_IMAGE_MAX_BYTES: usize = 8 * 1024 * 1024;
/// Maximum bytes formatted in the hex dump view.
pub const HEX_DUMP_MAX_BYTES: usize = 4_096;
/// Poll cadence for a running remote folder size job (matches web 400 ms).
const SIZE_JOB_POLL_INTERVAL: Duration = Duration::from_millis(400);
/// Maximum retries on transient poll errors before failing the size job UI.
const MAX_SIZE_JOB_POLL_RETRIES: u8 = 3;
/// Image preview decode caps matching `share_qr.rs` to prevent multi-GB OOMs.
const MAX_PREVIEW_IMAGE_EDGE: u32 = 4096;
const MAX_PREVIEW_IMAGE_PIXELS: u64 = 12_600_000;
const MAX_PREVIEW_DECODER_ALLOC: u64 = 128 * 1024 * 1024;
/// Maximum edge in pixels uploaded to the UI texture for inline image preview.
const MAX_PREVIEW_DISPLAY_EDGE: u32 = 1280;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum PropsTab {
    #[default]
    Details,
    Git,
    Permissions,
}

#[derive(Default)]
pub enum LoadState<T> {
    #[default]
    Idle,
    Loading,
    Ready(T),
    Error(String),
}

pub struct DecodedImage {
    pub rgba: Vec<u8>,
    pub width: u32,
    pub height: u32,
    pub orig_width: u32,
    pub orig_height: u32,
}

pub enum DecodedPreviewBody {
    Text(String),
    Image(DecodedImage),
    ImageTooLarge(String),
    Binary,
}

/// Worker-decoded preview payload so heavy image decoding and hex formatting happen off the UI thread.
pub struct DecodedPreview {
    pub bytes: Vec<u8>,
    pub body: DecodedPreviewBody,
    pub hex_dump: String,
    pub truncated: bool,
    pub total_size: u64,
    pub hex_mode: bool,
}

impl DecodedPreview {
    pub fn decode(name: &str, read: FileRead) -> Self {
        let body = if is_image_name(name) && !read.truncated {
            match decode_image_bounded(&read.bytes) {
                Ok(image) => DecodedPreviewBody::Image(image),
                Err(ImageDecodeFailure::TooLarge(msg)) => DecodedPreviewBody::ImageTooLarge(msg),
                Err(ImageDecodeFailure::Invalid) => {
                    if looks_like_text(&read.bytes, read.truncated) {
                        DecodedPreviewBody::Text(String::from_utf8_lossy(&read.bytes).into_owned())
                    } else {
                        DecodedPreviewBody::Binary
                    }
                }
            }
        } else if looks_like_text(&read.bytes, read.truncated) {
            DecodedPreviewBody::Text(String::from_utf8_lossy(&read.bytes).into_owned())
        } else {
            DecodedPreviewBody::Binary
        };
        let hex_mode = matches!(body, DecodedPreviewBody::Binary) && !read.bytes.is_empty();
        let hex_dump = format_hex_dump(&read.bytes);
        Self {
            bytes: read.bytes,
            body,
            hex_dump,
            truncated: read.truncated,
            total_size: read.total_size,
            hex_mode,
        }
    }

    pub fn into_content(self) -> PreviewContent {
        let body = match self.body {
            DecodedPreviewBody::Text(text) => PreviewBody::Text(text),
            DecodedPreviewBody::Image(img) => {
                let pixels = Pixels::new();
                pixels.set(img.width, img.height, img.rgba);
                PreviewBody::Image(PreviewImage {
                    pixels,
                    width: img.orig_width,
                    height: img.orig_height,
                })
            }
            DecodedPreviewBody::ImageTooLarge(msg) => PreviewBody::ImageTooLarge(msg),
            DecodedPreviewBody::Binary => PreviewBody::Binary,
        };
        PreviewContent {
            bytes: self.bytes,
            body,
            hex_dump: self.hex_dump,
            truncated: self.truncated,
            total_size: self.total_size,
            hex_mode: self.hex_mode,
        }
    }
}

pub struct PreviewImage {
    pub pixels: Pixels,
    pub width: u32,
    pub height: u32,
}

pub enum PreviewBody {
    Text(String),
    Image(PreviewImage),
    ImageTooLarge(String),
    Binary,
}

pub struct PreviewContent {
    pub bytes: Vec<u8>,
    pub body: PreviewBody,
    pub hex_dump: String,
    pub truncated: bool,
    pub total_size: u64,
    pub hex_mode: bool,
}

impl PreviewContent {
    pub fn decode(name: &str, read: FileRead) -> Self {
        DecodedPreview::decode(name, read).into_content()
    }

    pub fn hex_dump(&self) -> &str {
        &self.hex_dump
    }
}

pub fn is_image_name(name: &str) -> bool {
    let ext = name
        .rsplit('.')
        .next()
        .filter(|_| name.contains('.'))
        .map(str::to_ascii_lowercase);
    matches!(ext.as_deref(), Some("png" | "jpg" | "jpeg" | "webp"))
}

enum ImageDecodeFailure {
    Invalid,
    TooLarge(String),
}

fn decode_image_bounded(bytes: &[u8]) -> Result<DecodedImage, ImageDecodeFailure> {
    let format = image::guess_format(bytes).map_err(|_| ImageDecodeFailure::Invalid)?;
    if !matches!(
        format,
        ImageFormat::Png | ImageFormat::Jpeg | ImageFormat::WebP
    ) {
        return Err(ImageDecodeFailure::Invalid);
    }
    let (orig_width, orig_height) = ImageReader::with_format(Cursor::new(bytes), format)
        .into_dimensions()
        .map_err(|e| match e {
            image::ImageError::Limits(_) => ImageDecodeFailure::TooLarge(
                "Image requires too much memory to decode for inline preview.".to_owned(),
            ),
            _ => ImageDecodeFailure::Invalid,
        })?;
    if orig_width == 0 || orig_height == 0 {
        return Err(ImageDecodeFailure::Invalid);
    }
    if orig_width.max(orig_height) > MAX_PREVIEW_IMAGE_EDGE
        || u64::from(orig_width) * u64::from(orig_height) > MAX_PREVIEW_IMAGE_PIXELS
    {
        return Err(ImageDecodeFailure::TooLarge(format!(
            "Image is too large to preview ({orig_width} × {orig_height} px; max {MAX_PREVIEW_IMAGE_EDGE} px per side)."
        )));
    }
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_PREVIEW_IMAGE_EDGE);
    limits.max_image_height = Some(MAX_PREVIEW_IMAGE_EDGE);
    limits.max_alloc = Some(MAX_PREVIEW_DECODER_ALLOC);
    let mut reader = ImageReader::with_format(Cursor::new(bytes), format);
    reader.limits(limits.clone());
    let mut decoder = reader.into_decoder().map_err(|e| match e {
        image::ImageError::Limits(_) => ImageDecodeFailure::TooLarge(
            "Image requires too much memory to decode for inline preview.".to_owned(),
        ),
        _ => ImageDecodeFailure::Invalid,
    })?;
    limits.reserve(decoder.total_bytes()).map_err(|_| {
        ImageDecodeFailure::TooLarge(
            "Image requires too much memory to decode for inline preview.".to_owned(),
        )
    })?;
    decoder
        .set_limits(limits)
        .map_err(|_| ImageDecodeFailure::Invalid)?;
    let img = image::DynamicImage::from_decoder(decoder).map_err(|e| match e {
        image::ImageError::Limits(_) => ImageDecodeFailure::TooLarge(
            "Image requires too much memory to decode for inline preview.".to_owned(),
        ),
        _ => ImageDecodeFailure::Invalid,
    })?;
    let scaled = if img.width().max(img.height()) > MAX_PREVIEW_DISPLAY_EDGE {
        img.thumbnail(MAX_PREVIEW_DISPLAY_EDGE, MAX_PREVIEW_DISPLAY_EDGE)
    } else {
        img
    };
    let rgba = scaled.into_rgba8();
    let (width, height) = rgba.dimensions();
    if width == 0 || height == 0 {
        return Err(ImageDecodeFailure::Invalid);
    }
    Ok(DecodedImage {
        rgba: rgba.into_raw(),
        width,
        height,
        orig_width,
        orig_height,
    })
}

/// Heuristic matching web `looksLikeText`: rejects NUL bytes, invalid UTF-8, and binary control ratios.
pub fn looks_like_text(bytes: &[u8], truncated: bool) -> bool {
    if bytes.is_empty() {
        return true;
    }
    let sample = &bytes[..bytes.len().min(8192)];
    if sample.contains(&0) {
        return false;
    }
    let sliced = truncated || bytes.len() > sample.len();
    let text_slice = if sliced {
        // Ignore an incomplete trailing UTF-8 sequence when sliced mid-character.
        let mut end = sample.len();
        while end > 0 && end + 4 > sample.len() && std::str::from_utf8(&sample[..end]).is_err() {
            end -= 1;
        }
        &sample[..end]
    } else {
        sample
    };
    if std::str::from_utf8(text_slice).is_err() {
        return false;
    }
    let control = text_slice
        .iter()
        .filter(|&&b| b < 0x20 && !matches!(b, b'\t' | b'\n' | b'\r' | 0x0c))
        .count();
    control * 100 <= text_slice.len().max(1) * 5
}

/// Formats bytes as an offset + hex + ASCII table (up to `HEX_DUMP_MAX_BYTES`).
pub fn format_hex_dump(bytes: &[u8]) -> String {
    let shown = &bytes[..bytes.len().min(HEX_DUMP_MAX_BYTES)];
    let mut out = String::new();
    for (row_idx, chunk) in shown.chunks(16).enumerate() {
        let offset = row_idx * 16;
        out.push_str(&format!("{offset:08x}  "));
        for i in 0..16 {
            if let Some(byte) = chunk.get(i) {
                out.push_str(&format!("{byte:02x} "));
            } else {
                out.push_str("   ");
            }
            if i == 7 {
                out.push(' ');
            }
        }
        out.push_str(" |");
        for &byte in chunk {
            let ch = if (0x20..=0x7e).contains(&byte) {
                byte as char
            } else {
                '.'
            };
            out.push(ch);
        }
        out.push('|');
        if offset + 16 < shown.len() {
            out.push('\n');
        }
    }
    out
}

/// Per-tab loaded data for the Preview and Properties side panel.
pub struct SidePanelData {
    pub target_path: Option<String>,
    pub target_node: Option<String>,
    pub target_generation: u64,
    pub target_is_dir: bool,
    pub preview: LoadState<PreviewContent>,
    pub props: LoadState<EntryProps>,
    pub git: LoadState<GitInfo>,
    pub props_tab: PropsTab,
    pub perm_mode: u32,
    pub perm_octal: TextEdit,
    pub perm_owner: TextEdit,
    pub perm_group: TextEdit,
    pub perm_recursive: bool,
    pub perm_busy: bool,
    pub perm_error: Option<String>,
    pub perm_status: Option<String>,
    pub size_job: Option<SizeJobView>,
    pub size_job_starting: bool,
    pub size_job_cancel_requested: bool,
    pub size_job_poll_in_flight: bool,
    pub size_job_poll_failures: u8,
    pub size_job_error: Option<String>,
    pub size_job_cancel: Option<Arc<AtomicBool>>,
    pub size_job_poll_at: Option<Instant>,
}

impl Default for SidePanelData {
    fn default() -> Self {
        Self {
            target_path: None,
            target_node: None,
            target_generation: 0,
            target_is_dir: false,
            preview: LoadState::Idle,
            props: LoadState::Idle,
            git: LoadState::Idle,
            props_tab: PropsTab::Details,
            perm_mode: 0,
            perm_octal: TextEdit::new(""),
            perm_owner: TextEdit::new(""),
            perm_group: TextEdit::new(""),
            perm_recursive: false,
            perm_busy: false,
            perm_error: None,
            perm_status: None,
            size_job: None,
            size_job_starting: false,
            size_job_cancel_requested: false,
            size_job_poll_in_flight: false,
            size_job_poll_failures: 0,
            size_job_error: None,
            size_job_cancel: None,
            size_job_poll_at: None,
        }
    }
}

impl SidePanelData {
    pub fn cancel_local_size(&mut self) {
        if let Some(flag) = self.size_job_cancel.take() {
            flag.store(true, Ordering::SeqCst);
            self.size_job_starting = false;
            self.size_job_poll_at = None;
            self.size_job_poll_in_flight = false;
            if let Some(job) = self.size_job.as_mut()
                && job.is_live()
            {
                job.state = "canceled".to_owned();
            }
        }
    }

    pub fn reset_for(
        &mut self,
        path: Option<String>,
        is_dir: bool,
        node: Option<String>,
        generation: u64,
    ) {
        self.cancel_local_size();
        self.target_path = path;
        self.target_node = node;
        self.target_generation = generation;
        self.target_is_dir = is_dir;
        self.preview = LoadState::Idle;
        self.props = LoadState::Idle;
        self.git = LoadState::Idle;
        self.perm_recursive = false;
        self.perm_busy = false;
        self.perm_error = None;
        self.perm_status = None;
        self.size_job = None;
        self.size_job_starting = false;
        self.size_job_cancel_requested = false;
        self.size_job_poll_in_flight = false;
        self.size_job_poll_failures = 0;
        self.size_job_error = None;
        self.size_job_poll_at = None;
    }

    pub fn sync_perm_inputs(&mut self, props: &EntryProps) {
        self.perm_mode = props.mode & 0o7777;
        self.perm_octal = TextEdit::new(EntryProps::octal_mode(props.mode));
        self.perm_owner =
            TextEdit::new(props.owner.clone().unwrap_or_else(|| props.uid.to_string()));
        self.perm_group =
            TextEdit::new(props.group.clone().unwrap_or_else(|| props.gid.to_string()));
    }
}

impl ViewData {
    /// Target `(path, is_dir)` currently displayed in the side panel, if any.
    pub(crate) fn side_panel_target(&self) -> Option<(String, bool)> {
        let mode = self.visible_pane();
        match mode {
            Pane::None => None,
            Pane::Preview => self
                .active_entry()
                .filter(|e| !e.is_dir)
                .map(|e| (e.path.clone(), false)),
            Pane::Properties => match self.active_entry() {
                Some(e) => Some((e.path.clone(), e.is_dir)),
                None => Some((self.current_path.clone(), true)),
            },
        }
    }
}

impl AppState {
    /// Ensures the focused tab's side panel has requested preview, props, git and size jobs.
    pub fn sync_side_panel(&mut self) {
        let tab = self.cur_id();
        self.sync_side_panel_tab(tab);
    }

    pub(crate) fn sync_side_panel_tab(&mut self, tab: TabId) {
        let Some(v) = self.views.get(&tab) else {
            return;
        };
        let mode = v.visible_pane();
        let target = v.side_panel_target();
        let Some((path, is_dir)) = target else {
            if let Some(view) = self.views.get_mut(&tab)
                && view.side_data.target_path.is_some()
            {
                let generation = view.generation;
                view.side_data.reset_for(None, false, None, generation);
            }
            return;
        };
        let Some(backend) = v.backend.clone() else {
            return;
        };
        let Some(node) = v.selected_node.clone() else {
            return;
        };
        let generation = v.generation;
        let view_as = self.is_source_view_as(&v.source);
        let same_target = v.side_data.target_path.as_deref() == Some(path.as_str())
            && v.side_data.target_node.as_deref() == Some(node.as_str())
            && v.side_data.target_generation == generation
            && v.side_data.target_is_dir == is_dir;
        let need_preview = !is_dir
            && mode == Pane::Preview
            && (!same_target || matches!(v.side_data.preview, LoadState::Idle));

        if !same_target {
            let v = self.view_mut(tab);
            v.side_data
                .reset_for(Some(path.clone()), is_dir, Some(node.clone()), generation);
            v.side_data.props = LoadState::Loading;
            v.side_data.git = if view_as {
                LoadState::Idle
            } else {
                LoadState::Loading
            };
            let ticket = Ticket {
                generation,
                node: node.clone(),
                path: path.clone(),
            };
            self.send(
                tab,
                Job::EntryProps {
                    backend: backend.clone(),
                    ticket: ticket.clone(),
                },
            );
            if !view_as {
                self.send(
                    tab,
                    Job::GitInfo {
                        backend: backend.clone(),
                        ticket: ticket.clone(),
                    },
                );
                if is_dir && !backend.is_local() {
                    self.send(
                        tab,
                        Job::SizeJobRestore {
                            backend: backend.clone(),
                            ticket,
                        },
                    );
                }
            }
        }

        if need_preview {
            if view_as {
                self.view_mut(tab).side_data.preview = LoadState::Error(
                    "View-as is visibility only. File preview and downloads are disabled."
                        .to_owned(),
                );
                return;
            }
            let name = path.rsplit('/').next().unwrap_or(&path);
            let max_bytes = if is_image_name(name) {
                PREVIEW_IMAGE_MAX_BYTES
            } else {
                PREVIEW_TEXT_MAX_BYTES
            };
            self.view_mut(tab).side_data.preview = LoadState::Loading;
            self.send(
                tab,
                Job::PreviewRead {
                    backend,
                    ticket: Ticket {
                        generation,
                        node,
                        path,
                    },
                    max_bytes,
                },
            );
        }
    }

    pub fn set_props_tab(&mut self, tab: PropsTab) {
        self.vm().side_data.props_tab = tab;
    }

    pub fn toggle_preview_hex(&mut self) {
        if let LoadState::Ready(content) = &mut self.vm().side_data.preview {
            content.hex_mode = !content.hex_mode;
        }
    }

    pub fn toggle_perm_bit(&mut self, bit: u32) {
        if self.is_source_view_as(&self.cur().source) {
            return;
        }
        let sd = &mut self.vm().side_data;
        if sd.perm_busy {
            return;
        }
        sd.perm_mode = (sd.perm_mode ^ bit) & 0o7777;
        sd.perm_octal = TextEdit::new(EntryProps::octal_mode(sd.perm_mode));
        sd.perm_error = None;
    }

    pub fn toggle_perm_recursive(&mut self) {
        if self.is_source_view_as(&self.cur().source) {
            return;
        }
        let sd = &mut self.vm().side_data;
        if sd.perm_busy {
            return;
        }
        sd.perm_recursive = !sd.perm_recursive;
    }

    pub fn apply_perm_mode(&mut self) {
        if self.is_source_view_as(&self.cur().source) {
            return;
        }
        let tab = self.cur_id();
        let (backend, node, generation, path, octal_text, fallback_mode, recursive) = {
            let v = self.cur();
            let Some(backend) = v.backend.clone() else {
                return;
            };
            let Some(node) = v.selected_node.clone() else {
                return;
            };
            let Some(path) = v.side_data.target_path.clone() else {
                return;
            };
            // Refuse applying permissions if the side panel target no longer matches the active view.
            if v.side_data.target_node.as_deref() != Some(node.as_str())
                || v.side_data.target_generation != v.generation
                || v.side_panel_target()
                    .as_ref()
                    .is_some_and(|(cur_path, _)| cur_path != &path)
            {
                return;
            }
            if v.side_data.perm_busy {
                return;
            }
            let recursive =
                v.side_data.perm_recursive && v.side_data.target_is_dir && !backend.is_local();
            (
                backend,
                node,
                v.generation,
                path,
                v.side_data.perm_octal.text.trim().to_owned(),
                v.side_data.perm_mode,
                recursive,
            )
        };
        let mode = if octal_text.is_empty() {
            fallback_mode
        } else if (3..=4).contains(&octal_text.len())
            && octal_text.bytes().all(|b| (b'0'..=b'7').contains(&b))
        {
            u32::from_str_radix(&octal_text, 8).unwrap_or(fallback_mode)
        } else {
            self.view_mut(tab).side_data.perm_error =
                Some("Enter a 3 or 4 digit octal mode using digits 0 to 7.".to_owned());
            return;
        };
        let sd = &mut self.view_mut(tab).side_data;
        sd.perm_mode = mode & 0o7777;
        sd.perm_octal = TextEdit::new(EntryProps::octal_mode(mode));
        sd.perm_busy = true;
        sd.perm_error = None;
        sd.perm_status = None;
        self.send(
            tab,
            Job::SetPerms {
                backend,
                ticket: Ticket {
                    generation,
                    node,
                    path: path.clone(),
                },
                change: PermsChange {
                    path,
                    mode: Some(mode & 0o7777),
                    owner: None,
                    group: None,
                    recursive,
                    scope: None,
                },
            },
        );
    }

    pub fn apply_perm_owner_group(&mut self) {
        if self.is_source_view_as(&self.cur().source) {
            return;
        }
        let tab = self.cur_id();
        let (backend, node, generation, path, owner, group, recursive) = {
            let v = self.cur();
            let Some(backend) = v.backend.clone() else {
                return;
            };
            let Some(node) = v.selected_node.clone() else {
                return;
            };
            let Some(path) = v.side_data.target_path.clone() else {
                return;
            };
            if v.side_data.target_node.as_deref() != Some(node.as_str())
                || v.side_data.target_generation != v.generation
                || v.side_panel_target()
                    .as_ref()
                    .is_some_and(|(cur_path, _)| cur_path != &path)
            {
                return;
            }
            if v.side_data.perm_busy {
                return;
            }
            let owner = v.side_data.perm_owner.text.trim().to_owned();
            let group = v.side_data.perm_group.text.trim().to_owned();
            let recursive =
                v.side_data.perm_recursive && v.side_data.target_is_dir && !backend.is_local();
            (backend, node, v.generation, path, owner, group, recursive)
        };
        if owner.is_empty() && group.is_empty() {
            return;
        }
        let sd = &mut self.view_mut(tab).side_data;
        sd.perm_busy = true;
        sd.perm_error = None;
        sd.perm_status = None;
        self.send(
            tab,
            Job::SetPerms {
                backend,
                ticket: Ticket {
                    generation,
                    node,
                    path: path.clone(),
                },
                change: PermsChange {
                    path,
                    mode: None,
                    owner: (!owner.is_empty()).then_some(owner),
                    group: (!group.is_empty()).then_some(group),
                    recursive,
                    scope: None,
                },
            },
        );
    }

    /// Starts (or rescans) a folder size calculation for the current Properties folder.
    pub fn start_size_job(&mut self, fresh: bool) {
        if self.is_source_view_as(&self.cur().source) {
            return;
        }
        let tab = self.cur_id();
        let (backend, node, generation, path) = {
            let v = self.cur();
            let Some(backend) = v.backend.clone() else {
                return;
            };
            let Some(node) = v.selected_node.clone() else {
                return;
            };
            let Some((path, is_dir)) = v.side_panel_target() else {
                return;
            };
            if !is_dir {
                return;
            }
            (backend, node, v.generation, path)
        };
        let ticket = Ticket {
            generation,
            node,
            path: path.clone(),
        };
        let sd = &mut self.view_mut(tab).side_data;
        sd.cancel_local_size();
        sd.size_job_starting = true;
        sd.size_job_cancel_requested = false;
        sd.size_job_poll_in_flight = false;
        sd.size_job_poll_failures = 0;
        sd.size_job_error = None;
        sd.size_job_poll_at = None;
        if backend.is_local() {
            let cancel = Arc::new(AtomicBool::new(false));
            sd.size_job_cancel = Some(cancel.clone());
            self.send(
                tab,
                Job::LocalSizeCalc {
                    backend,
                    ticket,
                    cancel,
                },
            );
        } else {
            self.send(
                tab,
                Job::SizeJobStart {
                    backend,
                    ticket,
                    fresh,
                },
            );
        }
    }

    /// Cancels the active folder size job on the current tab.
    pub fn cancel_size_job(&mut self) {
        let tab = self.cur_id();
        let (backend, node, generation, path, job_id) = {
            let v = self.cur();
            let Some(backend) = v.backend.clone() else {
                return;
            };
            let Some(node) = v.selected_node.clone() else {
                return;
            };
            let Some(path) = v.side_data.target_path.clone() else {
                return;
            };
            let job_id = v
                .side_data
                .size_job
                .as_ref()
                .filter(|j| j.is_live())
                .map(|j| j.id.clone());
            (backend, node, v.generation, path, job_id)
        };
        let sd = &mut self.view_mut(tab).side_data;
        let was_starting = sd.size_job_starting;
        sd.cancel_local_size();
        sd.size_job_starting = false;
        sd.size_job_poll_at = None;
        sd.size_job_poll_in_flight = false;
        if backend.is_local() {
            if let Some(job) = sd.size_job.as_mut() {
                job.state = "canceled".to_owned();
            }
            return;
        }
        if let Some(id) = job_id {
            sd.size_job_cancel_requested = false;
            self.send(
                tab,
                Job::SizeJobCancel {
                    backend,
                    ticket: Ticket {
                        generation,
                        node,
                        path,
                    },
                    id,
                },
            );
        } else if was_starting {
            // Cancel was pressed before the server returned a job ID; cancel once it arrives.
            sd.size_job_cancel_requested = true;
        }
    }

    /// Polls any running remote folder size jobs whose next poll interval has elapsed.
    pub(crate) fn poll_size_jobs(&mut self, now: Instant) {
        let mut due = Vec::new();
        for (&tab, v) in &self.views {
            if v.side_data.size_job_poll_in_flight {
                continue;
            }
            let Some(job) = v.side_data.size_job.as_ref().filter(|j| j.is_live()) else {
                continue;
            };
            let Some(next_at) = v.side_data.size_job_poll_at else {
                continue;
            };
            if now < next_at {
                continue;
            }
            let (Some(backend), Some(node), Some(path)) = (
                v.backend.clone(),
                v.selected_node.clone(),
                v.side_data.target_path.clone(),
            ) else {
                continue;
            };
            if backend.is_local() {
                continue;
            }
            due.push((
                tab,
                backend,
                Ticket {
                    generation: v.generation,
                    node,
                    path,
                },
                job.id.clone(),
            ));
        }
        for (tab, backend, ticket, id) in due {
            if let Some(v) = self.views.get_mut(&tab) {
                v.side_data.size_job_poll_in_flight = true;
                v.side_data.size_job_poll_at = None;
            }
            self.send(
                tab,
                Job::SizeJobPoll {
                    backend,
                    ticket,
                    id,
                },
            );
        }
    }

    pub fn file_download_url(&self, path: &str) -> Option<String> {
        let v = self.cur();
        if self.is_source_view_as(&v.source) {
            return None;
        }
        let backend = v.backend.as_ref()?;
        let node = v.selected_node.as_deref()?;
        backend.file_download_url(node, path)
    }

    pub fn open_entry_externally(&mut self, path: &str) {
        #[cfg(target_os = "macos")]
        let cmd = std::process::Command::new("open").arg(path).spawn();
        #[cfg(target_os = "linux")]
        let cmd = std::process::Command::new("xdg-open").arg(path).spawn();
        #[cfg(target_os = "windows")]
        let cmd = std::process::Command::new("powershell.exe")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-WindowStyle",
                "Hidden",
                "-Command",
                "Start-Process -LiteralPath $env:FILEDECK_OPEN_PATH",
            ])
            .env("FILEDECK_OPEN_PATH", path)
            .spawn();
        #[cfg(any(target_os = "android", target_os = "ios"))]
        let cmd: std::io::Result<std::process::Child> = Err(std::io::Error::new(
            std::io::ErrorKind::Unsupported,
            "Opening files externally is not supported on mobile.",
        ));
        match cmd {
            Ok(_) => self.status_message = format!("Opened {path}"),
            Err(error) => self.last_error = Some(format!("Could not open {path}: {error}")),
        }
    }

    // ---- worker response handlers -----------------------------------------

    pub(super) fn apply_preview_read(
        &mut self,
        tab: TabId,
        ticket: Ticket,
        result: Result<DecodedPreview, ClientError>,
    ) {
        let Some(v) = self.views.get_mut(&tab) else {
            return;
        };
        if v.generation != ticket.generation
            || v.side_data.target_path.as_deref() != Some(ticket.path.as_str())
        {
            return;
        }
        v.side_data.preview = match result {
            Ok(decoded) => LoadState::Ready(decoded.into_content()),
            Err(error) => LoadState::Error(error.to_string()),
        };
    }

    pub(super) fn apply_entry_props(
        &mut self,
        tab: TabId,
        ticket: Ticket,
        result: Result<EntryProps, ClientError>,
    ) {
        let Some(v) = self.views.get_mut(&tab) else {
            return;
        };
        if v.generation != ticket.generation
            || v.side_data.target_path.as_deref() != Some(ticket.path.as_str())
        {
            return;
        }
        match result {
            Ok(props) => {
                v.side_data.sync_perm_inputs(&props);
                v.side_data.props = LoadState::Ready(props);
            }
            Err(error) => {
                v.side_data.props = LoadState::Error(error.to_string());
            }
        }
    }

    pub(super) fn apply_git_info(
        &mut self,
        tab: TabId,
        ticket: Ticket,
        result: Result<GitInfo, ClientError>,
    ) {
        let Some(v) = self.views.get_mut(&tab) else {
            return;
        };
        if v.generation != ticket.generation
            || v.side_data.target_path.as_deref() != Some(ticket.path.as_str())
        {
            return;
        }
        v.side_data.git = match result {
            Ok(info) => LoadState::Ready(info),
            Err(error) => LoadState::Error(error.to_string()),
        };
    }

    pub(super) fn apply_set_perms(
        &mut self,
        tab: TabId,
        ticket: Ticket,
        result: Result<PermsResult, ClientError>,
    ) {
        let reload_backend = {
            let Some(v) = self.views.get_mut(&tab) else {
                return;
            };
            if v.generation != ticket.generation
                || v.side_data.target_path.as_deref() != Some(ticket.path.as_str())
            {
                return;
            }
            v.side_data.perm_busy = false;
            match result {
                Ok(res) => {
                    v.side_data.perm_error = None;
                    v.side_data.perm_status = Some(if res.queued {
                        "Permission change queued.".to_owned()
                    } else if res.errors > 0 {
                        format!(
                            "Permissions changed on {} item(s), {} failed",
                            res.changed, res.errors
                        )
                    } else {
                        format!("Permissions changed on {} item(s)", res.changed)
                    });
                    v.backend.clone()
                }
                Err(error) => {
                    v.side_data.perm_error = Some(error.to_string());
                    None
                }
            }
        };
        if let Some(backend) = reload_backend {
            self.send(tab, Job::EntryProps { backend, ticket });
        }
    }

    pub(super) fn apply_size_job(
        &mut self,
        tab: TabId,
        ticket: Ticket,
        result: Result<SizeJobView, ClientError>,
    ) {
        let deferred_cancel = {
            let Some(v) = self.views.get_mut(&tab) else {
                return;
            };
            if v.generation != ticket.generation
                || v.side_data.target_path.as_deref() != Some(ticket.path.as_str())
            {
                return;
            }
            v.side_data.size_job_starting = false;
            v.side_data.size_job_poll_in_flight = false;
            match result {
                Ok(mut job) => {
                    v.side_data.size_job_error = None;
                    v.side_data.size_job_poll_failures = 0;
                    if v.side_data.size_job_cancel_requested && job.is_live() {
                        v.side_data.size_job_cancel_requested = false;
                        v.side_data.size_job_poll_at = None;
                        let cancel_id = job.id.clone();
                        job.state = "canceled".to_owned();
                        v.side_data.size_job = Some(job);
                        v.backend
                            .clone()
                            .filter(|b| !b.is_local())
                            .map(|backend| (backend, cancel_id))
                    } else {
                        if job.is_live() {
                            v.side_data.size_job_poll_at =
                                Some(Instant::now() + SIZE_JOB_POLL_INTERVAL);
                        } else {
                            v.side_data.size_job_poll_at = None;
                            v.side_data.size_job_cancel = None;
                            v.side_data.size_job_cancel_requested = false;
                            if let Some(res) = &job.result
                                && let Some(row) =
                                    v.entries.iter_mut().find(|e| e.path == ticket.path)
                            {
                                row.size = res.bytes;
                            }
                        }
                        v.side_data.size_job = Some(job);
                        None
                    }
                }
                Err(error) => {
                    let msg = error.to_string();
                    let is_live_remote = v.side_data.size_job.as_ref().is_some_and(|j| j.is_live())
                        && v.backend.as_ref().is_some_and(|b| !b.is_local());
                    if is_live_remote
                        && v.side_data.size_job_poll_failures < MAX_SIZE_JOB_POLL_RETRIES
                    {
                        v.side_data.size_job_poll_failures += 1;
                        let backoff = SIZE_JOB_POLL_INTERVAL
                            * u32::from(v.side_data.size_job_poll_failures + 1);
                        v.side_data.size_job_poll_at = Some(Instant::now() + backoff);
                    } else {
                        v.side_data.size_job_poll_at = None;
                        v.side_data.size_job_cancel = None;
                        v.side_data.size_job_cancel_requested = false;
                        if let Some(job) = v.side_data.size_job.as_mut()
                            && job.is_live()
                        {
                            job.state = "failed".to_owned();
                            job.error = Some(msg.clone());
                        }
                    }
                    v.side_data.size_job_error = Some(msg);
                    None
                }
            }
        };
        if let Some((backend, id)) = deferred_cancel {
            self.send(
                tab,
                Job::SizeJobCancel {
                    backend,
                    ticket,
                    id,
                },
            );
        }
    }

    pub(super) fn apply_size_job_restored(
        &mut self,
        tab: TabId,
        ticket: Ticket,
        result: Result<Option<SizeJobView>, ClientError>,
    ) {
        let Some(v) = self.views.get_mut(&tab) else {
            return;
        };
        if v.generation != ticket.generation
            || v.side_data.target_path.as_deref() != Some(ticket.path.as_str())
        {
            return;
        }
        if let Ok(Some(job)) = result {
            if job.is_live() {
                v.side_data.size_job_poll_at = Some(Instant::now() + SIZE_JOB_POLL_INTERVAL);
            }
            v.side_data.size_job = Some(job);
        }
    }
}
