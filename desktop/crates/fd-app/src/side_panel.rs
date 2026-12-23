//! View and controls for the preview and properties panel.

use fd_client::{EntryProps, GitRepoInfo, format_bytes};
use rune::{
    Cursor, Drag, El, HasPopup, Key, Orientation, Phase, ScrollSpec, Tx, col, el, row, text,
};

use crate::config::{SidePanelLayout, SidePanelPosition};
use crate::format::fmt_date;
use crate::icons;
use crate::panelbar::item;
use crate::state::{AppState, LoadState, Pane, PanelMenu, PreviewBody, PropsTab, Source, ViewData};
use crate::theme::{CELL_BOLD, Palette, RADIUS, RADIUS_BTN, SECTION, SMALL, TABLE_HEAD_H};
use crate::ui::{Kind, Tcx, act, button, field, line, para, tool};
use crate::workspace::{PanelId, TabId};

// Rune measures the border box. The web observes the content inside its 1-point border.
pub(crate) const MIN_WIDE_PANEL_WIDTH: f32 = 622.0;

pub(crate) fn narrow_side_panel(width: f32) -> bool {
    width < MIN_WIDE_PANEL_WIDTH
}

pub(crate) fn replaces_list(c: &Tcx) -> bool {
    let [_, _, width, height] = c.s.geometry().window;
    let phone = if width == 0.0 {
        c.phone
    } else {
        width <= 700.0 || (width <= 1000.0 && height <= 500.0)
    };
    phone && c.v.visible_pane() != Pane::None
}

fn position_icon(position: SidePanelPosition) -> &'static rune::Icon {
    match position {
        SidePanelPosition::Left => &icons::PANEL_LEFT,
        SidePanelPosition::Right => &icons::PANEL_RIGHT,
        SidePanelPosition::Top => &icons::PANEL_TOP,
        SidePanelPosition::Bottom => &icons::PANEL_BOTTOM,
    }
}

pub(crate) fn position_menu(
    mut menu: El,
    v: &ViewData,
    tid: TabId,
    panel: [f32; 4],
    anchor: [f32; 4],
    width: f32,
    p: &Palette,
) -> El {
    let height = 155.0;
    let left = (anchor[0] + anchor[2] - width)
        .clamp(panel[0], (panel[0] + panel[2] - width).max(panel[0]));
    let below = anchor[1] + anchor[3];
    let top = if below + height <= panel[1] + panel[3] {
        below
    } else {
        (anchor[1] - height).max(panel[1])
    };
    let narrow = narrow_side_panel(panel[2]);
    for (index, position) in SidePanelPosition::ALL.into_iter().enumerate() {
        let selected = v.side_panel.position.effective(narrow) == position;
        menu = menu.child(
            item(
                format!("pane-position-option-{index}"),
                position.label(narrow),
                position_icon(position),
                selected,
                p,
            )
            .role("menuitemradio")
            .checked(selected)
            .focusable(true)
            .press_on_return()
            .on_press_tx(move |s: &mut AppState, tx| {
                // Like the web, the checked option uses the stacked position.
                if !selected {
                    s.set_side_panel_position(tid, position, narrow);
                }
                s.panel_menu = None;
                tx.focus_when_shown(format!("pane-position-{tid}"), true);
            })
            .on_key(move |s: &mut AppState, key, tx| {
                let next = match key.key {
                    Key::Down => (index + 1) % 4,
                    Key::Up => (index + 3) % 4,
                    Key::Home => 0,
                    Key::End => 3,
                    Key::Escape | Key::Tab => {
                        s.panel_menu = None;
                        tx.focus(format!("pane-position-{tid}"), true);
                        return true;
                    }
                    _ => return false,
                };
                tx.focus(format!("pane-position-option-{next}"), true);
                true
            }),
        );
    }
    menu.role("menu")
        .label("Side panel position")
        .absolute(left, top)
}

#[derive(Clone, Copy)]
pub(crate) struct PaneResize {
    tab: TabId,
    start: SidePanelLayout,
    narrow: bool,
    horizontal: bool,
    direction: f32,
    extent: f32,
}

pub(crate) fn pane_separator(
    c: &Tcx,
    p: &Palette,
    narrow: bool,
    horizontal: bool,
    first: bool,
) -> El {
    const HIT_AREA: f32 = 24.0;
    const LINE: f32 = 3.0;
    const OVERLAP: f32 = (HIT_AREA - LINE) / 2.0;
    let tid = c.tid;
    let split = c.k("pane-split");
    let direction = if first { 1.0 } else { -1.0 };
    let handle = if horizontal {
        col()
            .w(HIT_AREA)
            .h_full()
            .mx(-OVERLAP)
            .items_center()
            .cursor(Cursor::ResizeColumn)
            .child(el().w(LINE).h_full().fill(p.border))
    } else {
        row()
            .h(HIT_AREA)
            .w_full()
            .my(-OVERLAP)
            .items_center()
            .cursor(Cursor::ResizeRow)
            .child(el().h(LINE).w_full().fill(p.border))
    };
    handle
        .key(c.k("pane-separator"))
        .role("separator")
        .label("Resize side panel")
        .orientation(if horizontal {
            Orientation::Vertical
        } else {
            Orientation::Horizontal
        })
        .focusable(true)
        .paint_order(1)
        .hover_fill(p.accent_tint)
        .touch_drags_at_once()
        .on_drag(move |s: &mut AppState, drag: &mut Drag, tx: &mut Tx| {
            if drag.phase == Phase::Down {
                s.focus_tab(tid);
                let start = s.view_of(tid).side_panel;
                tx.read_layout(split.clone(), move |s: &mut AppState, rect, _| {
                    // The live handler can change when a panel stacks during this drag.
                    s.pane_resize = rect
                        .map(|rect| rect[if horizontal { 2 } else { 3 }] - LINE)
                        .filter(|&extent| extent > 0.0)
                        .map(|extent| PaneResize {
                            tab: tid,
                            start,
                            narrow,
                            horizontal,
                            direction,
                            extent,
                        });
                });
                return;
            }
            let Some(resize) = s.pane_resize.filter(|resize| resize.tab == tid) else {
                return;
            };
            let save = drag.phase == Phase::Up;
            if save {
                s.pane_resize = None;
            }
            if s.ws.tab(tid).is_none() {
                return;
            }
            let delta = if resize.horizontal { drag.dx } else { drag.dy };
            if drag.cancelled() || delta == 0.0 {
                s.resize_side_panel(tid, resize.start.size, resize.start.narrow_resized, false);
                return;
            }
            let initial = f32::from(resize.start.size_for(resize.narrow));
            let size = (initial + resize.direction * delta * 1000.0 / resize.extent).round() as u16;
            s.resize_side_panel(
                tid,
                SidePanelLayout::visible_size(size, resize.narrow),
                resize.narrow,
                save,
            );
        })
        .on_key(move |s: &mut AppState, key, _| {
            let step = match key.key {
                Key::Left if horizontal => -50.0,
                Key::Right if horizontal => 50.0,
                Key::Up if !horizontal => -50.0,
                Key::Down if !horizontal => 50.0,
                Key::Home => -1000.0,
                Key::End => 1000.0,
                _ => return false,
            };
            let current = s.view_of(tid).side_panel.size_for(narrow);
            let size = (f32::from(current) + direction * step) as u16;
            s.resize_side_panel(
                tid,
                SidePanelLayout::visible_size(size, narrow),
                narrow,
                true,
            );
            true
        })
}

pub(crate) fn pane(
    c: &Tcx,
    p: &Palette,
    panel: PanelId,
    position: SidePanelPosition,
    width: f32,
    phone: bool,
) -> El {
    let mode = c.v.visible_pane();
    let entry =
        c.v.active_entry()
            .filter(|e| !e.is_dir || mode == Pane::Properties);
    let title = if let Some(entry) = entry {
        entry.name.as_str()
    } else if mode == Pane::Preview {
        "Preview"
    } else {
        c.v.current_path
            .rsplit(['/', '\\'])
            .find(|part| !part.is_empty())
            .unwrap_or(&c.v.current_path)
    };
    let tid = c.tid;
    let menu_open = c.s.panel_menu == Some((panel, PanelMenu::SidePanelPosition));
    let toggle_position_menu = move |s: &mut AppState, tx: &mut Tx| {
        s.focus_tab(tid);
        s.toggle_menu(panel, PanelMenu::SidePanelPosition);
        if s.panel_menu.is_some() {
            let index = SidePanelPosition::ALL
                .iter()
                .position(|&item| item == position)
                .unwrap_or(0);
            tx.focus_when_shown(format!("pane-position-option-{index}"), true);
        }
    };
    let button_size = if phone {
        34.0
    } else {
        (width / 5.0).clamp(17.0, 28.0)
    };
    let mut head = row()
        .key(c.k("pane-header"))
        .w_full()
        .h(TABLE_HEAD_H)
        .px(if width < 200.0 { 2.0 } else { 8.0 })
        .items_center()
        .fill(p.band);
    let mut heading = row()
        .grow(1.0)
        .min_w(0.0)
        .gap(6.0)
        .items_center()
        .child(line(title, CELL_BOLD, p.fg).min_w(0.0));
    let preview_meta = entry.filter(|_| mode == Pane::Preview && width >= 400.0 && !phone);
    if let Some(entry) = preview_meta {
        heading = heading.child(
            line(
                format!(
                    "{} · {}",
                    format_bytes(entry.size),
                    fmt_date(entry.mtime_ms)
                ),
                SMALL,
                p.muted,
            )
            .min_w(0.0),
        );
    } else if mode == Pane::Properties && width >= 250.0 {
        heading = heading.child(line(
            if entry.is_some() { "Active" } else { "Folder" },
            SMALL,
            p.muted,
        ));
    }
    head = head.child(heading);
    for (target, key, label, icon) in [
        (Pane::Preview, "pane-preview", "Preview", &icons::EYE),
        (
            Pane::Properties,
            "pane-properties",
            "Properties",
            &icons::INFO,
        ),
    ] {
        head = head.child(
            tool(
                &c.k(key),
                label,
                Some(icon),
                false,
                button_size,
                mode == target,
                p,
            )
            .press_on_return()
            .on_press(act(tid, move |s: &mut AppState| {
                if s.cur().visible_pane() != target {
                    s.toggle_pane(target);
                }
            })),
        );
    }
    head = head
        .child(
            tool(
                &format!("pane-position-{tid}"),
                &format!("Side panel position: {}", position.label(false)),
                Some(position_icon(position)),
                false,
                button_size,
                menu_open,
                p,
            )
            .expanded(menu_open)
            .has_popup(HasPopup::Menu)
            .focusable(true)
            .press_on_return()
            .on_press_tx(toggle_position_menu)
            .on_key(move |s: &mut AppState, key, tx| {
                if !menu_open && matches!(key.key, Key::Up | Key::Down) {
                    toggle_position_menu(s, tx);
                    return true;
                }
                false
            }),
        )
        .child(
            tool(
                &c.k("close-pane"),
                if mode == Pane::Properties {
                    "Close properties"
                } else {
                    "Close preview"
                },
                Some(&icons::CLOSE),
                false,
                button_size,
                false,
                p,
            )
            .press_on_return()
            .on_press_tx({
                let return_focus = c.k(if mode == Pane::Properties {
                    "btn-properties"
                } else {
                    "btn-preview"
                });
                move |s: &mut AppState, tx: &mut Tx| {
                    s.focus_tab(tid);
                    s.close_pane();
                    tx.focus(return_focus.clone(), true);
                }
            }),
        );
    let mut details = col().w_full().min_w(0.0).gap(8.0).px(12.0).py(10.0);
    let sd = &c.v.side_data;
    let view_as = c.s.is_source_view_as(&c.v.source);
    if mode == Pane::Preview {
        match entry {
            Some(e) => {
                details = details.child(preview_actions(c, p, e));
                details = details.child(preview_content_section(c, p, width));
                if !view_as
                    && let LoadState::Ready(git) = &sd.git
                    && let Some(repo) = &git.repo
                {
                    details = details.child(section_divider(p));
                    details = details.child(git_section(c, p, repo));
                }
                if let LoadState::Ready(props) = &sd.props
                    && props.kind != "other"
                {
                    details = details.child(section_divider(p));
                    details = details.child(permissions_section(c, p, props, width));
                }
            }
            None => {
                details = details.child(para("Select a file to preview", SMALL, p.muted));
            }
        }
    } else {
        let has_git = !view_as && matches!(&sd.git, LoadState::Ready(git) if git.repo.is_some());
        let has_perms = matches!(&sd.props, LoadState::Ready(props) if props.kind != "other");
        let active_tab = match sd.props_tab {
            PropsTab::Git if has_git => PropsTab::Git,
            PropsTab::Permissions if has_perms => PropsTab::Permissions,
            _ => PropsTab::Details,
        };
        if has_git || has_perms {
            details = details.child(props_tab_bar(c, p, active_tab, has_git, has_perms));
        }
        match active_tab {
            PropsTab::Details => {
                details = details.child(properties_details_section(c, p, entry, width));
            }
            PropsTab::Git => {
                if let LoadState::Ready(git) = &sd.git
                    && let Some(repo) = &git.repo
                {
                    details = details.child(git_section(c, p, repo));
                }
            }
            PropsTab::Permissions => {
                if let LoadState::Ready(props) = &sd.props {
                    details = details.child(permissions_section(c, p, props, width));
                }
            }
        }
    }
    col()
        .key(c.k("pane"))
        .role("region")
        .label(if mode == Pane::Properties {
            "Properties"
        } else {
            "Preview"
        })
        .grow(1.0)
        .min_w(0.0)
        .min_h(0.0)
        .clip_rounded(0.0)
        .fill(p.surface)
        .child(head)
        .child(
            col()
                .key(c.k("pane-scroll"))
                .w_full()
                .grow(1.0)
                .min_h(0.0)
                .scroll(ScrollSpec::default())
                .child(details),
        )
}

fn section_divider(p: &Palette) -> El {
    el().w_full().h(1.0).fill(p.border)
}

fn fact_row(label: &str, value: String, width: f32, p: &Palette) -> El {
    row()
        .w_full()
        .min_w(0.0)
        .gap(10.0)
        .child(
            text(label)
                .font(SMALL)
                .color(p.muted)
                .w(if width < 200.0 { 45.0 } else { 80.0 }),
        )
        .child(
            para(value, SMALL, p.fg)
                .grow(1.0)
                .min_w(0.0)
                .wrap_anywhere(),
        )
}

fn props_tab_bar(c: &Tcx, p: &Palette, active: PropsTab, has_git: bool, has_perms: bool) -> El {
    let tid = c.tid;
    let mut bar = row().key(c.k("props-tabs")).w_full().min_w(0.0).gap(4.0);
    let mut tabs = vec![(PropsTab::Details, "props-tab-details", "Details")];
    if has_git {
        tabs.push((PropsTab::Git, "props-tab-git", "Git"));
    }
    if has_perms {
        tabs.push((
            PropsTab::Permissions,
            "props-tab-permissions",
            "Permissions",
        ));
    }
    for (tab, key, label) in tabs {
        let selected = tab == active;
        bar = bar.child(
            button(
                &c.k(key),
                label,
                if selected {
                    Kind::Primary
                } else {
                    Kind::Secondary
                },
                p,
            )
            .on_press(act(tid, move |s: &mut AppState| s.set_props_tab(tab))),
        );
    }
    bar
}

fn preview_actions(c: &Tcx, p: &Palette, entry: &fd_client::FsEntry) -> El {
    let tid = c.tid;
    let path = entry.path.clone();
    let is_local = c.v.source == Some(crate::state::Source::Local);
    let view_as = c.s.is_source_view_as(&c.v.source);
    let mut actions = row()
        .key(c.k("preview-actions"))
        .w_full()
        .min_w(0.0)
        .gap(6.0);
    if !view_as
        && let LoadState::Ready(content) = &c.v.side_data.preview
        && !content.bytes.is_empty()
    {
        let label = if content.hex_mode {
            "Preview"
        } else {
            "Hex dump"
        };
        actions = actions.child(
            button(&c.k("preview-toggle-hex"), label, Kind::Secondary, p)
                .on_press(act(tid, |s: &mut AppState| s.toggle_preview_hex())),
        );
    }
    let copy_path = path.clone();
    actions = actions.child(
        button(&c.k("preview-copy-path"), "Copy path", Kind::Secondary, p).on_press_tx(
            move |s: &mut AppState, tx: &mut Tx| {
                s.focus_tab(tid);
                tx.copy(copy_path.clone());
                s.status_message = "Copied path".to_owned();
            },
        ),
    );
    if !view_as && is_local && !cfg!(any(target_os = "android", target_os = "ios")) {
        let open_path = path.clone();
        actions = actions.child(
            button(&c.k("preview-open"), "Open", Kind::Secondary, p)
                .on_press(act(tid, move |s: &mut AppState| {
                    s.open_entry_externally(&open_path)
                })),
        );
    } else if !view_as
        && !is_local
        && let Some(url) = c.s.file_download_url(&path)
    {
        actions = actions.child(
            button(&c.k("preview-copy-link"), "Copy link", Kind::Secondary, p).on_press_tx(
                move |s: &mut AppState, tx: &mut Tx| {
                    s.focus_tab(tid);
                    tx.copy(url.clone());
                    s.status_message = "Copied download link".to_owned();
                },
            ),
        );
    }
    actions
}

fn preview_content_section(c: &Tcx, p: &Palette, width: f32) -> El {
    let mut box_el = col()
        .key(c.k("preview-body"))
        .w_full()
        .min_w(0.0)
        .gap(6.0)
        .px(10.0)
        .py(10.0)
        .radius(RADIUS)
        .fill(p.surface2)
        .border(1.0, p.border);
    if c.s.is_source_view_as(&c.v.source) {
        return box_el.child(
            para(
                "View-as is visibility only. File preview and downloads are disabled.",
                SMALL,
                p.muted,
            )
            .key(c.k("preview-view-as-blocked")),
        );
    }
    match &c.v.side_data.preview {
        LoadState::Idle | LoadState::Loading => {
            box_el = box_el.child(para("Loading preview…", SMALL, p.muted));
        }
        LoadState::Error(error) => {
            box_el = box_el.child(para(error.clone(), SMALL, p.danger).wrap_anywhere());
        }
        LoadState::Ready(content) => {
            if content.hex_mode {
                let dump = content.hex_dump();
                box_el = box_el.child(
                    para(
                        if dump.is_empty() {
                            "(empty file)"
                        } else {
                            dump
                        },
                        SMALL.mono(),
                        p.fg,
                    )
                    .wrap_anywhere(),
                );
                if content.bytes.len() > crate::state::HEX_DUMP_MAX_BYTES || content.truncated {
                    box_el = box_el.child(para(
                        format!(
                            "Showing first {} of {}",
                            format_bytes(
                                content.bytes.len().min(crate::state::HEX_DUMP_MAX_BYTES) as u64
                            ),
                            format_bytes(content.total_size)
                        ),
                        SMALL,
                        p.muted,
                    ));
                }
            } else {
                match &content.body {
                    PreviewBody::Image(img) => {
                        let max_w = (width - 48.0).clamp(64.0, 640.0);
                        let max_h = 360.0_f32;
                        let scale = (max_w / img.width as f32)
                            .min(max_h / img.height as f32)
                            .min(1.0);
                        let draw_w = (img.width as f32 * scale).max(1.0);
                        let draw_h = (img.height as f32 * scale).max(1.0);
                        box_el = box_el
                            .items_center()
                            .child(el().w(draw_w).h(draw_h).pixels(&img.pixels))
                            .child(para(
                                format!(
                                    "{} × {} px · {}",
                                    img.width,
                                    img.height,
                                    format_bytes(content.total_size)
                                ),
                                SMALL,
                                p.muted,
                            ));
                    }
                    PreviewBody::Text(body) => {
                        let display = if body.is_empty() {
                            "(empty file)".to_owned()
                        } else {
                            body.clone()
                        };
                        box_el = box_el.child(
                            para(display, SMALL, if body.is_empty() { p.muted } else { p.fg })
                                .wrap_anywhere(),
                        );
                        if content.truncated {
                            box_el = box_el.child(para(
                                format!(
                                    "Showing first {} of {}",
                                    format_bytes(content.bytes.len() as u64),
                                    format_bytes(content.total_size)
                                ),
                                SMALL,
                                p.muted,
                            ));
                        }
                    }
                    PreviewBody::ImageTooLarge(reason) => {
                        box_el = box_el.child(para(reason.clone(), SMALL, p.muted).wrap_anywhere());
                    }
                    PreviewBody::Binary => {
                        box_el = box_el.child(para(
                            format!(
                                "Binary file ({}). Use Hex dump to inspect.",
                                format_bytes(content.total_size)
                            ),
                            SMALL,
                            p.muted,
                        ));
                    }
                }
            }
        }
    }
    box_el
}

fn properties_details_section(
    c: &Tcx,
    p: &Palette,
    entry: Option<&fd_client::FsEntry>,
    width: f32,
) -> El {
    let mut block = col().key(c.k("props-details")).w_full().min_w(0.0).gap(4.0);
    let sd = &c.v.side_data;
    let props = match &sd.props {
        LoadState::Ready(props) => Some(props),
        _ => None,
    };
    let is_dir = props
        .map(|pr| pr.kind == "dir")
        .unwrap_or_else(|| entry.is_none_or(|e| e.is_dir));

    match entry {
        Some(e) => {
            let kind_label = props
                .map(|pr| match pr.kind.as_str() {
                    "dir" => "Folder",
                    "symlink" => "Symbolic link",
                    "other" => "Special file",
                    _ => "File",
                })
                .unwrap_or(if e.is_dir { "Folder" } else { "File" });
            block = block.child(fact_row("Kind", kind_label.to_owned(), width, p));
            if let Some(target) = props.and_then(|pr| pr.link_target.as_ref()) {
                block = block.child(fact_row("Link target", target.clone(), width, p));
            }
            if !is_dir {
                let size_text = if let Some(pr) = props {
                    format!(
                        "{} ({} bytes) · {} on disk",
                        format_bytes(pr.size),
                        pr.size,
                        format_bytes(pr.disk_bytes)
                    )
                } else {
                    format_bytes(e.size)
                };
                block = block.child(fact_row("Size", size_text, width, p));
            } else if let Some(bytes) = e.display_size() {
                let stored = if let Some(at) = e.size_scanned_at {
                    format!("{} · measured {}", format_bytes(bytes), fmt_date(at))
                } else {
                    format_bytes(bytes)
                };
                block = block.child(fact_row("Stored size", stored, width, p));
            }
            block = block.child(fact_row("Modified", fmt_date(e.mtime_ms), width, p));
            if let Some(pr) = props {
                if pr.atime > 0 {
                    block = block.child(fact_row("Accessed", fmt_date(pr.atime), width, p));
                }
                if pr.ctime > 0 {
                    block = block.child(fact_row("Changed", fmt_date(pr.ctime), width, p));
                }
                if pr.ino > 0 {
                    block = block.child(fact_row(
                        "Inode",
                        format!(
                            "{} · {} link{}",
                            pr.ino,
                            pr.nlink,
                            if pr.nlink == 1 { "" } else { "s" }
                        ),
                        width,
                        p,
                    ));
                }
            }
            block = block.child(fact_row("Path", e.path.clone(), width, p));
        }
        None => {
            block = block
                .child(fact_row("Items", c.v.entries.len().to_string(), width, p))
                .child(fact_row("Path", c.v.current_path.clone(), width, p));
        }
    }

    if is_dir {
        block = block.child(folder_size_section(c, p, width));
    }

    block
}

fn folder_size_section(c: &Tcx, p: &Palette, width: f32) -> El {
    let tid = c.tid;
    let sd = &c.v.side_data;
    let mut section = col()
        .key(c.k("props-size-section"))
        .w_full()
        .min_w(0.0)
        .gap(6.0)
        .pt(6.0);
    if c.s.is_source_view_as(&c.v.source) {
        return section.child(para(
            "Folder size scans are disabled in View-as mode.",
            SMALL,
            p.muted,
        ));
    }

    let live = sd.size_job.as_ref().is_some_and(|job| job.is_live());
    if sd.size_job_starting || live {
        let status = match sd.size_job.as_ref().filter(|j| j.is_live()) {
            Some(job) => format!(
                "Calculating… {} entries, {}",
                job.progress.entries,
                format_bytes(job.progress.bytes)
            ),
            None => "Starting…".to_owned(),
        };
        section = section.child(fact_row("Size", status, width, p));
        let cancelable = sd.size_job.as_ref().is_none_or(|job| job.cancelable);
        if cancelable {
            section = section.child(
                row().w_full().min_w(0.0).gap(6.0).child(
                    button(&c.k("props-size-cancel"), "Cancel", Kind::Secondary, p)
                        .on_press(act(tid, |s: &mut AppState| s.cancel_size_job())),
                ),
            );
        }
    } else if let Some(res) = sd.size_job.as_ref().and_then(|j| j.result.as_ref()) {
        let mut summary = format!(
            "{} ({} bytes) · {} on disk · {} file(s), {} folder(s)",
            format_bytes(res.bytes),
            res.bytes,
            format_bytes(res.disk_bytes),
            res.files,
            res.dirs,
        );
        if res.symlinks > 0 {
            summary.push_str(&format!(", {} link(s)", res.symlinks));
        }
        if res.truncated {
            summary.push_str(" · partial");
        }
        if res.errors > 0 {
            summary.push_str(&format!(" · {} unreadable", res.errors));
        }
        section = section.child(fact_row("Size", summary, width, p)).child(
            row().w_full().min_w(0.0).gap(6.0).child(
                button(&c.k("props-size-rescan"), "Rescan", Kind::Secondary, p)
                    .on_press(act(tid, |s: &mut AppState| s.start_size_job(true))),
            ),
        );
    } else {
        let label = if sd.size_job.as_ref().is_some_and(|j| j.state == "canceled") {
            "Calculate again"
        } else {
            "Calculate size"
        };
        section = section.child(
            row().w_full().min_w(0.0).gap(6.0).child(
                button(&c.k("props-size-calc"), label, Kind::Secondary, p)
                    .on_press(act(tid, |s: &mut AppState| s.start_size_job(false))),
            ),
        );
    }

    if let Some(error) = sd.size_job_error.as_deref().or_else(|| {
        sd.size_job
            .as_ref()
            .filter(|j| j.state == "failed")
            .and_then(|j| j.error.as_deref())
    }) {
        section = section.child(para(error.to_owned(), SMALL, p.danger).wrap_anywhere());
    }

    section
}

fn git_section(c: &Tcx, p: &Palette, repo: &GitRepoInfo) -> El {
    let mut block = col()
        .key(c.k("pane-git-section"))
        .w_full()
        .min_w(0.0)
        .gap(4.0);
    block = block.child(text("GIT").font(SECTION).color(p.muted));

    let branch = repo
        .summary
        .branch
        .as_deref()
        .or(repo.summary.head.as_deref())
        .unwrap_or(if repo.summary.detached {
            "detached HEAD"
        } else {
            "(unknown)"
        });
    let mut branch_line = branch.to_owned();
    if repo.summary.ahead > 0 {
        branch_line.push_str(&format!(" ↑{}", repo.summary.ahead));
    }
    if repo.summary.behind > 0 {
        branch_line.push_str(&format!(" ↓{}", repo.summary.behind));
    }
    block = block.child(fact_row("Branch", branch_line, 260.0, p));
    block = block.child(fact_row("Repository", repo.root.clone(), 260.0, p));

    let mut status_parts = Vec::new();
    let staged = repo.counts.staged.max(repo.summary.staged);
    let modified = repo.counts.modified.max(repo.summary.modified);
    let untracked = repo.counts.untracked.max(repo.summary.untracked);
    let conflicted = repo.counts.conflicted.max(repo.summary.conflicted);
    if conflicted > 0 {
        status_parts.push(format!("{conflicted} conflicted"));
    }
    if staged > 0 {
        status_parts.push(format!("{staged} staged"));
    }
    if modified > 0 {
        status_parts.push(format!("{modified} modified"));
    }
    if untracked > 0 {
        status_parts.push(format!("{untracked} untracked"));
    }
    let status_text = if status_parts.is_empty() {
        "Clean".to_owned()
    } else {
        status_parts.join(" · ")
    };
    block = block.child(fact_row("Status", status_text, 260.0, p));

    if let Some(file) = &repo.file {
        let state = if !file.tracked {
            "Untracked".to_owned()
        } else if file.letters.is_empty() {
            "Tracked (clean)".to_owned()
        } else {
            let words: Vec<&str> = file
                .letters
                .chars()
                .map(|ch| match ch {
                    'S' => "staged",
                    'M' => "modified",
                    'U' => "untracked",
                    'I' => "ignored",
                    'C' => "conflicted",
                    _ => "changed",
                })
                .collect();
            words.join(", ")
        };
        block = block.child(fact_row("File", state, 260.0, p));
    }

    if let Some(commit) = repo
        .file
        .as_ref()
        .and_then(|f| f.last_commit.as_ref())
        .or(repo.last_commit.as_ref())
    {
        let short: String = commit.hash.chars().take(7).collect();
        let summary = if commit.author.is_empty() {
            format!("{short} · {}", commit.subject)
        } else {
            format!("{short} · {} ({})", commit.subject, commit.author)
        };
        block = block.child(fact_row("Last commit", summary, 260.0, p));
    }

    if let Some(remote) = repo.remotes.first() {
        block = block.child(fact_row(
            "Remote",
            format!("{} ({})", remote.name, remote.url),
            260.0,
            p,
        ));
    }

    block
}

fn permissions_section(c: &Tcx, p: &Palette, props: &EntryProps, width: f32) -> El {
    let tid = c.tid;
    let sd = &c.v.side_data;
    let symlink = props.kind == "symlink";
    let mut block = col()
        .key(c.k("pane-permissions-section"))
        .w_full()
        .min_w(0.0)
        .gap(6.0);
    block = block.child(text("PERMISSIONS").font(SECTION).color(p.muted));
    block = block.child(fact_row(
        "Mode",
        format!(
            "{}  {}",
            EntryProps::symbolic_mode(sd.perm_mode, &props.kind),
            EntryProps::octal_mode(sd.perm_mode)
        ),
        width,
        p,
    ));
    if c.s.is_source_view_as(&c.v.source) {
        return block.child(
            para(
                "Editing permissions is disabled in View-as mode (visibility only).",
                SMALL,
                p.muted,
            )
            .key(c.k("perms-view-as-readonly")),
        );
    }

    let is_local = c.v.source == Some(Source::Local);
    for (who, bits) in [
        ("Owner", [("R", 0o400u32), ("W", 0o200), ("X", 0o100)]),
        ("Group", [("R", 0o040), ("W", 0o020), ("X", 0o010)]),
        ("Others", [("R", 0o004), ("W", 0o002), ("X", 0o001)]),
        (
            "Special",
            [("Setuid", 0o4000), ("Setgid", 0o2000), ("Sticky", 0o1000)],
        ),
    ] {
        let mut perm_row = row().w_full().min_w(0.0).gap(6.0).items_center().child(
            text(who)
                .font(SMALL)
                .color(p.muted)
                .w(if width < 200.0 { 45.0 } else { 64.0 }),
        );
        for (bit_label, bit) in bits {
            let active = (sd.perm_mode & bit) != 0;
            let key = c.k(&format!("perm-bit-{who}-{bit_label}"));
            let mut chip = row()
                .key(key)
                .px(8.0)
                .h(26.0)
                .items_center()
                .radius(RADIUS_BTN)
                .fill(if active { p.accent_tint } else { p.surface2 })
                .border(1.0, if active { p.accent_line } else { p.border })
                .role("checkbox")
                .label(format!("{who} {bit_label}"))
                .checked(active)
                .child(text(bit_label).font(SMALL).color(if active {
                    p.accent_text
                } else {
                    p.muted
                }));
            if !symlink && !sd.perm_busy {
                chip = chip
                    .focusable(true)
                    .press_on_return()
                    .on_press(act(tid, move |s: &mut AppState| s.toggle_perm_bit(bit)));
            }
            perm_row = perm_row.child(chip);
        }
        block = block.child(perm_row);
    }

    if !symlink && !is_local && props.kind == "dir" {
        let recursive = sd.perm_recursive;
        let mut rec_chip = row()
            .key(c.k("perm-recursive"))
            .px(8.0)
            .h(26.0)
            .items_center()
            .radius(RADIUS_BTN)
            .fill(if recursive { p.accent_tint } else { p.surface2 })
            .border(1.0, if recursive { p.accent_line } else { p.border })
            .role("checkbox")
            .label("Apply recursively")
            .checked(recursive)
            .child(
                text(if recursive {
                    "Recursive: On"
                } else {
                    "Recursive: Off"
                })
                .font(SMALL)
                .color(if recursive { p.accent_text } else { p.muted }),
            );
        if !sd.perm_busy {
            rec_chip = rec_chip
                .focusable(true)
                .press_on_return()
                .on_press(act(tid, |s: &mut AppState| s.toggle_perm_recursive()));
        }
        block = block.child(row().w_full().min_w(0.0).child(rec_chip));
    }

    if !symlink {
        block = block.child(
            row()
                .w_full()
                .min_w(0.0)
                .gap(6.0)
                .items_center()
                .child(
                    field(
                        &c.k("perm-octal-input"),
                        "Octal mode",
                        "0644",
                        &sd.perm_octal,
                        p,
                    )
                    .w(78.0)
                    .on_edit(move |s: &mut AppState| {
                        s.focus_tab(tid);
                        &mut s.cur_mut().side_data.perm_octal
                    }),
                )
                .child(
                    button(&c.k("perm-apply-mode"), "Apply mode", Kind::Secondary, p)
                        .on_press(act(tid, |s: &mut AppState| s.apply_perm_mode())),
                ),
        );
    }

    let owner_display = props.owner.clone().unwrap_or_else(|| props.uid.to_string());
    let group_display = props.group.clone().unwrap_or_else(|| props.gid.to_string());
    block = block.child(fact_row(
        "Owner / Group",
        format!("{owner_display} : {group_display}"),
        width,
        p,
    ));

    if !symlink && !is_local {
        block = block.child(
            row()
                .w_full()
                .min_w(0.0)
                .gap(6.0)
                .items_center()
                .child(
                    field(
                        &c.k("perm-owner-input"),
                        "Owner",
                        "owner",
                        &sd.perm_owner,
                        p,
                    )
                    .grow(1.0)
                    .min_w(0.0)
                    .on_edit(move |s: &mut AppState| {
                        s.focus_tab(tid);
                        &mut s.cur_mut().side_data.perm_owner
                    }),
                )
                .child(
                    field(
                        &c.k("perm-group-input"),
                        "Group",
                        "group",
                        &sd.perm_group,
                        p,
                    )
                    .grow(1.0)
                    .min_w(0.0)
                    .on_edit(move |s: &mut AppState| {
                        s.focus_tab(tid);
                        &mut s.cur_mut().side_data.perm_group
                    }),
                ),
        );
        block = block.child(
            row().w_full().min_w(0.0).child(
                button(
                    &c.k("perm-apply-owner-group"),
                    "Apply owner / group",
                    Kind::Secondary,
                    p,
                )
                .on_press(act(tid, |s: &mut AppState| s.apply_perm_owner_group())),
            ),
        );
    }

    if let Some(status) = &sd.perm_status {
        block = block.child(para(status.clone(), SMALL, p.ok).wrap_anywhere());
    }
    if let Some(error) = &sd.perm_error {
        block = block.child(para(error.clone(), SMALL, p.danger).wrap_anywhere());
    }

    block
}
