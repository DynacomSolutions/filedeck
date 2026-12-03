//! The Rune view. Colours and sizes come from [`crate::theme`].
//!
//! Narrow screens get a bottom navigation bar, wide screens get a sidebar.
//! Safe areas and the keyboard inset move the content, never hide it.

use std::collections::BTreeMap;

use fd_client::format_bytes;
use rune::tok::motion;
use rune::{
    Align, Color, Cx, Drag, El, Icon, Phase, ScrollSpec, Tx, col, el, row, text, text_input,
};

use crate::icons::{self, glyph};
use crate::local::{self, Control};
use crate::state::{AppState, Conn, Source, Tab, ViewData};
use crate::theme::{
    self, BODY, H1, H2, NAV, Palette, RADIUS, RADIUS_BTN, SECTION, SIDEBAR_WIDTH, SMALL,
    TABLET_SHORT_SIDE, TOUCH, WIDE_BREAKPOINT,
};
use crate::workspace::{
    Axis, DropTarget, Geometry, Node, Panel, PanelId, STRIP_HEIGHT, Side, TabId,
};

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Primary,
    Secondary,
    Danger,
}

fn button(key: &str, label: &str, kind: Kind, p: &Palette) -> El {
    icon_button(key, label, None, kind, p)
}

/// A button with an optional icon before its label.
fn icon_button(key: &str, label: &str, mark: Option<&'static Icon>, kind: Kind, p: &Palette) -> El {
    let (fill, fg, edge) = match kind {
        Kind::Primary => (p.accent_fill, p.on_accent, p.accent_fill),
        Kind::Secondary => (p.surface2, p.fg, p.border),
        Kind::Danger => (p.surface2, p.danger, p.border),
    };
    let mut b = row()
        .key(key)
        .role("button")
        .label(label)
        .h(TOUCH)
        .px(16.0)
        .gap(8.0)
        .radius(RADIUS_BTN)
        .fill(fill)
        .border(1.0, edge)
        .items_center()
        .justify_center()
        .motion(motion::SNAPPY);
    if let Some(i) = mark {
        b = b.child(glyph(i, 18.0, fg));
    }
    b.child(text(label).font(BODY).color(fg))
}

fn card(p: &Palette) -> El {
    col()
        .w_full()
        .min_w(0.0)
        .gap(10.0)
        .padding(16.0)
        .radius(RADIUS)
        .fill(p.surface)
        .border(1.0, p.border)
}

/// The icon of a navigation tab.
fn nav_icon(tab: Tab) -> &'static Icon {
    match tab.nav() {
        Tab::Devices | Tab::AddServer => &icons::DEVICES,
        Tab::Browse => &icons::FOLDER,
        Tab::Sizes => &icons::SIZES,
        Tab::Pressure => &icons::DISK,
        Tab::Cleanup => &icons::TRASH,
        Tab::Settings => &icons::SETTINGS,
    }
}

fn section_label(label: &str, p: &Palette) -> El {
    text(label.to_uppercase()).font(SECTION).color(p.muted)
}

/// Text that wraps inside its parent, and breaks inside a word only when the word alone is
/// wider than the line (a path or an address). A row that holds it must also let it
/// [`shrink`](El::shrink), or the text pushes its siblings out of the card.
fn para(label: impl Into<String>, style: rune::tok::TextStyle, color: Color) -> El {
    text(label.into())
        .font(style)
        .color(color)
        .wrap_anywhere()
        .min_w(0.0)
}

fn muted(label: impl Into<String>, p: &Palette) -> El {
    para(label, SMALL, p.muted)
}

/// A round status dot, the online and offline cue.
fn dot(color: Color) -> El {
    el().w(8.0).h(8.0).radius(4.0).fill(color)
}

/// A rounded square that holds one icon, the lead of a card or a row.
fn badge(mark: &'static Icon, size: f32, tint: Color, fg: Color) -> El {
    row()
        .w(size)
        .h(size)
        .radius(RADIUS_BTN)
        .fill(tint)
        .items_center()
        .justify_center()
        .child(glyph(mark, size * 0.55, fg))
}

fn pill(label: &str, color: Color, p: &Palette) -> El {
    row()
        .px(10.0)
        .py(3.0)
        .gap(6.0)
        .items_center()
        .radius(10.0)
        .fill(p.surface2)
        .border(1.0, color)
        .child(dot(color))
        .child(text(label).font(SMALL).color(color))
}

fn field(
    key: &str,
    label: &'static str,
    placeholder: &'static str,
    edit: &rune::TextEdit,
    p: &Palette,
) -> El {
    text_input(edit, BODY)
        .key(key)
        .label(label)
        .placeholder(placeholder, p.muted)
        .color(p.fg)
        .single_line()
        .align_y(Align::Center)
        .w_full()
        .h(TOUCH)
        .px(12.0)
        .radius(RADIUS_BTN)
        .fill(p.surface2)
        .border(1.0, p.border)
}

fn empty(title: &str, body: &str, p: &Palette) -> El {
    card(p)
        .child(para(title, H2, p.fg))
        .child(para(body, BODY, p.muted))
}

/// [`empty`] with the icon of what is missing before the title.
fn empty_with(mark: &'static Icon, title: &str, body: &str, p: &Palette) -> El {
    card(p)
        .child(
            row()
                .w_full()
                .gap(10.0)
                .items_center()
                .child(badge(mark, 40.0, p.accent_tint, p.accent_text))
                .child(para(title, H2, p.fg).grow(1.0).shrink()),
        )
        .child(para(body, BODY, p.muted))
}

/// What one tab's view functions read: the app, the tab's own data and a key suffix.
///
/// Two tabs of the same kind can be on screen at once. Element keys must stay unique, so
/// the first tab of a kind keeps the plain key and later ones add a suffix.
struct Tcx<'a> {
    s: &'a AppState,
    v: &'a ViewData,
    tid: TabId,
    sfx: String,
}

impl Tcx<'_> {
    fn k(&self, base: &str) -> String {
        format!("{base}{}", self.sfx)
    }
}

/// Runs a press on the tab it happened in: the tab takes focus first.
fn act(tid: TabId, f: impl Fn(&mut AppState) + 'static) -> impl Fn(&mut AppState) + 'static {
    move |s: &mut AppState| {
        s.focus_tab(tid);
        f(s);
    }
}

pub fn view(s: &AppState, cx: &mut Cx<AppState>) -> El {
    let dark = s.dark_override.unwrap_or_else(|| cx.system_dark());
    // the Android shell picks light or dark system bar icons from this
    s.set_drawn_dark(dark);
    let p = theme::palette(dark);
    let [top, right, bottom, left] = cx.safe_area();
    let keyboard = cx.keyboard_inset();
    let phone = cfg!(any(target_os = "android", target_os = "ios")) || s.is_mobile();
    // A phone turned sideways is wide but short: it keeps the bottom bar. Only a screen whose
    // short side reaches a tablet gets the sidebar.
    let wide = cx
        .window_layout_with("app-root", move |r| wide_enough(r[2], r[3], phone))
        .unwrap_or(!phone);

    measure(s, cx);

    // Which tabs are on screen. A narrow window shows the focused panel only.
    let shown: Vec<PanelId> = if wide {
        s.ws.panel_order()
    } else {
        vec![s.ws.focus]
    };
    let mut seen: Vec<Tab> = Vec::new();
    let mut suffix: BTreeMap<TabId, String> = BTreeMap::new();
    for id in &shown {
        if let Some(t) = s.ws.panel(*id).and_then(|p| p.active_tab()) {
            let first = !seen.contains(&t.kind.nav());
            seen.push(t.kind.nav());
            suffix.insert(
                t.id,
                if first {
                    String::new()
                } else {
                    format!("~{}", t.id)
                },
            );
        }
    }

    let status = status_bar(s, &p);

    if wide {
        let work = col()
            .grow(1.0)
            .min_w(0.0)
            .h_full()
            .pt(top)
            .pb(bottom.max(keyboard))
            .child(workspace(s, &p, &s.ws.root, &suffix, s.ws.panels.len() > 1))
            .child(status);
        let mut root = row()
            .key("app-root")
            .w_full()
            .h_full()
            .fill(p.bg)
            .child(cutout_strip("cutout-left", left, p.surface))
            .child(sidebar(s, &p, top, bottom))
            .child(work)
            .child(cutout_strip("cutout-right", right, p.bg));
        if let Some(g) = drag_ghost(s, &p) {
            root = root.child(g);
        }
        root
    } else {
        let tab = s.ws.focused_tab();
        let body = match tab {
            Some(t) => tab_content(
                s,
                &p,
                t.id,
                t.kind,
                suffix.get(&t.id).cloned().unwrap_or_default(),
                false,
                top,
            ),
            None => el(),
        };
        let mut page = col()
            .grow(1.0)
            .min_w(0.0)
            .h_full()
            .child(body)
            .child(status.px(16.0).pb(8.0));
        if keyboard > 0.0 {
            // the keyboard covers the bottom bar, so leave room for it instead
            page = page.pb(keyboard);
        } else {
            page = page.child(bottom_nav(s, &p, bottom));
        }
        row()
            .key("app-root")
            .w_full()
            .h_full()
            .fill(p.bg)
            .child(cutout_strip("cutout-left", left, p.surface))
            .child(page)
            .child(cutout_strip("cutout-right", right, p.surface))
    }
}

/// Whether a window of this size gets the sidebar layout. A phone also needs a short side of
/// a tablet, so a phone turned sideways keeps its bottom bar.
pub(crate) fn wide_enough(width: f32, height: f32, phone: bool) -> bool {
    width >= WIDE_BREAKPOINT && (!phone || width.min(height) >= TABLET_SHORT_SIDE)
}

/// The band beside a display cutout or a gesture area, filled with a surface colour so that
/// it does not show the page behind it.
fn cutout_strip(key: &str, width: f32, color: Color) -> El {
    el().key(key).w(width).h_full().fill(color)
}

/// Records the rectangles of the panels and tabs, as the last frame laid them out. A drag
/// reads them to find what is under the pointer.
fn measure(s: &AppState, cx: &Cx<AppState>) {
    let window = cx.window_layout("app-root").unwrap_or([0.0; 4]);
    let mut g = Geometry {
        window,
        ..Geometry::default()
    };
    for panel in &s.ws.panels {
        if let Some(r) = cx.window_layout(&format!("panel-{}", panel.id)) {
            g.panels.push((panel.id, r));
        }
        for t in &panel.tabs {
            if let Some(r) = cx.window_layout(&format!("ptab-{}", t.id)) {
                g.tabs.push((panel.id, t.id, r));
            }
        }
    }
    s.set_geometry(g);
}

fn status_bar(s: &AppState, p: &Palette) -> El {
    let hint = match s.drag {
        Some(d) if d.moved && d.target == Some(DropTarget::Outside) => {
            Some("Release to open this tab in a window")
        }
        _ => None,
    };
    let (msg, color) = match (hint, s.last_error.as_ref().or(s.config_error.as_ref())) {
        (Some(h), _) => (h, p.accent_text),
        (None, Some(e)) => (e.as_str(), p.danger),
        (None, None) => (s.status_message.as_str(), p.muted),
    };
    row()
        .key("status-bar")
        .w_full()
        .px(16.0)
        .py(4.0)
        .child(para(msg, SMALL, color).grow(1.0).shrink())
}

fn drag_ghost(s: &AppState, p: &Palette) -> Option<El> {
    let d = s.drag.filter(|d| d.moved)?;
    let kind = s.ws.tab(d.tab)?.kind;
    let label = tab_title(s, d.tab, kind);
    Some(
        row()
            .key("drag-ghost")
            .absolute(d.pointer.0 + 12.0, d.pointer.1 + 12.0)
            .px(12.0)
            .py(6.0)
            .radius(RADIUS_BTN)
            .fill(p.accent_fill)
            .child(text(label).font(BODY).color(p.on_accent)),
    )
}

/// The label on a tab: its view, and the node it looks at.
fn tab_title(s: &AppState, tab: TabId, kind: Tab) -> String {
    let v = s.view_of(tab);
    match (&v.selected_node, kind) {
        (Some(node), Tab::Browse | Tab::Sizes | Tab::Pressure | Tab::Cleanup) => {
            format!("{} · {node}", kind.label())
        }
        _ => kind.label().to_owned(),
    }
}

// ---- the panel tree --------------------------------------------------------

fn workspace(
    s: &AppState,
    p: &Palette,
    node: &Node,
    suffix: &BTreeMap<TabId, String>,
    many: bool,
) -> El {
    match node {
        Node::Leaf(id) => panel(s, p, *id, suffix, many),
        Node::Split {
            axis,
            ratio,
            first,
            second,
        } => {
            let a = workspace(s, p, first, suffix, many)
                .grow(*ratio)
                .min_w(0.0)
                .min_h(0.0);
            let b = workspace(s, p, second, suffix, many)
                .grow(1.0 - *ratio)
                .min_w(0.0)
                .min_h(0.0);
            match axis {
                Axis::Row => row()
                    .w_full()
                    .grow(1.0)
                    .child(a)
                    .child(el().w(1.0).h_full().fill(p.border))
                    .child(b),
                Axis::Column => col()
                    .h_full()
                    .grow(1.0)
                    .child(a)
                    .child(el().h(1.0).w_full().fill(p.border))
                    .child(b),
            }
        }
    }
}

fn panel(
    s: &AppState,
    p: &Palette,
    id: PanelId,
    suffix: &BTreeMap<TabId, String>,
    many: bool,
) -> El {
    let Some(panel) = s.ws.panel(id) else {
        return el();
    };
    let focused = s.ws.focus == id;
    let body = match panel.active_tab() {
        Some(t) => tab_content(
            s,
            p,
            t.id,
            t.kind,
            suffix.get(&t.id).cloned().unwrap_or_default(),
            true,
            0.0,
        ),
        None => el(),
    };
    let mut out = col()
        .key(format!("panel-{id}"))
        .w_full()
        .h_full()
        .min_w(0.0)
        .min_h(0.0)
        .fill(p.bg)
        .child(tab_strip(s, p, panel, many && focused))
        .child(body);
    if let Some(menu) = add_menu(s, p, id) {
        out = out.child(menu);
    }
    if let Some(mark) = drop_mark(s, p, id) {
        out = out.child(mark);
    }
    out
}

fn tab_strip(s: &AppState, p: &Palette, panel: &Panel, lit: bool) -> El {
    let mut strip = row()
        .key(format!("strip-{}", panel.id))
        .w_full()
        .h(STRIP_HEIGHT)
        .px(6.0)
        .gap(4.0)
        .items_center()
        .fill(p.surface)
        .child(el().w(0.0));
    let can_pop = s.can_pop_out();
    for (i, t) in panel.tabs.iter().enumerate() {
        let active = i == panel.active;
        let tid = t.id;
        let mut chip = row()
            .key(format!("ptab-{tid}"))
            .role("tab")
            .label(tab_title(s, tid, t.kind))
            .h(30.0)
            .px(10.0)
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
            .on_drag(move |s: &mut AppState, d: &mut Drag, _tx: &mut Tx| {
                let [x, y] = d.window_point();
                match d.phase {
                    Phase::Down => s.tab_drag_start(tid, x, y),
                    Phase::Move => s.tab_drag_move(x, y, d.dx, d.dy),
                    Phase::Up => s.tab_drag_end(x, y, d.cancelled(), d.screen_point()),
                }
            })
            .child(glyph(
                nav_icon(t.kind),
                14.0,
                if active { p.accent_text } else { p.fg_soft },
            ))
            .child(text(tab_title(s, tid, t.kind)).font(NAV).color(if active {
                p.accent_text
            } else {
                p.fg_soft
            }));
        if active && can_pop {
            chip = chip.child(
                tab_icon(
                    &format!("popout-{tid}"),
                    "Open in a new window",
                    &icons::EXTERNAL,
                    p,
                )
                .on_press(move |s: &mut AppState| s.pop_out(tid)),
            );
        }
        chip = chip.child(
            tab_icon(&format!("close-{tid}"), "Close tab", &icons::CLOSE, p)
                .on_press(move |s: &mut AppState| s.close_tab(tid)),
        );
        strip = strip.child(chip);
    }
    let pid = panel.id;
    strip
        .child(
            tab_icon(&format!("add-{pid}"), "New tab", &icons::PLUS, p)
                .on_press(move |s: &mut AppState| s.toggle_add_menu(pid)),
        )
        .child(el().grow(1.0))
}

fn tab_icon(key: &str, label: &str, mark: &'static Icon, p: &Palette) -> El {
    row()
        .key(key)
        .role("button")
        .label(label)
        .w(22.0)
        .h(22.0)
        .radius(11.0)
        .items_center()
        .justify_center()
        .motion(motion::SNAPPY)
        .child(glyph(mark, 14.0, p.muted))
}

/// The row of view kinds under the strip after a press on "+".
fn add_menu(s: &AppState, p: &Palette, panel: PanelId) -> Option<El> {
    if s.add_menu != Some(panel) {
        return None;
    }
    let mut menu = row()
        .key(format!("menu-{panel}"))
        .absolute(8.0, STRIP_HEIGHT + 2.0)
        .gap(4.0)
        .padding(6.0)
        .radius(RADIUS)
        .fill(p.surface2)
        .border(1.0, p.border_strong);
    for kind in Tab::ALL {
        menu = menu.child(
            row()
                .key(format!("add-{panel}-{}", kind.key()))
                .role("button")
                .label(kind.label())
                .h(30.0)
                .px(10.0)
                .items_center()
                .radius(RADIUS_BTN)
                .on_press(move |s: &mut AppState| s.add_tab(panel, kind))
                .gap(6.0)
                .child(glyph(nav_icon(kind), 14.0, p.accent_text))
                .child(text(kind.label()).font(NAV).color(p.fg)),
        );
    }
    Some(menu)
}

/// The cue for where a dragged tab would land in this panel.
fn drop_mark(s: &AppState, p: &Palette, panel: PanelId) -> Option<El> {
    let d = s.drag.filter(|d| d.moved)?;
    let target = d.target?;
    let g = s.geometry();
    let (_, rect) = g.panels.iter().find(|(id, _)| *id == panel)?;
    let [w, h] = [rect[2], rect[3]];
    let body_h = (h - STRIP_HEIGHT).max(1.0);
    let tint = p.accent_tint;
    match target {
        DropTarget::Split { panel: on, side } if on == panel => {
            let (l, t, r, b) = match side {
                Side::Left => (0.0, STRIP_HEIGHT, w * (1.0 - 0.5), 0.0),
                Side::Right => (w * 0.5, STRIP_HEIGHT, 0.0, 0.0),
                Side::Top => (0.0, STRIP_HEIGHT, 0.0, body_h * 0.5),
                Side::Bottom => (0.0, STRIP_HEIGHT + body_h * 0.5, 0.0, 0.0),
            };
            Some(
                el().key(format!("drop-split-{panel}"))
                    .pin(Some(l), Some(t), Some(r), Some(b))
                    .radius(RADIUS)
                    .fill(tint)
                    .border(2.0, p.accent),
            )
        }
        DropTarget::Strip { panel: on, index } if on == panel => {
            let tabs: Vec<&(PanelId, TabId, [f32; 4])> =
                g.tabs.iter().filter(|(pid, _, _)| *pid == panel).collect();
            let x = match tabs.get(index) {
                Some((_, _, r)) => r[0] - rect[0] - 2.0,
                None => tabs
                    .last()
                    .map_or(6.0, |(_, _, r)| r[0] + r[2] - rect[0] + 2.0),
            };
            Some(
                el().key(format!("drop-strip-{panel}"))
                    .absolute(x.max(0.0), 6.0)
                    .w(3.0)
                    .h(STRIP_HEIGHT - 12.0)
                    .radius(2.0)
                    .fill(p.accent),
            )
        }
        _ => None,
    }
}

/// One tab's header and its view.
fn tab_content(
    s: &AppState,
    p: &Palette,
    tid: TabId,
    kind: Tab,
    sfx: String,
    panelled: bool,
    top: f32,
) -> El {
    let c = Tcx {
        s,
        v: s.view_of(tid),
        tid,
        sfx,
    };
    let title = match kind {
        Tab::AddServer => "Add Server",
        other => other.label(),
    };
    let subtitle = match (&c.v.source, kind) {
        (_, Tab::Devices | Tab::AddServer | Tab::Settings) => String::new(),
        (Some(source), _) => format!(
            "{} · {}",
            s.server_name_of(source),
            c.v.selected_node.as_deref().unwrap_or("no node")
        ),
        (None, _) => String::new(),
    };
    let mut head = row().key(c.k("head")).w_full().gap(10.0).items_center();
    if !panelled {
        // the sidebar carries the mark on a wide screen
        head = head.child(glyph(&icons::MARK, 28.0, p.accent));
    }
    let mut heading = col()
        .grow(1.0)
        .shrink()
        .gap(2.0)
        .child(para(title, H1, p.fg));
    if !subtitle.is_empty() {
        heading = heading.child(muted(subtitle, p));
    }
    head = head.child(heading).child(if c.v.busy() {
        muted("Loading…", p)
    } else {
        el()
    });
    // Settings and the Add Server form have nothing to reload
    if !matches!(kind, Tab::Settings | Tab::AddServer) {
        head = head.child(
            icon_button(
                &c.k("btn-refresh"),
                "Refresh",
                Some(&icons::REFRESH),
                Kind::Secondary,
                p,
            )
            .on_press(act(tid, |s| s.refresh())),
        );
    }

    let body = match kind {
        Tab::Devices => view_devices(&c, p),
        Tab::AddServer => view_add_server(&c, p),
        Tab::Browse => view_browse(&c, p),
        Tab::Sizes => view_sizes(&c, p),
        Tab::Pressure => view_pressure(&c, p),
        Tab::Cleanup => view_cleanup(&c, p),
        Tab::Settings => view_settings(&c, p),
    };

    let scroller = col()
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .items_center()
        .scroll(ScrollSpec::default())
        .child(col().w_full().max_w(880.0).gap(12.0).child(body));
    // a page change lands whole: the old page never fades over the new one

    col()
        .key(c.k("tab-body"))
        .grow(1.0)
        .min_w(0.0)
        .min_h(0.0)
        .w_full()
        .gap(12.0)
        .pt(if panelled { 12.0 } else { 12.0 + top })
        .px(16.0)
        .pb(12.0)
        .instant_changes()
        .child(head)
        .child(scroller)
}

fn sidebar(s: &AppState, p: &Palette, top: f32, bottom: f32) -> El {
    let mut nav = col().w_full().gap(4.0);
    for tab in Tab::ALL {
        let active = s.tab().nav() == tab;
        nav = nav.child(
            row()
                .key(tab.key())
                .role("tab")
                .label(tab.label())
                .w_full()
                .h(40.0)
                .px(12.0)
                .items_center()
                .radius(RADIUS_BTN)
                .fill(if active {
                    p.accent_tint
                } else {
                    Color::TRANSPARENT
                })
                .motion(motion::SNAPPY)
                .on_press(move |s: &mut AppState| s.set_tab(tab))
                .gap(10.0)
                .child(glyph(
                    nav_icon(tab),
                    18.0,
                    if active { p.accent_text } else { p.fg_soft },
                ))
                .child(text(tab.label()).font(BODY).color(if active {
                    p.accent_text
                } else {
                    p.fg_soft
                })),
        );
    }
    row()
        .h_full()
        .child(
            col()
                .w(SIDEBAR_WIDTH)
                .h_full()
                .fill(p.surface)
                .pt(16.0 + top)
                .pb(16.0 + bottom)
                .px(12.0)
                .gap(16.0)
                .child(
                    row()
                        .gap(10.0)
                        .items_center()
                        .px(12.0)
                        .child(glyph(&icons::MARK, 26.0, p.accent))
                        .child(text("FileDeck").font(H1).color(p.fg)),
                )
                .child(section_label("Navigate", p).px(12.0))
                // a short window scrolls the list instead of clipping the last entries
                .child(
                    col()
                        .w_full()
                        .grow(1.0)
                        .min_h(0.0)
                        .scroll(ScrollSpec::default())
                        .child(nav),
                ),
        )
        .child(el().w(1.0).h_full().fill(p.border))
}

fn bottom_nav(s: &AppState, p: &Palette, bottom: f32) -> El {
    let mut bar = row().w_full().h(64.0);
    let share = 1.0 / Tab::ALL.len() as f32;
    for tab in Tab::ALL {
        let active = s.tab().nav() == tab;
        bar = bar.child(
            col()
                .key(tab.key())
                .role("tab")
                .label(tab.label())
                .w_frac(share)
                .h_full()
                .items_center()
                .justify_center()
                .gap(3.0)
                .motion(motion::SNAPPY)
                .on_press(move |s: &mut AppState| s.set_tab(tab))
                .child(el().w(24.0).h(3.0).radius(2.0).fill(if active {
                    p.accent
                } else {
                    Color::TRANSPARENT
                }))
                .child(glyph(
                    nav_icon(tab),
                    22.0,
                    if active { p.accent_text } else { p.fg_soft },
                ))
                .child(text(tab.label()).font(NAV).color(if active {
                    p.accent_text
                } else {
                    p.fg_soft
                })),
        );
    }
    col()
        .w_full()
        .fill(p.surface)
        .pb(bottom)
        .child(el().w_full().h(1.0).fill(p.border))
        .child(bar)
}

// ---- Devices -------------------------------------------------------------

fn view_devices(tc: &Tcx, p: &Palette) -> El {
    let (s, v) = (tc.s, tc.v);
    let _ = (&s, &v);
    let mut list = col().w_full().gap(12.0);
    list = list.child(section_label("This Device", p));
    list = list.child(view_this_device(tc, p));
    list = list.child(section_label("Servers", p));
    if s.config.servers.is_empty() {
        list = list.child(
            empty_with(
                &icons::SERVER,
                "Add a server",
                "FileDeck connects to FileDeck servers, as Syncthing connects to its peers. \
                 Add one to browse its files and disks.",
                p,
            )
            .key(tc.k("card-add-server-empty"))
            .child(
                icon_button(
                    &tc.k("btn-add-server"),
                    "Add Server",
                    Some(&icons::PLUS),
                    Kind::Primary,
                    p,
                )
                .on_press(act(tc.tid, |s: &mut AppState| s.open_add_server())),
            ),
        );
        return list;
    }
    for server in &s.config.servers {
        list = list.child(view_server_card(tc, p, server));
    }
    list.child(
        icon_button(
            &tc.k("btn-add-server"),
            "Add Server",
            Some(&icons::PLUS),
            Kind::Secondary,
            p,
        )
        .on_press(act(tc.tid, |s: &mut AppState| s.open_add_server())),
    )
}

/// A phone icon for the mobile platforms, a laptop for the rest.
fn device_icon(platform: &str) -> &'static Icon {
    match platform {
        "Android" | "iOS" => &icons::PHONE,
        _ => &icons::LAPTOP,
    }
}

fn view_this_device(tc: &Tcx, p: &Palette) -> El {
    let (s, v) = (tc.s, tc.v);
    let _ = (&s, &v);
    let control = s.control;
    let running = s.local_running();
    let (state_label, state_color) = match (control, running) {
        (Control::None, _) => ("Client only", p.muted),
        (_, true) => ("Running", p.ok),
        (_, false) => ("Stopped", p.muted),
    };
    let mobile = control == Control::None;
    let pill = pill(state_label, state_color, p).key(tc.k("pill-local-state"));
    let mut names = col()
        .grow(1.0)
        .shrink()
        .gap(2.0)
        .child(para(&s.device.name, H2, p.fg))
        .child(muted(
            if mobile {
                format!("{} · client", s.device.platform)
            } else {
                format!("{} · local daemon", s.device.platform)
            },
            p,
        ));
    let mut head = row().w_full().gap(10.0).items_center().child(badge(
        device_icon(&s.device.platform),
        40.0,
        p.accent_tint,
        p.accent_text,
    ));
    if mobile {
        // a narrow screen has no room beside a long name, so the pill goes below it
        names = names.child(el().h(4.0)).child(row().child(pill));
        head = head.child(names);
    } else {
        head = head.child(names).child(pill);
    }
    let mut c = card(p).key(tc.k("card-this-device")).child(head);
    if !mobile {
        c = c.child(muted(
            format!(
                "Shared folder: {}",
                local::short_path(&s.shared_path_in_use(), 48)
            ),
            p,
        ));
    }

    match control {
        Control::None => {
            c = c.child(muted(
                "This device cannot run a background daemon. Its storage is reached through a \
                 server.",
                p,
            ));
        }
        Control::LaunchAgent | Control::Process => {
            c = c
                .child(
                    field(
                        &tc.k("input-shared-path"),
                        "Shared folder",
                        "/path/to/share",
                        &s.shared_path,
                        p,
                    )
                    .on_edit(|s: &mut AppState| &mut s.shared_path),
                )
                .child(
                    row()
                        .w_full()
                        .gap(8.0)
                        .child(
                            button(&tc.k("btn-daemon-start"), "Start", Kind::Primary, p)
                                .on_press(act(tc.tid, |s: &mut AppState| s.start_daemon())),
                        )
                        .child(
                            button(&tc.k("btn-daemon-stop"), "Stop", Kind::Secondary, p)
                                .on_press(act(tc.tid, |s: &mut AppState| s.stop_daemon())),
                        )
                        .child(
                            button(&tc.k("btn-save-path"), "Save folder", Kind::Secondary, p)
                                .on_press(act(tc.tid, |s: &mut AppState| s.save_shared_path())),
                        ),
                );
            if s.local_busy {
                c = c.child(muted("Working…", p));
            }
            if running {
                c = c.child(
                    button(
                        &tc.k("btn-open-local"),
                        "Browse this device",
                        Kind::Secondary,
                        p,
                    )
                    .on_press(act(tc.tid, |s: &mut AppState| {
                        s.select_source(Source::Local)
                    })),
                );
            }
        }
    }

    if s.show_daemon_card {
        let legacy = s.local.as_ref().is_some_and(|l| l.detail.legacy_detected());
        let replace_label = if legacy {
            "Replace legacy daemon"
        } else {
            "Install app daemon"
        };
        c = c.child(el().w_full().h(1.0).fill(p.border));
        if let Some(l) = &s.local {
            for line in l.detail.lines() {
                c = c.child(muted(line, p));
            }
        }
        c = c
            .child(
                button(&tc.k("btn-daemon-replace"), replace_label, Kind::Primary, p)
                    .on_press(act(tc.tid, |s: &mut AppState| s.replace_legacy_daemon())),
            )
            .child(muted(
                "Grant FileDeck.app Full Disk Access in System Settings > Privacy & Security.",
                p,
            ));
    }
    for line in &s.daemon_message {
        c = c.child(para(line, SMALL, p.fg_soft));
    }
    c
}

fn view_server_card(tc: &Tcx, p: &Palette, server: &crate::config::ServerConfig) -> El {
    let (s, v) = (tc.s, tc.v);
    let _ = (&s, &v);
    let active = v.source == Some(Source::Server(server.id.clone()));
    let (state, color) = match (active, &v.conn) {
        (false, _) => ("Saved", p.muted),
        (true, Conn::Connected) => ("Connected", p.ok),
        (true, Conn::Connecting) => ("Connecting…", p.accent_text),
        (true, Conn::Failed(_)) => ("Offline", p.danger),
        (true, Conn::Idle) => ("Saved", p.muted),
    };
    let id = server.id.clone();
    let id_remove = server.id.clone();
    let confirming = s.confirm_remove.as_deref() == Some(server.id.as_str());
    let mut c = card(p)
        .key(tc.k(&format!("server-{}", server.id)))
        .border(
            if active { 1.5 } else { 1.0 },
            if active { p.accent } else { p.border },
        )
        .child(
            row()
                .w_full()
                .gap(10.0)
                .items_center()
                .child(badge(&icons::SERVER, 40.0, p.accent_tint, p.accent_text))
                .child(
                    col()
                        .grow(1.0)
                        .shrink()
                        .gap(2.0)
                        .child(para(&server.name, H2, p.fg))
                        .child(muted(&server.address, p)),
                )
                .child(pill(state, color, p)),
        );
    if let (true, Conn::Failed(e)) = (active, &v.conn) {
        c = c.child(para(e, SMALL, p.danger));
    }
    c = c.child(
        row()
            .w_full()
            .gap(8.0)
            .child(
                icon_button(
                    &tc.k(&format!("btn-open-{}", server.id)),
                    if active { "Reconnect" } else { "Connect" },
                    Some(&icons::REFRESH),
                    Kind::Primary,
                    p,
                )
                .on_press(act(tc.tid, move |s: &mut AppState| s.select_server(&id))),
            )
            .child(
                icon_button(
                    &tc.k(&format!("btn-remove-{}", server.id)),
                    if confirming {
                        "Confirm remove"
                    } else {
                        "Remove"
                    },
                    Some(&icons::TRASH),
                    Kind::Danger,
                    p,
                )
                .on_press(act(tc.tid, move |s: &mut AppState| {
                    s.remove_server(&id_remove)
                })),
            ),
    );
    if active && v.conn == Conn::Connected {
        c = c.child(section_label("Nodes", p));
        if v.nodes.is_empty() {
            c = c.child(muted("This server has no nodes yet.", p));
        }
        for node in &v.nodes {
            let selected = v.selected_node.as_deref() == Some(node.name.as_str());
            let name = node.name.clone();
            let meta = format!(
                "{} | {} | {}",
                if node.online { "online" } else { "offline" },
                node.os.as_deref().unwrap_or("unknown"),
                node.version.as_deref().unwrap_or("-")
            );
            c = c.child(
                row()
                    .key(tc.k(&format!("node-{}", node.name)))
                    .role("button")
                    .label(&node.name)
                    .w_full()
                    .min_h(TOUCH)
                    .px(12.0)
                    .py(8.0)
                    .gap(10.0)
                    .items_center()
                    .radius(RADIUS_BTN)
                    .fill(if selected { p.accent_tint } else { p.surface2 })
                    .border(1.0, if selected { p.accent_line } else { p.border })
                    .on_press(act(tc.tid, move |s: &mut AppState| {
                        s.select_node(name.clone())
                    }))
                    .child(glyph(
                        &icons::SERVER,
                        20.0,
                        if node.online { p.accent_text } else { p.muted },
                    ))
                    .child(
                        col()
                            .grow(1.0)
                            .shrink()
                            .gap(2.0)
                            .child(para(&node.name, BODY, p.fg))
                            .child(muted(meta, p)),
                    )
                    .child(dot(if node.online { p.ok } else { p.danger })),
            );
        }
    }
    c
}

// ---- Add Server ----------------------------------------------------------

fn view_add_server(tc: &Tcx, p: &Palette) -> El {
    let (s, v) = (tc.s, tc.v);
    let _ = (&s, &v);
    let mut form = card(p)
        .key(tc.k("form-add-server"))
        .child(para("Connect to a FileDeck server", H2, p.fg))
        .child(muted("Server name", p))
        .child(
            field(
                &tc.k("input-server-name"),
                "Server name",
                "Office server",
                &s.server_name,
                p,
            )
            .on_edit(|s: &mut AppState| &mut s.server_name),
        )
        .child(muted("Address", p))
        .child(
            field(
                &tc.k("input-server-address"),
                "Server address",
                "https://server.example.com:8080",
                &s.server_address,
                p,
            )
            .on_edit(|s: &mut AppState| &mut s.server_address),
        )
        .child(muted("Access token (optional)", p))
        .child(
            field(
                &tc.k("input-server-token"),
                "Access token",
                "Optional",
                &s.server_token,
                p,
            )
            .secure()
            .on_edit(|s: &mut AppState| &mut s.server_token),
        );
    if let Some(e) = &s.form_error {
        form = form.child(para(e, SMALL, p.danger).key(tc.k("form-error")));
    }
    form.child(
        row()
            .w_full()
            .gap(8.0)
            .child(
                icon_button(
                    &tc.k("btn-save-server"),
                    "Add Server",
                    Some(&icons::PLUS),
                    Kind::Primary,
                    p,
                )
                .on_press(act(tc.tid, |s: &mut AppState| s.submit_server())),
            )
            .child(
                button(&tc.k("btn-cancel-server"), "Cancel", Kind::Secondary, p)
                    .on_press(act(tc.tid, |s: &mut AppState| s.cancel_add_server())),
            ),
    )
}

// ---- data tabs -----------------------------------------------------------

fn need_node(tc: &Tcx, p: &Palette) -> Option<El> {
    let (s, v) = (tc.s, tc.v);
    let _ = (&s, &v);
    if v.selected_node.is_some() {
        return None;
    }
    Some(
        empty(
            "No node selected",
            "Open Devices, connect to a server and pick a node.",
            p,
        )
        .child(
            button(&tc.k("btn-go-devices"), "Go to Devices", Kind::Secondary, p)
                .on_press(act(tc.tid, |s: &mut AppState| s.set_tab(Tab::Devices))),
        ),
    )
}

fn row_card(p: &Palette) -> El {
    row()
        .w_full()
        .min_w(0.0)
        .px(12.0)
        .py(10.0)
        .gap(10.0)
        .items_center()
        .radius(RADIUS_BTN)
        .fill(p.surface)
        .border(1.0, p.border)
}

fn view_browse(tc: &Tcx, p: &Palette) -> El {
    let (s, v) = (tc.s, tc.v);
    let _ = (&s, &v);
    if let Some(e) = need_node(tc, p) {
        return e;
    }
    let mut list = col().w_full().gap(6.0).child(
        row()
            .w_full()
            .gap(8.0)
            .items_center()
            .child(
                icon_button(&tc.k("btn-up"), "Up", Some(&icons::UP), Kind::Secondary, p)
                    .on_press(act(tc.tid, |s: &mut AppState| s.go_up())),
            )
            .child(
                muted(format!("Path: {}", v.current_path), p)
                    .grow(1.0)
                    .shrink(),
            ),
    );
    if v.entries.is_empty() {
        let note = if v.loading.list {
            "Loading…"
        } else {
            "Folder is empty"
        };
        return list.child(para(note, BODY, p.muted));
    }
    for entry in &v.entries {
        let path = entry.path.clone();
        let label = if entry.is_dir {
            format!("{}/", entry.name)
        } else {
            format!("{} ({})", entry.name, format_bytes(entry.size))
        };
        let mut item = row_card(p)
            .key(tc.k(&format!("entry-{}", entry.path)))
            .child(glyph(
                if entry.is_dir {
                    &icons::FOLDER
                } else {
                    &icons::FILE
                },
                20.0,
                if entry.is_dir { p.accent_text } else { p.muted },
            ))
            .child(
                para(label, BODY, if entry.is_dir { p.accent_text } else { p.fg })
                    .grow(1.0)
                    .shrink(),
            );
        if entry.is_dir {
            item = item
                .role("button")
                .on_press(act(tc.tid, move |s: &mut AppState| {
                    s.open_dir(path.clone())
                }));
        }
        list = list.child(item);
    }
    list
}

fn view_sizes(tc: &Tcx, p: &Palette) -> El {
    let (s, v) = (tc.s, tc.v);
    let _ = (&s, &v);
    if let Some(e) = need_node(tc, p) {
        return e;
    }
    let max_bytes = v
        .du_entries
        .iter()
        .map(|d| d.disk_bytes.max(d.bytes))
        .max()
        .unwrap_or(1)
        .max(1);
    let mut list = col().w_full().gap(8.0);
    if v.du_entries.is_empty() {
        let note = if v.loading.du {
            "Loading…"
        } else {
            "No cached sizes"
        };
        return list.child(para(note, BODY, p.muted));
    }
    for item in &v.du_entries {
        let size = item.disk_bytes.max(item.bytes);
        let frac = ((size as f32) / (max_bytes as f32)).clamp(0.02, 1.0);
        let suffix = if item.stale { " (stale)" } else { "" };
        list = list.child(
            col()
                .key(tc.k(&format!("du-{}", item.path)))
                .w_full()
                .px(12.0)
                .py(10.0)
                .radius(RADIUS_BTN)
                .fill(p.surface)
                .border(1.0, p.border)
                .gap(6.0)
                .child(
                    row()
                        .w_full()
                        .gap(10.0)
                        .items_center()
                        .child(glyph(&icons::FOLDER, 20.0, p.accent_text))
                        .child(para(&item.path, BODY, p.fg).grow(1.0).shrink())
                        .child(muted(format!("{}{}", format_bytes(size), suffix), p)),
                )
                .child(
                    el().w_full()
                        .h(6.0)
                        .radius(3.0)
                        .fill(p.surface3)
                        .child(el().w_frac(frac).h(6.0).radius(3.0).fill(p.accent)),
                ),
        );
    }
    list
}

fn view_pressure(tc: &Tcx, p: &Palette) -> El {
    let (s, v) = (tc.s, tc.v);
    let _ = (&s, &v);
    if let Some(e) = need_node(tc, p) {
        return e;
    }
    let mut list = col().w_full().gap(8.0);
    let Some(snap) = &v.pressure else {
        let note = if v.loading.pressure {
            "Loading…"
        } else {
            "No disk pressure data"
        };
        return list.child(para(note, BODY, p.muted));
    };
    list = list.child(muted(
        format!("Node {} | state: {}", snap.node, snap.state),
        p,
    ));
    for disk in &snap.disks {
        let stats = [
            format!("Util {:.1}%", disk.util),
            format!("PSI10 {:.2}%", disk.psi_full_10),
            format!("Read {:.1} MB/s", disk.read_mb_s),
            format!("Write {:.1} MB/s", disk.write_mb_s),
        ];
        let mut body = col()
            .grow(1.0)
            .shrink()
            .gap(2.0)
            .child(para(disk.name.clone(), BODY, p.fg));
        for st in stats {
            body = body.child(para(st, SMALL, p.fg_soft));
        }
        list = list.child(
            row_card(p)
                .key(tc.k(&format!("disk-{}", disk.name)))
                .child(glyph(&icons::DISK, 20.0, p.accent_text))
                .child(body),
        );
    }
    list
}

fn view_cleanup(tc: &Tcx, p: &Palette) -> El {
    let (s, v) = (tc.s, tc.v);
    let _ = (&s, &v);
    if let Some(e) = need_node(tc, p) {
        return e;
    }
    let mut list = col().w_full().gap(8.0).child(muted(
        "Nothing is deleted directly. Approved items move to FileDeck trash.",
        p,
    ));
    if v.cleanup.is_empty() && v.loading.cleanup {
        list = list.child(para("Loading…", BODY, p.muted));
    }
    for group in &v.cleanup {
        list = list.child(para(
            format!(
                "{} ({}) - {}",
                group.category,
                format_bytes(group.total_bytes),
                group.reason
            ),
            BODY,
            p.fg,
        ));
        for item in &group.items {
            let checked = v.selected_cleanup.contains(&item.path);
            let path = item.path.clone();
            let mark = if checked {
                &icons::CHECK_BOX
            } else {
                &icons::EMPTY_BOX
            };
            list = list.child(
                row_card(p)
                    .key(tc.k(&format!("cleanup-{}", item.path)))
                    .role("checkbox")
                    .fill(if checked { p.accent_tint } else { p.surface })
                    .border(1.0, if checked { p.accent_line } else { p.border })
                    .on_press(act(tc.tid, move |s: &mut AppState| {
                        s.toggle_cleanup_item(&path)
                    }))
                    .child(glyph(
                        mark,
                        20.0,
                        if checked { p.accent_text } else { p.muted },
                    ))
                    .child(
                        para(
                            format!("{} ({})", item.path, format_bytes(item.bytes)),
                            BODY,
                            p.fg,
                        )
                        .grow(1.0)
                        .shrink(),
                    ),
            );
        }
    }
    list.child(
        el().key(tc.k("btn-approve-trash"))
            .role("button")
            .label("Move selected to trash")
            .w_full()
            .h(TOUCH)
            .radius(RADIUS_BTN)
            .fill(p.accent_fill)
            .child(
                row()
                    .w_full()
                    .h_full()
                    .items_center()
                    .justify_center()
                    .gap(8.0)
                    .child(glyph(&icons::TRASH, 18.0, p.on_accent))
                    .child(
                        text(format!(
                            "Move {} selected to trash",
                            v.selected_cleanup.len()
                        ))
                        .font(BODY)
                        .color(p.on_accent),
                    ),
            )
            .on_press(act(tc.tid, |s: &mut AppState| s.approve_selected_cleanup())),
    )
}

// ---- Settings ------------------------------------------------------------

/// The release version. The build scripts pass `FILEDECK_VERSION_NAME`, which is the tag.
pub fn version() -> &'static str {
    option_env!("FILEDECK_VERSION_NAME").unwrap_or(env!("CARGO_PKG_VERSION"))
}

fn view_settings(tc: &Tcx, p: &Palette) -> El {
    let (s, v) = (tc.s, tc.v);
    let _ = (&s, &v);
    let dark = p.dark;
    let toggle = icon_button(
        "btn-toggle-theme",
        if dark {
            "Switch to light"
        } else {
            "Switch to dark"
        },
        Some(if dark { &icons::SUN } else { &icons::MOON }),
        Kind::Secondary,
        p,
    )
    .on_press(act(tc.tid, move |s: &mut AppState| s.set_dark(!dark)));
    let mut about = card(p)
        .child(para("About", H2, p.fg))
        .child(muted(format!("FileDeck {}", version()), p));
    // the path of the settings file means nothing on a phone, where no user can open it
    if !s.is_mobile() {
        about = about.child(muted(
            match s.config_path() {
                Some(path) => format!("Settings file: {path}"),
                None => "Settings are kept in memory only on this device.".to_owned(),
            },
            p,
        ));
    }
    col()
        .w_full()
        .gap(12.0)
        .child(card(p).child(para("Appearance", H2, p.fg)).child(toggle))
        .child(about)
}
