//! View and controls for the preview and properties panel.

use fd_client::format_bytes;
use rune::{
    Cursor, Drag, El, HasPopup, Key, Orientation, Phase, ScrollSpec, Tx, col, el, row, text,
};

use crate::config::{SidePanelLayout, SidePanelPosition};
use crate::format::fmt_date;
use crate::icons;
use crate::panelbar::item;
use crate::state::{AppState, Pane, PanelMenu, ViewData};
use crate::theme::{CELL_BOLD, Palette, SMALL, TABLE_HEAD_H};
use crate::ui::{Tcx, act, line, para, tool};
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
    let mut details = col().w_full().gap(4.0).px(12.0).py(10.0);
    let fact = |label: &str, value: String| {
        row()
            .w_full()
            .gap(10.0)
            .child(text(label).font(SMALL).color(p.muted).w(if width < 200.0 {
                45.0
            } else {
                80.0
            }))
            .child(
                para(value, SMALL, p.fg)
                    .grow(1.0)
                    .min_w(0.0)
                    .wrap_anywhere(),
            )
    };
    match entry {
        Some(e) => {
            details = details.child(fact(
                "Kind",
                if e.is_dir { "Folder" } else { "File" }.to_owned(),
            ));
            if preview_meta.is_none() {
                if let Some(bytes) = e.display_size() {
                    details = details.child(fact("Size", format_bytes(bytes)));
                    if let Some(at) = e.size_scanned_at {
                        details = details.child(fact("As of", fmt_date(at)));
                    }
                }
                details = details.child(fact("Modified", fmt_date(e.mtime_ms)));
            }
            if mode == Pane::Properties {
                details = details.child(fact("Path", e.path.clone()));
            }
        }
        None => {
            details = if mode == Pane::Preview {
                details.child(para("Select a file to preview", SMALL, p.muted))
            } else {
                details
                    .child(fact("Items", c.v.entries.len().to_string()))
                    .child(fact("Path", c.v.current_path.clone()))
            };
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
