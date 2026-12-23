//! The header of a file panel (`.fp-bar`): two rows of 44 points on `--surface-2`.
//!
//! Row 1 holds the grip, Back, Forward, Up, the address bar, Refresh, Split and Close. Row 2
//! holds New, View, Search, Star and More on the left, and the Preview and Properties toggles
//! on the right. The menus that these buttons open also live here.

use rune::tok::motion;
use rune::{
    Align, Color, Cx, Drag, El, Phase, ScrollSpec, Tx, col, edit_access, el, row, text, text_input,
};

use crate::icons::{self, glyph};
use crate::local_fs;
use crate::state::{AppState, Pane, PanelMenu, SortKey, Source, Tab};
use crate::theme::{
    BAR_ROW_H, CELL, CELL_BOLD, H2, Palette, RADIUS, RADIUS_BTN, SMALL, TOOL_H, TOUCH,
};
use crate::ui::{Tcx, act, line, nav_icon, tab_title, tool};
use crate::workspace::{BAR_HEIGHT, Panel, PanelId, TabEntry};

/// A panel narrower than this drops Back, Forward and Split from its first row.
const NARROW: f32 = 430.0;
/// Height of the strip of tab chips that a panel with several tabs shows above its bar.
pub(crate) const CHIPS_H: f32 = 32.0;

/// The width of a panel as the last frame laid it out. A phone panel fills the window.
pub(crate) fn panel_width(s: &AppState, panel: PanelId) -> Option<f32> {
    s.geometry()
        .panels
        .iter()
        .find(|(id, _)| *id == panel)
        .map(|(_, r)| r[2])
}

fn narrow(c: &Tcx, panel: PanelId) -> bool {
    c.phone || panel_width(c.s, panel).is_some_and(|w| w < NARROW)
}

/// The press of a tab or of a grip: it starts a drag that can dock, move or tear off the tab.
fn drag_tab(tid: u64) -> impl Fn(&mut AppState, &mut Drag, &mut Tx) + 'static {
    move |s: &mut AppState, d: &mut Drag, _tx: &mut Tx| {
        let [x, y] = d.window_point();
        match d.phase {
            Phase::Down => s.tab_drag_start(tid, x, y),
            Phase::Move => s.tab_drag_move(x, y, d.dx, d.dy),
            Phase::Up => s.tab_drag_end(x, y, d.cancelled(), d.screen_point()),
        }
    }
}

/// A toolbar button: an icon in a square, quiet until the pointer is over it. `on` marks an
/// open menu or a pane that is shown. A button without a press (`None`) is dimmed.
type Press = Box<dyn Fn(&mut AppState)>;

fn icon_btn(
    key: String,
    label: &str,
    mark: &'static rune::Icon,
    on: bool,
    size: f32,
    press: Option<Press>,
    p: &Palette,
) -> El {
    let mut b = tool(&key, label, Some(mark), false, size, on, p);
    match press {
        Some(f) => b = b.on_press(move |s: &mut AppState| f(s)),
        None => b = b.dim(0.4),
    }
    b
}

/// A toolbar button that opens a menu: the icon and a small caret.
fn menu_btn(
    key: String,
    label: &str,
    mark: &'static rune::Icon,
    on: bool,
    h: f32,
    p: &Palette,
) -> El {
    row()
        .key(key)
        .role("button")
        .label(label)
        .h(h)
        .w(h + 16.0)
        .gap(2.0)
        .items_center()
        .justify_center()
        .radius(RADIUS_BTN)
        .fill(if on {
            p.accent_tint
        } else {
            Color::TRANSPARENT
        })
        .hover_fill(if on { p.accent_tint } else { p.surface3 })
        .motion(motion::SNAPPY)
        .child(glyph(mark, 16.0, if on { p.accent_text } else { p.fg }))
        .child(glyph(
            &icons::CHEVRON_DOWN,
            12.0,
            if on { p.accent_text } else { p.muted },
        ))
}

/// The header of a panel.
pub(crate) fn panel_bar(c: &Tcx, panel: &Panel, kind: Tab, p: &Palette) -> El {
    let mut bar = col()
        .key(format!("bar-{}", panel.id))
        .w_full()
        .fill(p.surface2);
    if panel.tabs.len() > 1 {
        bar = bar.child(chips(c, panel, p));
    }
    bar = bar.child(first_row(c, panel, kind, p));
    if kind == Tab::Browse {
        bar = bar.child(tools_row(c, panel, p));
        if c.v.search_open {
            bar = bar.child(search_row(c, p));
        }
    }
    bar
}

/// The tab chips of a panel that holds more than one tab.
fn chips(c: &Tcx, panel: &Panel, p: &Palette) -> El {
    let mut strip = row()
        .key(format!("tabs-{}", panel.id))
        .w_full()
        .h(CHIPS_H)
        .px(8.0)
        .gap(6.0)
        .items_center();
    let lit = c.s.ws.focus == panel.id;
    for (i, t) in panel.tabs.iter().enumerate() {
        strip = strip.child(tab_chip(c.s, p, t, i == panel.active, lit));
    }
    strip
}

fn tab_chip(s: &AppState, p: &Palette, t: &TabEntry, active: bool, lit: bool) -> El {
    let tid = t.id;
    let fg = if active { p.accent_text } else { p.fg_soft };
    let mut chip = row()
        .key(format!("ptab-{tid}"))
        .role("tab")
        .label(tab_title(s, tid, t.kind))
        .h(26.0)
        .px(8.0)
        .gap(6.0)
        .items_center()
        .radius(RADIUS_BTN)
        .fill(if active {
            p.accent_tint
        } else {
            Color::TRANSPARENT
        })
        .border(
            1.0,
            if active && lit {
                p.accent_line
            } else {
                Color::TRANSPARENT
            },
        )
        .on_drag(drag_tab(tid))
        .child(glyph(nav_icon(t.kind), 14.0, fg))
        .child(line(tab_title(s, tid, t.kind), CELL, fg));
    if active && s.can_pop_out() {
        chip = chip.child(
            chip_icon(
                &format!("popout-{tid}"),
                "Open in a new window",
                &icons::EXTERNAL,
                p,
            )
            .on_press(move |s: &mut AppState| s.pop_out(tid)),
        );
    }
    chip.child(
        chip_icon(&format!("close-{tid}"), "Close tab", &icons::CLOSE, p)
            .on_press(move |s: &mut AppState| s.close_tab(tid)),
    )
}

fn chip_icon(key: &str, label: &str, mark: &'static rune::Icon, p: &Palette) -> El {
    row()
        .key(key)
        .role("button")
        .label(label)
        .w(22.0)
        .h(22.0)
        .radius(11.0)
        .items_center()
        .justify_center()
        .hover_fill(p.surface3)
        .motion(motion::SNAPPY)
        .child(glyph(mark, 14.0, p.muted))
}

/// Row 1: grip, history, Up, the address bar or the title, then Refresh, Split and Close.
fn first_row(c: &Tcx, panel: &Panel, kind: Tab, p: &Palette) -> El {
    let (tid, pid) = (c.tid, panel.id);
    let size = if c.phone { TOUCH - 4.0 } else { TOOL_H };
    let slim = narrow(c, pid);
    let mut r = row()
        .key(format!("strip-{pid}"))
        .w_full()
        .h(BAR_ROW_H)
        .px(if c.phone { 6.0 } else { 8.0 })
        .gap(2.0)
        .items_center();
    if !c.phone {
        // the grip drags the panel: it docks beside another panel or leaves for a window
        r = r.child(
            row()
                .key(format!("grip-{pid}"))
                .role("button")
                .label("Move panel")
                .w(20.0)
                .h(size)
                .items_center()
                .justify_center()
                .on_drag(drag_tab(tid))
                .child(glyph(&icons::GRIP, 16.0, p.muted)),
        );
    }
    let v = c.v;
    if kind.is_data() {
        if !slim {
            r = r.child(icon_btn(
                c.k("btn-back"),
                "Back",
                &icons::BACK,
                false,
                size,
                v.can_back()
                    .then(|| Box::new(act(tid, |s: &mut AppState| s.go_back())) as Press),
                p,
            ));
            r = r.child(icon_btn(
                c.k("btn-forward"),
                "Forward",
                &icons::FORWARD,
                false,
                size,
                v.can_forward()
                    .then(|| Box::new(act(tid, |s: &mut AppState| s.go_forward())) as Press),
                p,
            ));
        }
        r = r.child(
            tool(
                &c.k("btn-up"),
                "Up",
                Some(&icons::UP),
                false,
                size,
                false,
                p,
            )
            .on_press(act(tid, |s: &mut AppState| s.go_up())),
        );
    }
    r = r.child(if kind == Tab::Browse {
        address_bar(c, panel.id, p)
    } else {
        title(c, kind, p)
    });
    if !matches!(kind, Tab::Settings | Tab::AddServer) {
        r = r.child(
            tool(
                &c.k("btn-refresh"),
                "Refresh",
                Some(&icons::REFRESH),
                false,
                size,
                false,
                p,
            )
            .on_press(act(tid, |s: &mut AppState| s.refresh())),
        );
    }
    if !slim {
        r = r.child(
            tool(
                &c.k("btn-split"),
                "Split",
                Some(&icons::SPLIT),
                false,
                size,
                false,
                p,
            )
            .on_press(move |s: &mut AppState| s.split_panel(pid)),
        );
    }
    if c.s.ws.panels.len() > 1 {
        r = r.child(
            tool(
                &c.k("btn-close"),
                "Close panel",
                Some(&icons::CLOSE),
                false,
                size,
                false,
                p,
            )
            .on_press(move |s: &mut AppState| s.close_panel(pid)),
        );
    }
    r
}

/// The title of a panel that is not a file list: its icon and name, and the node it reads.
fn title(c: &Tcx, kind: Tab, p: &Palette) -> El {
    let mut t = row()
        .grow(1.0)
        .min_w(0.0)
        .gap(8.0)
        .px(4.0)
        .items_center()
        .child(glyph(nav_icon(kind), 16.0, p.fg))
        .child(line(
            match kind {
                Tab::AddServer => "Add Server",
                Tab::Pressure => "Live disks",
                other => other.label(),
            },
            H2,
            p.fg,
        ));
    if kind.is_data()
        && let Some(node) = &c.v.selected_node
    {
        t = t.child(line(node, SMALL, p.muted).shrink());
    }
    if c.v.busy() {
        t = t.child(text("Loading…").font(SMALL).color(p.muted));
    }
    t
}

/// The address bar: the node with a picker, then the path as pressable parts, or a text
/// field while the user types.
fn address_bar(c: &Tcx, pid: PanelId, p: &Palette) -> El {
    let (tid, v) = (c.tid, c.v);
    let h = if c.phone { TOUCH - 4.0 } else { TOOL_H };
    if v.editing_address {
        return text_input(&v.address, CELL)
            .key(c.k("input-address"))
            .label("Address")
            .color(p.fg)
            .single_line()
            .align_y(Align::Center)
            .grow(1.0)
            .min_w(0.0)
            .h(h)
            .px(10.0)
            .radius(RADIUS_BTN)
            .fill(p.surface)
            .border(1.0, p.accent_line)
            .on_edit(edit_access(move |s: &mut AppState| s.address_mut(tid)))
            .on_submit(move |s: &mut AppState, _tx: &mut Tx| {
                s.focus_tab(tid);
                s.submit_address();
            });
    }
    let node = match &v.source {
        Some(Source::Local) => c.s.device.name.clone(),
        _ => v.selected_node.clone().unwrap_or_else(|| "Node".to_owned()),
    };
    let trail = local_fs::crumbs(&v.current_path, "/");
    let keep = if c.phone { 3 } else { 5 };
    let mut shown: Vec<Option<(usize, &local_fs::Crumb)>> = Vec::new();
    if trail.len() > keep {
        shown.push(Some((0, &trail[0])));
        shown.push(None);
        let from = trail.len() - (keep - 2);
        shown.extend(trail.iter().enumerate().skip(from).map(Some));
    } else {
        shown.extend(trail.iter().enumerate().map(Some));
    }
    let last = trail.len() - 1;
    let open = c.s.panel_menu == Some((pid, PanelMenu::Node));
    let mut bar = row()
        .key(c.k("crumbs"))
        .grow(1.0)
        .min_w(0.0)
        .h(h)
        .px(4.0)
        .gap(1.0)
        .items_center()
        .radius(RADIUS_BTN)
        .fill(p.surface)
        .child(
            row()
                .key(c.k("addr-node"))
                .role("button")
                .label("Pick a node")
                .h(h - 8.0)
                .px(6.0)
                .gap(3.0)
                .items_center()
                .radius(4.0)
                .fill(if open {
                    p.accent_tint
                } else {
                    Color::TRANSPARENT
                })
                .hover_fill(p.surface3)
                .motion(motion::SNAPPY)
                .on_press(act(tid, move |s: &mut AppState| {
                    s.toggle_menu(pid, PanelMenu::Node)
                }))
                .child(line(&node, CELL_BOLD, p.fg))
                .child(glyph(&icons::CHEVRON_DOWN, 12.0, p.muted)),
        )
        .child(el().w(6.0));
    for (n, item) in shown.into_iter().enumerate() {
        if n > 1 {
            bar = bar.child(glyph(&icons::CHEVRON_RIGHT, 12.0, p.muted));
        }
        bar = match item {
            None => bar.child(text("…").font(CELL).color(p.muted)),
            Some((i, crumb)) => {
                let path = crumb.path.clone();
                let label = crumb_label(i, crumb);
                bar.child(
                    row()
                        .key(c.k(&format!("crumb-{i}")))
                        .role("button")
                        .label(&crumb.label)
                        .h(h - 8.0)
                        .px(6.0)
                        .items_center()
                        .radius(4.0)
                        .shrink()
                        .min_w(0.0)
                        .hover_fill(p.surface3)
                        .motion(motion::SNAPPY)
                        .on_press(act(tid, move |s: &mut AppState| s.open_dir(path.clone())))
                        .child(line(
                            &label,
                            if i == last { CELL_BOLD } else { CELL },
                            if i == last { p.fg } else { p.fg_soft },
                        )),
                )
            }
        };
    }
    bar.child(
        el().key(c.k("addr-edit"))
            .role("button")
            .label("Edit the address")
            .grow(1.0)
            .h_full()
            .min_w(8.0)
            .on_press(act(tid, |s: &mut AppState| s.edit_address())),
    )
}

/// Row 2: New, View, Search, Star and More on the left, Preview and Properties on the right.
fn tools_row(c: &Tcx, panel: &Panel, p: &Palette) -> El {
    let (tid, pid) = (c.tid, panel.id);
    let size = if c.phone { TOUCH - 4.0 } else { TOOL_H };
    let menu = c.s.panel_menu;
    let open = |m: PanelMenu| menu == Some((pid, m));
    let starred = c.s.is_bookmarked() && c.s.ws.focus == pid;
    let starred = starred || {
        // a panel that is not in focus reads its own folder
        let v = c.v;
        v.source.as_ref().is_some_and(|src| {
            c.s.config.bookmarks.iter().any(|b| {
                b.source == *src
                    && b.path == v.current_path
                    && (b.node.is_none() || b.node == v.selected_node)
            })
        })
    };
    row()
        .key(c.k("actions"))
        .w_full()
        .h(BAR_ROW_H)
        .px(if c.phone { 6.0 } else { 8.0 })
        .gap(2.0)
        .items_center()
        .child(
            menu_btn(
                format!("add-{pid}"),
                "New",
                &icons::FILE_PLUS,
                open(PanelMenu::New),
                size,
                p,
            )
            .on_press(act(tid, move |s: &mut AppState| {
                s.toggle_menu(pid, PanelMenu::New)
            })),
        )
        .child(
            menu_btn(
                c.k("btn-view"),
                "View",
                &icons::LIST,
                open(PanelMenu::View),
                size,
                p,
            )
            .on_press(act(tid, move |s: &mut AppState| {
                s.toggle_menu(pid, PanelMenu::View)
            })),
        )
        .child(
            tool(
                &c.k("btn-search"),
                "Search",
                Some(&icons::SEARCH),
                false,
                size,
                c.v.search_open,
                p,
            )
            .on_press(act(tid, |s: &mut AppState| s.toggle_search())),
        )
        .child(
            tool(
                &c.k("btn-star"),
                if starred { "Remove star" } else { "Star" },
                Some(if starred {
                    &icons::STAR_FILLED
                } else {
                    &icons::STAR
                }),
                false,
                size,
                starred,
                p,
            )
            .on_press(act(tid, |s: &mut AppState| s.toggle_bookmark())),
        )
        .child(
            tool(
                &c.k("btn-more"),
                "More",
                Some(&icons::ELLIPSIS),
                false,
                size,
                open(PanelMenu::More),
                p,
            )
            .on_press(act(tid, move |s: &mut AppState| {
                s.toggle_menu(pid, PanelMenu::More)
            })),
        )
        .child(el().grow(1.0))
        .child(
            tool(
                &c.k("btn-preview"),
                "Preview",
                Some(&icons::EYE),
                false,
                size,
                c.v.visible_pane() == Pane::Preview,
                p,
            )
            .press_on_return()
            .on_press(act(tid, |s: &mut AppState| s.toggle_pane(Pane::Preview))),
        )
        .child(
            tool(
                &c.k("btn-properties"),
                "Properties",
                Some(&icons::INFO),
                false,
                size,
                c.v.visible_pane() == Pane::Properties,
                p,
            )
            .press_on_return()
            .on_press(act(tid, |s: &mut AppState| s.toggle_pane(Pane::Properties))),
        )
}

/// The inline filter bar that Search opens.
fn search_row(c: &Tcx, p: &Palette) -> El {
    let tid = c.tid;
    row()
        .key(c.k("search-row"))
        .w_full()
        .h(BAR_ROW_H)
        .px(8.0)
        .items_center()
        .child(
            text_input(&c.v.filter, CELL)
                .key(c.k("input-filter"))
                .label("Filter")
                .placeholder("Filter this folder", p.muted)
                .color(p.fg)
                .single_line()
                .align_y(Align::Center)
                .grow(1.0)
                .min_w(0.0)
                .h(if c.phone { TOUCH - 4.0 } else { TOOL_H })
                .px(10.0)
                .radius(RADIUS_BTN)
                .fill(p.surface)
                .on_edit(edit_access(move |s: &mut AppState| s.filter_mut(tid))),
        )
}

// ---- the menus ---------------------------------------------------------------

pub(crate) fn item(
    key: String,
    label: &str,
    mark: &'static rune::Icon,
    on: bool,
    p: &Palette,
) -> El {
    row()
        .key(key)
        .role("button")
        .label(label)
        .w_full()
        .h(36.0)
        .px(10.0)
        .gap(8.0)
        .items_center()
        .radius(RADIUS_BTN)
        .hover_fill(p.surface3)
        .motion(motion::SNAPPY)
        .child(glyph(mark, 14.0, if on { p.accent_text } else { p.muted }))
        .child(line(label, CELL, p.fg).grow(1.0))
        .child(if on {
            glyph(&icons::CHECK, 14.0, p.accent_text)
        } else {
            el().w(14.0)
        })
}

/// The text of a crumb. The first one is the root: `/`, or a Windows drive such as `C:\`.
pub(crate) fn crumb_label(index: usize, crumb: &local_fs::Crumb) -> String {
    if index > 0 {
        return crumb.label.clone();
    }
    if crumb.label.ends_with(':') {
        format!("{}\\", crumb.label)
    } else if crumb.path == "/" || crumb.label == "/" {
        "/".to_owned()
    } else {
        crumb.label.clone()
    }
}

/// The widest menu card, and the gap that it keeps from the edge of its panel.
const MENU_W: f32 = 220.0;
const MENU_MIN_W: f32 = 120.0;
const MENU_EDGE: f32 = 6.0;

/// A layer over the whole window, behind the open menu card. A press anywhere outside the card
/// closes the menu: in the header, the sidebar, the drawer or any panel.
pub(crate) fn menu_backdrop(s: &AppState) -> Option<El> {
    s.panel_menu?;
    Some(
        el().key("menu-backdrop")
            .pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0))
            .on_press(|s: &mut AppState| s.panel_menu = None),
    )
}

/// The open menu as a card in window coordinates, over its panel as the last frame laid it out.
pub(crate) fn menu_overlay(
    s: &AppState,
    cx: &Cx<AppState>,
    p: &Palette,
    phone: bool,
) -> Option<El> {
    let (panel, kind) = s.panel_menu?;
    let rect = s
        .geometry()
        .panels
        .iter()
        .find(|(id, _)| *id == panel)
        .map(|(_, r)| *r)?;
    let tab = s.ws.panel(panel)?.active_tab()?;
    let v = s.view_of(tab.id);
    let tid = tab.id;
    let narrow = phone || rect[2] < NARROW;
    let chips_h = if s.ws.panel(panel).is_some_and(|x| x.tabs.len() > 1) {
        CHIPS_H
    } else {
        0.0
    };
    let size = if phone { TOUCH - 4.0 } else { TOOL_H };
    let item_h = if phone { 44.0 } else { 36.0 };
    let card_w = (rect[2] - 16.0).clamp(MENU_MIN_W, MENU_W);
    let mut menu = col()
        .key(format!("menu-{panel}"))
        .w(card_w)
        .gap(1.0)
        .padding(4.0)
        .radius(RADIUS)
        .fill(p.surface2)
        .border(1.0, p.border_strong)
        .scroll(ScrollSpec::default());
    let x = match kind {
        PanelMenu::New => 8.0,
        PanelMenu::View => 8.0 + size + 18.0,
        PanelMenu::More => 8.0 + 2.0 * (size + 18.0) + 2.0 * (size + 2.0),
        PanelMenu::Node => {
            let lead = if phone { 0.0 } else { 22.0 };
            let hist = if narrow { 0.0 } else { 2.0 * (size + 2.0) };
            8.0 + lead + hist + size + 2.0
        }
        PanelMenu::SidePanelPosition => {
            let anchor = cx.window_layout(&format!("pane-position-{tid}"))?;
            return Some(crate::side_panel::position_menu(
                menu, v, tid, rect, anchor, card_w, p,
            ));
        }
    };
    let top = match kind {
        PanelMenu::Node => chips_h + BAR_ROW_H - 4.0,
        _ => chips_h + BAR_HEIGHT - 4.0,
    };
    match kind {
        PanelMenu::SidePanelPosition => unreachable!(),
        PanelMenu::New => {
            // a view that is open already is not offered again (web `dedupeViews`)
            let open: Vec<Tab> =
                s.ws.panels
                    .iter()
                    .flat_map(|q| q.tabs.iter().map(|t| t.kind))
                    .collect();
            let view_as =
                s.ws.panel(panel)
                    .and_then(Panel::active_tab)
                    .is_some_and(|t| s.is_source_view_as(&s.view_of(t.id).source));
            for k in Tab::ALL
                .into_iter()
                .filter(|k| *k != Tab::Settings)
                .filter(|k| !(view_as && *k == Tab::Cleanup))
                .filter(|k| {
                    !(matches!(k, Tab::Storage | Tab::Jobs | Tab::Nodes | Tab::Events)
                        && open.contains(k))
                })
            {
                menu = menu.child(
                    item(
                        format!("add-{panel}-{}", k.key()),
                        match k {
                            Tab::Browse => "Files",
                            Tab::Pressure => "Live disks",
                            other => other.label(),
                        },
                        nav_icon(k),
                        false,
                        p,
                    )
                    .h(item_h)
                    .on_press(move |s: &mut AppState| s.open_panel(panel, k)),
                );
            }
        }
        PanelMenu::View => {
            for (key, label, to) in [
                ("view-sort-name", "Sort by name", SortKey::Name),
                ("view-sort-size", "Sort by size", SortKey::Size),
                ("view-sort-modified", "Sort by modified", SortKey::Modified),
            ] {
                menu = menu.child(
                    item(key.to_owned(), label, &icons::LIST, v.sort == to, p)
                        .h(item_h)
                        .on_press(act(tid, move |s: &mut AppState| {
                            s.sort_by(to);
                            s.panel_menu = None;
                        })),
                );
            }
            menu = menu.child(
                item(
                    "view-hidden".to_owned(),
                    "Show hidden files",
                    &icons::EYE,
                    v.show_hidden,
                    p,
                )
                .h(item_h)
                .on_press(act(tid, |s: &mut AppState| {
                    s.toggle_hidden();
                    s.panel_menu = None;
                })),
            );
        }
        PanelMenu::More => {
            if s.can_pop_out() {
                menu = menu.child(
                    item(
                        "more-window".to_owned(),
                        "Open in a new window",
                        &icons::EXTERNAL,
                        false,
                        p,
                    )
                    .h(item_h)
                    .on_press(move |s: &mut AppState| {
                        s.panel_menu = None;
                        s.pop_out(tid);
                    }),
                );
            }
            menu = menu
                .child(
                    item(
                        "more-refresh".to_owned(),
                        "Refresh",
                        &icons::REFRESH,
                        false,
                        p,
                    )
                    .h(item_h)
                    .on_press(act(tid, |s: &mut AppState| {
                        s.panel_menu = None;
                        s.refresh();
                    })),
                )
                .child(
                    item(
                        "more-split".to_owned(),
                        "Split panel",
                        &icons::SPLIT,
                        false,
                        p,
                    )
                    .h(item_h)
                    .on_press(move |s: &mut AppState| {
                        s.panel_menu = None;
                        s.split_panel(panel);
                    }),
                );
        }
        PanelMenu::Node => {
            let here = (&v.source, v.selected_node.as_deref());
            menu = menu.child(
                item(
                    "node-pick-local".to_owned(),
                    &s.device.name,
                    &icons::LAPTOP,
                    *here.0 == Some(Source::Local),
                    p,
                )
                .h(item_h)
                .on_press(act(tid, |s: &mut AppState| {
                    s.panel_menu = None;
                    let home = s.local_home.clone();
                    s.open_local(&home);
                })),
            );
            for server in &s.config.servers {
                let Some(live) = s.servers_live.get(&server.id) else {
                    continue;
                };
                for node in &live.nodes {
                    let (sid, name) = (server.id.clone(), node.name.clone());
                    let on = *here.0 == Some(Source::Server(server.id.clone()))
                        && here.1 == Some(node.name.as_str());
                    menu = menu.child(
                        item(
                            format!("node-pick-{}-{}", server.id, node.name),
                            &format!("{} / {}", server.name, node.name),
                            &icons::SERVER,
                            on,
                            p,
                        )
                        .h(item_h)
                        .on_press(act(tid, move |s: &mut AppState| {
                            s.panel_menu = None;
                            s.open_node(&sid, &name);
                        })),
                    );
                }
            }
        }
    }
    // Keep the menu card inside its panel and window bounds on resize, scrolling only the list
    // when taller than available space (mo-phk571).
    let win_h = s.geometry().window[3];
    let x = x.min(rect[2] - card_w - MENU_EDGE).max(MENU_EDGE);
    let abs_y = rect[1] + top;
    let (y, max_h) = if win_h > 0.0 {
        let below = (win_h - abs_y - MENU_EDGE).max(0.0);
        if below < 160.0 && abs_y > below {
            let max_h = (abs_y - MENU_EDGE).max(120.0);
            let y = (win_h - max_h - MENU_EDGE).max(MENU_EDGE);
            (y, max_h)
        } else {
            (abs_y, below.max(120.0))
        }
    } else {
        (abs_y, 360.0)
    };
    Some(menu.max_h(max_h).absolute(rect[0] + x, y))
}
