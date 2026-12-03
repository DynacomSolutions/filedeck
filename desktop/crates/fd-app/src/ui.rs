//! The Rune view. Colours and sizes come from [`crate::theme`].
//!
//! The look follows the web app: a 240 point sidebar with the live tree of this device and
//! its servers, a 52 point header, and bordered file panels with a two-row header (tabs and
//! address, then actions) over a ledger table. A phone gets a top bar with a drawer, the same
//! panel in one column and a bottom bar. Safe areas and the keyboard inset move the content,
//! never hide it. A macOS window keeps its top 28 points free for the system buttons.

use std::collections::BTreeMap;

use rune::tok::motion;
use rune::{
    Align, Color, Cx, Drag, El, Icon, Phase, ScrollSpec, Tx, col, edit_access, el, row, text,
    text_input,
};

use crate::icons::{self, glyph};
use crate::local_fs;
use crate::state::{AppState, Conn, SharingState, Source, Tab, ViewData};
use crate::theme::{
    self, BAR_ROW_H, BODY, CELL, CELL_BOLD, H1, H2, HEADER_BTN_H, HEADER_H, NAV, Palette, RADIUS,
    RADIUS_BTN, SECTION, SIDEBAR_WIDTH, SMALL, TABLET_SHORT_SIDE, TOOL_H, TOUCH, WIDE_BREAKPOINT,
};
use crate::views;
use crate::workspace::{
    Axis, BAR_HEIGHT, DropTarget, Geometry, Node, Panel, PanelId, STRIP_HEIGHT, Side, TabEntry,
    TabId,
};

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Kind {
    Primary,
    Secondary,
    Danger,
    /// No fill: the toolbar and the header.
    Ghost,
}

fn colours(kind: Kind, p: &Palette) -> (Color, Color, Color) {
    match kind {
        Kind::Primary => (p.accent_fill, p.on_accent, p.accent_fill),
        Kind::Secondary => (p.surface2, p.fg, p.border),
        Kind::Danger => (p.surface2, p.danger, p.border),
        Kind::Ghost => (Color::TRANSPARENT, p.fg_soft, Color::TRANSPARENT),
    }
}

pub(crate) fn button(key: &str, label: &str, kind: Kind, p: &Palette) -> El {
    icon_button(key, label, None, kind, p)
}

/// A touch-size button with an optional icon before its label, for forms and cards.
pub(crate) fn icon_button(
    key: &str,
    label: &str,
    mark: Option<&'static Icon>,
    kind: Kind,
    p: &Palette,
) -> El {
    let (fill, fg, edge) = colours(kind, p);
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

/// A compact control of the header and the toolbar: `h` points tall, 13 point text. With
/// `labelled` false it is a square icon button. `on` marks the view that is open.
pub(crate) fn tool(
    key: &str,
    label: &str,
    mark: Option<&'static Icon>,
    labelled: bool,
    h: f32,
    on: bool,
    p: &Palette,
) -> El {
    let (kind, fg) = if on {
        (Kind::Secondary, p.accent_text)
    } else {
        (Kind::Ghost, p.fg_soft)
    };
    let (fill, _, edge) = colours(kind, p);
    let (fill, edge) = if on {
        (p.accent_tint, p.accent_line)
    } else {
        (fill, edge)
    };
    let mut b = row()
        .key(key)
        .role("button")
        .label(label)
        .h(h)
        .gap(6.0)
        .radius(RADIUS_BTN)
        .fill(fill)
        .border(1.0, edge)
        .items_center()
        .justify_center()
        .motion(motion::SNAPPY);
    b = if labelled {
        b.px(10.0)
    } else {
        b.w(h).min_w(h)
    };
    if let Some(i) = mark {
        b = b.child(glyph(i, if h >= TOUCH { 20.0 } else { 14.0 }, fg));
    }
    if labelled {
        b = b.child(text(label).font(CELL).color(fg));
    }
    b
}

pub(crate) fn card(p: &Palette) -> El {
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
pub(crate) fn nav_icon(tab: Tab) -> &'static Icon {
    match tab.nav() {
        Tab::Devices | Tab::AddServer => &icons::DEVICES,
        Tab::Browse => &icons::FOLDER,
        Tab::Sizes => &icons::SIZES,
        Tab::Pressure => &icons::DISK,
        Tab::Cleanup => &icons::TRASH,
        Tab::Settings => &icons::SETTINGS,
    }
}

pub(crate) fn section_label(label: &str, p: &Palette) -> El {
    text(label.to_uppercase()).font(SECTION).color(p.muted)
}

/// Text that wraps inside its parent, and breaks inside a word only when the word alone is
/// wider than the line (a path or an address). A row that holds it must also let it
/// [`shrink`](El::shrink), or the text pushes its siblings out of the card.
pub(crate) fn para(label: impl Into<String>, style: rune::tok::TextStyle, color: Color) -> El {
    text(label.into())
        .font(style)
        .color(color)
        .wrap_anywhere()
        .min_w(0.0)
}

pub(crate) fn muted(label: impl Into<String>, p: &Palette) -> El {
    para(label, SMALL, p.muted)
}

/// One line of text that ends in "…" when it does not fit.
pub(crate) fn line(label: impl Into<String>, style: rune::tok::TextStyle, color: Color) -> El {
    text(label.into()).font(style).color(color).truncate()
}

/// A round status dot, the online and offline cue.
pub(crate) fn dot(color: Color) -> El {
    el().w(8.0).h(8.0).radius(4.0).fill(color)
}

/// A rounded square that holds one icon, the lead of a card or a row.
pub(crate) fn badge(mark: &'static Icon, size: f32, tint: Color, fg: Color) -> El {
    row()
        .w(size)
        .h(size)
        .radius(RADIUS_BTN)
        .fill(tint)
        .items_center()
        .justify_center()
        .child(glyph(mark, size * 0.55, fg))
}

pub(crate) fn pill(label: &str, color: Color, p: &Palette) -> El {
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

pub(crate) fn field(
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

/// A card with the icon of what is missing before the title.
pub(crate) fn empty_with(mark: &'static Icon, title: &str, body: &str, p: &Palette) -> El {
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

/// A switch with a label and a hint under it. Pressing anywhere on the row flips it.
pub(crate) fn switch_row(key: &str, label: &str, hint: &str, on: bool, p: &Palette) -> El {
    let knob = el().w(16.0).h(16.0).radius(8.0).fill(p.on_accent);
    let mut track = row()
        .w(36.0)
        .h(20.0)
        .px(2.0)
        .radius(10.0)
        .items_center()
        .fill(if on { p.accent_fill } else { p.surface3 });
    if on {
        track = track.child(el().grow(1.0));
    }
    track = track.child(knob);
    row()
        .key(key)
        .role("checkbox")
        .label(label)
        .checked(on)
        .w_full()
        .min_w(0.0)
        .min_h(TOUCH)
        .px(12.0)
        .py(8.0)
        .gap(12.0)
        .items_center()
        .radius(RADIUS_BTN)
        .fill(if on { p.accent_tint } else { p.surface2 })
        .border(1.0, if on { p.accent_line } else { p.border })
        .motion(motion::SNAPPY)
        .child(
            col()
                .grow(1.0)
                .shrink()
                .gap(2.0)
                .child(para(label, BODY, p.fg))
                .child(muted(hint, p)),
        )
        .child(track)
}

/// What one tab's view functions read: the app, the tab's own data and a key suffix.
///
/// Two tabs of the same kind can be on screen at once. Element keys must stay unique, so
/// the first tab of a kind keeps the plain key and later ones add a suffix.
pub(crate) struct Tcx<'a> {
    pub s: &'a AppState,
    pub v: &'a ViewData,
    pub tid: TabId,
    pub sfx: String,
    /// A phone: touch sizes, one panel, no tab strip.
    pub phone: bool,
}

impl Tcx<'_> {
    pub fn k(&self, base: &str) -> String {
        format!("{base}{}", self.sfx)
    }
}

/// Runs a press on the tab it happened in: the tab takes focus first.
pub(crate) fn act(
    tid: TabId,
    f: impl Fn(&mut AppState) + 'static,
) -> impl Fn(&mut AppState) + 'static {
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
    let [safe_top, right, bottom, left] = cx.safe_area();
    let keyboard = cx.keyboard_inset();
    let phone = cfg!(any(target_os = "android", target_os = "ios")) || s.is_mobile();
    // a macOS window draws under its title bar: keep the system buttons clear of the logo
    let top = theme::titlebar_inset(safe_top, s.mac_titlebar && !phone);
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
        let many = s.ws.panels.len() > 1;
        let work = col()
            .grow(1.0)
            .min_w(0.0)
            .h_full()
            .pb(bottom.max(keyboard))
            .child(header(s, &p, top));
        let work = with_update_banner(work, s, &p)
            .child(
                col()
                    .grow(1.0)
                    .min_h(0.0)
                    .w_full()
                    .padding(theme::GUTTER)
                    .child(workspace(s, &p, &s.ws.root, &suffix, many, false)),
            )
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
        let body = match s.ws.focused_tab() {
            Some(t) => panel_of_tab(
                s,
                &p,
                s.ws.focus,
                &t,
                suffix.get(&t.id).cloned().unwrap_or_default(),
                true,
            ),
            None => el(),
        };
        let page = col()
            .grow(1.0)
            .min_w(0.0)
            .h_full()
            .child(top_bar(s, &p, top));
        let mut page = with_update_banner(page, s, &p)
            .child(body)
            .child(status.px(16.0).pb(8.0));
        if keyboard > 0.0 {
            // the keyboard covers the bottom bar, so leave room for it instead
            page = page.pb(keyboard);
        } else {
            page = page.child(bottom_nav(s, &p, bottom));
        }
        let mut root = row()
            .key("app-root")
            .w_full()
            .h_full()
            .fill(p.bg)
            .child(cutout_strip("cutout-left", left, p.surface))
            .child(page)
            .child(cutout_strip("cutout-right", right, p.surface));
        if s.drawer_open {
            root = root.child(drawer(s, &p, top, bottom));
        }
        root
    }
}

/// Whether a window of this size gets the sidebar layout. A phone also needs a short side of
/// a tablet, so a phone turned sideways keeps its bottom bar.
pub(crate) fn wide_enough(width: f32, height: f32, phone: bool) -> bool {
    width >= WIDE_BREAKPOINT && (!phone || width.min(height) >= TABLET_SHORT_SIDE)
}

/// `parent` with the update banner under it, when a desktop has one to show.
#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn with_update_banner(parent: El, s: &AppState, p: &Palette) -> El {
    match crate::update_ui::banner(s, p) {
        Some(b) => parent.child(b),
        None => parent,
    }
}

/// A phone never shows the update banner: the store updates it.
#[cfg(any(target_os = "android", target_os = "ios"))]
fn with_update_banner(parent: El, _s: &AppState, _p: &Palette) -> El {
    parent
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

/// The label on a tab: the folder that Browse shows, or the view and the node it looks at.
pub(crate) fn tab_title(s: &AppState, tab: TabId, kind: Tab) -> String {
    let v = s.view_of(tab);
    match (&v.selected_node, kind) {
        (Some(node), Tab::Browse) => {
            let leaf = v
                .current_path
                .trim_end_matches('/')
                .rsplit('/')
                .next()
                .unwrap_or("");
            if leaf.is_empty() {
                node.clone()
            } else {
                leaf.to_owned()
            }
        }
        (Some(node), Tab::Sizes | Tab::Pressure | Tab::Cleanup) => {
            format!("{} · {node}", kind.label())
        }
        _ => kind.label().to_owned(),
    }
}

// ---- the sidebar tree --------------------------------------------------------

/// One row of the tree.
struct Leaf<'a> {
    key: String,
    mark: &'static Icon,
    label: &'a str,
    /// 0 for a device or a server, 1 for what is inside it.
    level: u8,
    here: bool,
    dot: Option<Color>,
    badge: Option<&'a str>,
    /// The share of the disk that is used, drawn as a thin bar under the label.
    bar: Option<f32>,
    dim: bool,
}

fn tree_row(l: Leaf, h: f32, p: &Palette) -> El {
    let indent = 8.0 + f32::from(l.level) * 14.0;
    let fg = if l.here { p.accent_text } else { p.fg_soft };
    let mut head = row()
        .w_full()
        .min_w(0.0)
        .h(h)
        .gap(7.0)
        .items_center()
        .child(glyph(
            l.mark,
            15.0,
            if l.here { p.accent_text } else { p.muted },
        ))
        .child(line(l.label, CELL, fg).grow(1.0));
    if let Some(b) = l.badge {
        head = head.child(
            row()
                .px(6.0)
                .py(1.0)
                .radius(8.0)
                .fill(p.accent_tint)
                .border(1.0, p.accent_line)
                .child(text(b).font(NAV).color(p.accent_text)),
        );
    }
    if let Some(c) = l.dot {
        head = head.child(dot(c));
    }
    let mut out = col()
        .key(l.key)
        .role("button")
        .label(l.label)
        .w_full()
        .min_w(0.0)
        .pl(indent)
        .pr(8.0)
        .radius(RADIUS_BTN)
        .fill(if l.here {
            p.accent_tint
        } else {
            Color::TRANSPARENT
        })
        .motion(motion::SNAPPY)
        .child(head);
    if let Some(frac) = l.bar {
        out = out.child(
            row().w_full().pl(22.0).pb(5.0).child(
                el().w_full().h(3.0).radius(2.0).fill(p.surface3).child(
                    el().w_frac(frac.clamp(0.02, 1.0))
                        .h(3.0)
                        .radius(2.0)
                        .fill(p.accent),
                ),
            ),
        );
    }
    if l.dim {
        // a node that is offline reads quieter
        out = out.motion(motion::SNAPPY);
    }
    out
}

fn tree_section(label: &str, p: &Palette) -> El {
    row()
        .w_full()
        .h(24.0)
        .px(12.0)
        .items_center()
        .child(section_label(label, p))
}

fn conn_colour(conn: &Conn, p: &Palette) -> Color {
    match conn {
        Conn::Connected => p.ok,
        Conn::Connecting => p.accent_text,
        Conn::Failed(_) => p.danger,
        Conn::Idle => p.muted,
    }
}

/// The live tree: this device with its folders, then every saved server with its nodes.
fn tree(s: &AppState, p: &Palette, h: f32) -> El {
    let cur = s.cur();
    let focus = s.tab().is_data();
    let local_here = focus && cur.source == Some(Source::Local);
    let device_icon = match s.device.platform.as_str() {
        "Android" | "iOS" => &icons::PHONE,
        _ => &icons::LAPTOP,
    };
    let mut t = col().w_full().gap(1.0).pt(10.0).pb(8.0);
    t = t.child(tree_section("This Device", p));
    t = t.child(
        tree_row(
            Leaf {
                key: "tree-device".to_owned(),
                mark: device_icon,
                label: &s.device.name,
                level: 0,
                here: local_here && !s.quick_roots.iter().any(|(_, p)| *p == cur.current_path),
                dot: Some(p.ok),
                badge: None,
                bar: s.device_usage(),
                dim: false,
            },
            h,
            p,
        )
        .on_press(|s: &mut AppState| {
            let home = s.local_home.clone();
            s.open_local(&home);
        }),
    );
    for (name, path) in &s.quick_roots {
        let target = path.clone();
        t = t.child(
            tree_row(
                Leaf {
                    key: format!("tree-root-{}", name.to_lowercase()),
                    mark: &icons::FOLDER,
                    label: name,
                    level: 1,
                    here: local_here && cur.current_path == *path,
                    dot: None,
                    badge: None,
                    bar: None,
                    dim: false,
                },
                h,
                p,
            )
            .on_press(move |s: &mut AppState| s.open_local(&target)),
        );
    }
    t = t.child(el().h(8.0));
    t = t.child(tree_section("Servers", p));
    if s.config.servers.is_empty() {
        t = t.child(
            row()
                .px(12.0)
                .py(4.0)
                .child(para("No servers yet.", SMALL, p.muted)),
        );
    }
    for server in &s.config.servers {
        let live = s.servers_live.get(&server.id);
        let conn = live.map_or(Conn::Idle, |l| l.conn.clone());
        let id = server.id.clone();
        t = t.child(
            tree_row(
                Leaf {
                    key: format!("tree-server-{}", server.id),
                    mark: &icons::SERVER,
                    label: &server.name,
                    level: 0,
                    here: false,
                    dot: Some(conn_colour(&conn, p)),
                    badge: (server.share_local && s.sharing_state() == SharingState::Shared)
                        .then_some("Shared"),
                    bar: None,
                    dim: false,
                },
                h,
                p,
            )
            .on_press(move |s: &mut AppState| {
                s.fetch_server_nodes(&id);
                s.set_tab(Tab::Devices);
            }),
        );
        match &conn {
            Conn::Failed(why) => {
                t = t.child(row().px(12.0).pl(34.0).py(2.0).child(para(
                    format!("Offline: {why}"),
                    SMALL,
                    p.danger,
                )));
            }
            Conn::Connecting => {
                t = t.child(
                    row()
                        .pl(34.0)
                        .py(2.0)
                        .child(para("Connecting…", SMALL, p.muted)),
                );
            }
            _ => {}
        }
        for node in live.map(|l| l.nodes.as_slice()).unwrap_or_default() {
            let here = focus
                && cur.source == Some(Source::Server(server.id.clone()))
                && cur.selected_node.as_deref() == Some(node.name.as_str());
            let (sid, name) = (server.id.clone(), node.name.clone());
            t = t.child(
                tree_row(
                    Leaf {
                        key: format!("tree-node-{}-{}", server.id, node.name),
                        mark: &icons::SERVER,
                        label: &node.name,
                        level: 1,
                        here,
                        dot: Some(if node.online { p.ok } else { p.danger }),
                        badge: None,
                        bar: None,
                        dim: !node.online,
                    },
                    h,
                    p,
                )
                .on_press(move |s: &mut AppState| s.open_node(&sid, &name)),
            );
        }
    }
    t.child(
        row().w_full().px(8.0).pt(6.0).child(
            tool(
                "btn-add-server-side",
                "Add Server",
                Some(&icons::PLUS),
                true,
                if h >= TOUCH { TOUCH } else { TOOL_H },
                false,
                p,
            )
            .on_press(|s: &mut AppState| s.open_add_server()),
        ),
    )
}

/// The shortcuts to the views under the tree.
fn shortcuts(s: &AppState, p: &Palette) -> El {
    let mut c = col().w_full().gap(1.0).pb(10.0).child(
        row()
            .w_full()
            .px(8.0)
            .py(6.0)
            .child(el().w_full().h(1.0).fill(p.border)),
    );
    for tab in [
        Tab::Sizes,
        Tab::Pressure,
        Tab::Cleanup,
        Tab::Devices,
        Tab::Settings,
    ] {
        let active = s.tab().nav() == tab;
        c = c.child(
            row()
                .key(tab.key())
                .role("tab")
                .label(tab.label())
                .w_full()
                .h(30.0)
                .px(8.0)
                .gap(8.0)
                .items_center()
                .radius(RADIUS_BTN)
                .fill(if active {
                    p.accent_tint
                } else {
                    Color::TRANSPARENT
                })
                .motion(motion::SNAPPY)
                .on_press(move |s: &mut AppState| s.set_tab(tab))
                .child(glyph(
                    nav_icon(tab),
                    15.0,
                    if active { p.accent_text } else { p.muted },
                ))
                .child(text(tab.label()).font(CELL).color(if active {
                    p.accent_text
                } else {
                    p.fg_soft
                })),
        );
    }
    c
}

fn brand(p: &Palette, top: f32) -> El {
    col()
        .w_full()
        .pt(top)
        .child(
            row()
                .key("brand")
                .w_full()
                .h(HEADER_H)
                .px(16.0)
                .gap(10.0)
                .items_center()
                .child(glyph(&icons::MARK, 24.0, p.accent).key("brand-mark"))
                .child(text("FileDeck").font(H1).color(p.fg)),
        )
        .child(el().w_full().h(1.0).fill(p.border))
}

fn sidebar(s: &AppState, p: &Palette, top: f32, bottom: f32) -> El {
    row()
        .h_full()
        .child(
            col()
                .key("sidebar")
                .w(SIDEBAR_WIDTH)
                .h_full()
                .fill(p.surface)
                .pb(bottom)
                .child(brand(p, top))
                // a short window scrolls the tree instead of clipping the last entries
                .child(
                    col()
                        .w_full()
                        .grow(1.0)
                        .min_h(0.0)
                        .scroll(ScrollSpec::default())
                        .child(tree(s, p, 30.0))
                        .child(shortcuts(s, p)),
                ),
        )
        .child(el().w(1.0).h_full().fill(p.border))
}

// ---- the header --------------------------------------------------------------

/// The title and the line under it, for the focused tab.
fn header_text(s: &AppState) -> (String, String) {
    let Some(t) = s.ws.focused_tab() else {
        return ("FileDeck".to_owned(), String::new());
    };
    let v = s.view_of(t.id);
    match (t.kind, &v.source) {
        (kind, Some(source)) if kind.is_data() => {
            let who = match (&v.selected_node, source) {
                (Some(node), Source::Server(_)) => {
                    format!("{} / {node}", s.server_name_of(source))
                }
                _ => s.server_name_of(source),
            };
            (who, format!("{} · {}", kind.label(), v.current_path))
        }
        (Tab::AddServer, _) => (
            "Add Server".to_owned(),
            "Connect to a FileDeck server".to_owned(),
        ),
        (kind, _) => (kind.label().to_owned(), String::new()),
    }
}

fn header(s: &AppState, p: &Palette, top: f32) -> El {
    let (title, sub) = header_text(s);
    let kind = s.tab();
    let mut text_col = col().grow(1.0).shrink().min_w(0.0).gap(1.0);
    text_col = text_col.child(line(title, H2, p.fg));
    if !sub.is_empty() {
        text_col = text_col.child(line(sub, SMALL, p.muted));
    }
    let dark = p.dark;
    let h = HEADER_BTN_H;
    let bar = row()
        .key("header")
        .w_full()
        .h(HEADER_H)
        .px(16.0)
        .gap(6.0)
        .items_center()
        .child(text_col)
        .child(
            tool(
                "hdr-sizes",
                "Sizes",
                Some(&icons::SIZES),
                true,
                h,
                kind == Tab::Sizes,
                p,
            )
            .on_press(|s: &mut AppState| s.set_tab(Tab::Sizes)),
        )
        .child(
            tool(
                "hdr-pressure",
                "Disk",
                Some(&icons::DISK),
                true,
                h,
                kind == Tab::Pressure,
                p,
            )
            .on_press(|s: &mut AppState| s.set_tab(Tab::Pressure)),
        )
        .child(
            tool(
                "hdr-cleanup",
                "Cleanup",
                Some(&icons::TRASH),
                true,
                h,
                kind == Tab::Cleanup,
                p,
            )
            .on_press(|s: &mut AppState| s.set_tab(Tab::Cleanup)),
        )
        .child(
            tool(
                "hdr-add-server",
                "Add Server",
                Some(&icons::PLUS),
                true,
                h,
                kind == Tab::AddServer,
                p,
            )
            .on_press(|s: &mut AppState| s.open_add_server()),
        )
        .child(
            tool(
                "btn-toggle-theme",
                if dark {
                    "Switch to light"
                } else {
                    "Switch to dark"
                },
                Some(if dark { &icons::SUN } else { &icons::MOON }),
                false,
                h,
                false,
                p,
            )
            .on_press(|s: &mut AppState| s.toggle_dark()),
        )
        .child(
            tool(
                "hdr-settings",
                "Settings",
                Some(&icons::SETTINGS),
                false,
                h,
                kind == Tab::Settings,
                p,
            )
            .on_press(|s: &mut AppState| s.set_tab(Tab::Settings)),
        );
    col()
        .w_full()
        .fill(p.surface)
        .pt(top)
        .child(bar)
        .child(el().w_full().h(1.0).fill(p.border))
}

// ---- the phone chrome --------------------------------------------------------

fn top_bar(s: &AppState, p: &Palette, top: f32) -> El {
    let dark = p.dark;
    let kind = s.tab();
    col()
        .w_full()
        .fill(p.surface)
        .pt(top)
        .child(
            row()
                .key("top-bar")
                .w_full()
                .h(TOUCH)
                .px(4.0)
                .gap(2.0)
                .items_center()
                .child(
                    tool(
                        "btn-drawer",
                        "Devices and servers",
                        Some(&icons::MENU),
                        false,
                        TOUCH,
                        s.drawer_open,
                        p,
                    )
                    .on_press(|s: &mut AppState| s.drawer_open = !s.drawer_open),
                )
                .child(glyph(&icons::MARK, 22.0, p.accent).key("brand-mark"))
                .child(text("FileDeck").font(H1).color(p.fg).truncate().grow(1.0))
                .child(
                    tool(
                        "btn-toggle-theme",
                        if dark {
                            "Switch to light"
                        } else {
                            "Switch to dark"
                        },
                        Some(if dark { &icons::SUN } else { &icons::MOON }),
                        false,
                        TOUCH,
                        false,
                        p,
                    )
                    .on_press(|s: &mut AppState| s.toggle_dark()),
                )
                .child(
                    tool(
                        "hdr-settings",
                        "Settings",
                        Some(&icons::SETTINGS),
                        false,
                        TOUCH,
                        kind == Tab::Settings,
                        p,
                    )
                    .on_press(|s: &mut AppState| s.set_tab(Tab::Settings)),
                ),
        )
        .child(el().w_full().h(1.0).fill(p.border))
}

/// The phone drawer: the tree of this device and its servers over a dimmed page.
fn drawer(s: &AppState, p: &Palette, top: f32, bottom: f32) -> El {
    let scrim = el()
        .key("drawer-scrim")
        .pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0))
        .fill(theme::rgba(0, 0, 0, 0.5))
        .on_press(|s: &mut AppState| s.drawer_open = false);
    let sheet = col()
        .key("drawer")
        .pin(Some(0.0), Some(0.0), None, Some(0.0))
        .w(300.0)
        .fill(p.surface)
        .border(1.0, p.border)
        .pb(bottom)
        .child(brand(p, top))
        .child(
            col()
                .w_full()
                .grow(1.0)
                .min_h(0.0)
                .scroll(ScrollSpec::default())
                .child(tree(s, p, TOUCH)),
        );
    col()
        .key("drawer-root")
        .pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0))
        .child(scrim)
        .child(sheet)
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

// ---- the panel tree --------------------------------------------------------

fn workspace(
    s: &AppState,
    p: &Palette,
    node: &Node,
    suffix: &BTreeMap<TabId, String>,
    many: bool,
    phone: bool,
) -> El {
    match node {
        Node::Leaf(id) => {
            let Some(t) = s.ws.panel(*id).and_then(Panel::active_tab) else {
                return el();
            };
            let sfx = suffix.get(&t.id).cloned().unwrap_or_default();
            let mut out = panel_of_tab(s, p, *id, t, sfx, phone);
            out = out.key(format!("panel-{id}"));
            let mut out = if many && s.ws.focus == *id {
                out.border(1.0, p.accent_line)
            } else {
                out
            };
            if let Some(menu) = add_menu(s, p, *id) {
                out = out.child(menu);
            }
            if let Some(mark) = drop_mark(s, p, *id) {
                out = out.child(mark);
            }
            out
        }
        Node::Split {
            axis,
            ratio,
            first,
            second,
        } => {
            let a = workspace(s, p, first, suffix, many, phone)
                .grow(*ratio)
                .min_w(0.0)
                .min_h(0.0);
            let b = workspace(s, p, second, suffix, many, phone)
                .grow(1.0 - *ratio)
                .min_w(0.0)
                .min_h(0.0);
            match axis {
                Axis::Row => row()
                    .w_full()
                    .grow(1.0)
                    .gap(theme::GUTTER)
                    .child(a)
                    .child(b),
                Axis::Column => col()
                    .h_full()
                    .grow(1.0)
                    .gap(theme::GUTTER)
                    .child(a)
                    .child(b),
            }
        }
    }
}

/// One file panel: its two-row header over the view of its active tab.
fn panel_of_tab(
    s: &AppState,
    p: &Palette,
    id: PanelId,
    tab: &TabEntry,
    sfx: String,
    phone: bool,
) -> El {
    let Some(panel) = s.ws.panel(id) else {
        return el();
    };
    let c = Tcx {
        s,
        v: s.view_of(tab.id),
        tid: tab.id,
        sfx,
        phone,
    };
    let body = views::tab_body(&c, tab.kind, p);
    let mut out = col()
        .key(format!("panel-{id}"))
        .w_full()
        .min_w(0.0)
        .min_h(0.0)
        .child(panel_bar(&c, panel, tab.kind, p))
        .child(body);
    if phone {
        // a phone page stacks the top bar, this panel and the bottom bar: it takes what is left
        out = out.grow(1.0).fill(p.bg);
    } else {
        out = out
            .h_full()
            .fill(p.surface)
            .radius(RADIUS)
            .border(1.0, p.border)
            .clip_rounded(RADIUS);
    }
    out
}

/// The header of a panel: tabs and address, then the actions.
fn panel_bar(c: &Tcx, panel: &Panel, kind: Tab, p: &Palette) -> El {
    let phone = c.phone;
    let strip_h = if phone { 44.0 } else { STRIP_HEIGHT };
    let mut strip = row()
        .key(format!("strip-{}", panel.id))
        .w_full()
        .h(strip_h)
        .px(if phone { 12.0 } else { 8.0 })
        .gap(6.0)
        .items_center();
    // a panel that is alone with one tab shows its address only, as the web app does
    let chips = !phone && (panel.tabs.len() > 1 || c.s.ws.panels.len() > 1);
    if chips {
        let lit = c.s.ws.focus == panel.id;
        for (i, t) in panel.tabs.iter().enumerate() {
            strip = strip.child(tab_chip(c.s, p, t, i == panel.active, lit));
        }
    }
    strip = strip.child(if kind.is_data() {
        address_bar(c, p)
    } else {
        line(
            match kind {
                Tab::AddServer => "Add Server",
                other => other.label(),
            },
            H2,
            p.fg,
        )
        .grow(1.0)
    });
    let mut bar = col().w_full().child(strip);
    if let Some(actions) = actions_row(c, panel, kind, p) {
        bar = bar.child(actions);
    }
    // the bar is 72 points on a desktop: 36 for the strip, 35 for the actions, 1 for the rule
    let _ = (BAR_HEIGHT, BAR_ROW_H);
    bar.child(el().w_full().h(1.0).fill(p.border))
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
        .on_drag(move |s: &mut AppState, d: &mut Drag, _tx: &mut Tx| {
            let [x, y] = d.window_point();
            match d.phase {
                Phase::Down => s.tab_drag_start(tid, x, y),
                Phase::Move => s.tab_drag_move(x, y, d.dx, d.dy),
                Phase::Up => s.tab_drag_end(x, y, d.cancelled(), d.screen_point()),
            }
        })
        .child(glyph(nav_icon(t.kind), 14.0, fg))
        .child(line(tab_title(s, tid, t.kind), CELL, fg));
    if active && s.can_pop_out() {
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
    chip.child(
        tab_icon(&format!("close-{tid}"), "Close tab", &icons::CLOSE, p)
            .on_press(move |s: &mut AppState| s.close_tab(tid)),
    )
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

/// The address bar: the path as pressable parts, or a text field while the user types.
fn address_bar(c: &Tcx, p: &Palette) -> El {
    let (tid, v) = (c.tid, c.v);
    let h = if c.phone { 40.0 } else { TOOL_H };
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
            .fill(p.surface2)
            .border(1.0, p.accent_line)
            .on_edit(edit_access(move |s: &mut AppState| s.address_mut(tid)))
            .on_submit(move |s: &mut AppState, _tx: &mut Tx| {
                s.focus_tab(tid);
                s.submit_address();
            });
    }
    let root = match &v.source {
        Some(Source::Local) => "This Device".to_owned(),
        _ => v.selected_node.clone().unwrap_or_else(|| "Node".to_owned()),
    };
    let trail = local_fs::crumbs(&v.current_path, &root);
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
    let mut bar = row()
        .key(c.k("crumbs"))
        .grow(1.0)
        .min_w(0.0)
        .h(h)
        .px(4.0)
        .gap(2.0)
        .items_center()
        .radius(RADIUS_BTN)
        .fill(p.surface2)
        .border(1.0, p.border);
    for (n, item) in shown.into_iter().enumerate() {
        if n > 0 {
            bar = bar.child(text("/").font(CELL).color(p.muted));
        }
        bar = match item {
            None => bar.child(text("…").font(CELL).color(p.muted)),
            Some((i, crumb)) => {
                let path = crumb.path.clone();
                bar.child(
                    row()
                        .key(c.k(&format!("crumb-{i}")))
                        .role("button")
                        .label(&crumb.label)
                        .h(h - 6.0)
                        .px(6.0)
                        .items_center()
                        .radius(4.0)
                        .shrink()
                        .min_w(0.0)
                        .motion(motion::SNAPPY)
                        .on_press(act(tid, move |s: &mut AppState| s.open_dir(path.clone())))
                        .child(line(
                            &crumb.label,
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

/// The toolbar of a panel: navigation on the left, the other views and the layout on the right.
fn actions_row(c: &Tcx, panel: &Panel, kind: Tab, p: &Palette) -> Option<El> {
    let (tid, pid) = (c.tid, panel.id);
    if c.phone {
        return match kind {
            Tab::Browse | Tab::Sizes | Tab::Pressure | Tab::Cleanup => {
                let mut r = phone_actions().child(
                    tool(
                        &c.k("btn-up"),
                        "Up",
                        Some(&icons::UP),
                        false,
                        TOUCH,
                        false,
                        p,
                    )
                    .on_press(act(tid, |s: &mut AppState| s.go_up())),
                );
                r = r.child(
                    tool(
                        &c.k("btn-refresh"),
                        "Refresh",
                        Some(&icons::REFRESH),
                        false,
                        TOUCH,
                        false,
                        p,
                    )
                    .on_press(act(tid, |s: &mut AppState| s.refresh())),
                );
                if kind == Tab::Browse {
                    r = r.child(filter_input(c, p, TOUCH - 8.0));
                } else {
                    r = r.child(busy_note(c, p));
                }
                Some(r)
            }
            Tab::Devices => Some(
                phone_actions()
                    .child(
                        tool(
                            &c.k("btn-refresh"),
                            "Refresh",
                            Some(&icons::REFRESH),
                            false,
                            TOUCH,
                            false,
                            p,
                        )
                        .on_press(act(tid, |s: &mut AppState| s.refresh())),
                    )
                    .child(el().grow(1.0))
                    .child(
                        tool(
                            &c.k("btn-add-server-bar"),
                            "Add Server",
                            Some(&icons::PLUS),
                            true,
                            TOUCH - 8.0,
                            false,
                            p,
                        )
                        .on_press(act(tid, |s: &mut AppState| s.open_add_server())),
                    ),
            ),
            Tab::Settings | Tab::AddServer => None,
        };
    }
    let h = TOOL_H;
    // beside another panel there is no room for words: the buttons keep their icons and labels
    let words = c.s.ws.panels.len() < 2;
    let mut r = row()
        .key(c.k("actions"))
        .w_full()
        .h(BAR_ROW_H - 1.0)
        .px(8.0)
        .gap(6.0)
        .items_center()
        // a narrow split panel scrolls the actions instead of cutting off Split and Tab
        .scroll_x();
    if kind.is_data() {
        r = r.child(
            tool(&c.k("btn-up"), "Up", Some(&icons::UP), words, h, false, p)
                .on_press(act(tid, |s: &mut AppState| s.go_up())),
        );
    }
    if !matches!(kind, Tab::Settings | Tab::AddServer) {
        r = r.child(
            tool(
                &c.k("btn-refresh"),
                "Refresh",
                Some(&icons::REFRESH),
                words,
                h,
                false,
                p,
            )
            .on_press(act(tid, |s: &mut AppState| s.refresh())),
        );
    }
    if kind == Tab::Browse {
        r = r.child(filter_input(c, p, h));
    } else {
        r = r.child(busy_note(c, p));
    }
    r = r.child(el().grow(1.0));
    if kind.is_data() {
        for (key, label, mark, to) in [
            ("btn-sizes", "Sizes", &icons::SIZES, Tab::Sizes),
            ("btn-pressure", "Disk", &icons::DISK, Tab::Pressure),
            ("btn-cleanup", "Cleanup", &icons::TRASH, Tab::Cleanup),
        ] {
            r = r.child(
                tool(&c.k(key), label, Some(mark), words, h, kind == to, p)
                    .on_press(act(tid, move |s: &mut AppState| s.set_tab(to))),
            );
        }
    }
    let chips = panel.tabs.len() > 1 || c.s.ws.panels.len() > 1;
    if !chips && c.s.can_pop_out() {
        r = r.child(
            tool(
                &format!("popout-{tid}"),
                "Window",
                Some(&icons::EXTERNAL),
                words,
                h,
                false,
                p,
            )
            .on_press(move |s: &mut AppState| s.pop_out(tid)),
        );
    }
    Some(
        r.child(
            tool(
                &c.k("btn-split"),
                "Split",
                Some(&icons::SPLIT),
                words,
                h,
                false,
                p,
            )
            .on_press(move |s: &mut AppState| s.split_panel(pid)),
        )
        .child(
            tool(
                &format!("add-{pid}"),
                "Tab",
                Some(&icons::PLUS),
                words,
                h,
                false,
                p,
            )
            .on_press(move |s: &mut AppState| s.toggle_add_menu(pid)),
        ),
    )
}

fn phone_actions() -> El {
    row().w_full().h(52.0).px(4.0).gap(2.0).items_center()
}

/// "Loading…" while a fetch of this tab is out.
fn busy_note(c: &Tcx, p: &Palette) -> El {
    if c.v.busy() {
        text("Loading…").font(SMALL).color(p.muted)
    } else {
        el()
    }
}

fn filter_input(c: &Tcx, p: &Palette, h: f32) -> El {
    let tid = c.tid;
    let input = text_input(&c.v.filter, CELL)
        .key(c.k("input-filter"))
        .label("Filter")
        .placeholder("Filter", p.muted)
        .color(p.fg)
        .single_line()
        .align_y(Align::Center)
        .h(h)
        .px(10.0)
        .radius(RADIUS_BTN)
        .fill(p.surface2)
        .border(1.0, p.border)
        .on_edit(edit_access(move |s: &mut AppState| s.filter_mut(tid)));
    if c.phone {
        input.grow(1.0).min_w(0.0)
    } else {
        input.w(180.0).min_w(180.0)
    }
}

/// The row of view kinds under the bar after a press on "Tab".
fn add_menu(s: &AppState, p: &Palette, panel: PanelId) -> Option<El> {
    if s.add_menu != Some(panel) {
        return None;
    }
    let mut menu = row()
        .key(format!("menu-{panel}"))
        .absolute(8.0, BAR_HEIGHT + 2.0)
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
    let body_h = (h - BAR_HEIGHT).max(1.0);
    let tint = p.accent_tint;
    match target {
        DropTarget::Split { panel: on, side } if on == panel => {
            let (l, t, r, b) = match side {
                Side::Left => (0.0, BAR_HEIGHT, w * (1.0 - 0.5), 0.0),
                Side::Right => (w * 0.5, BAR_HEIGHT, 0.0, 0.0),
                Side::Top => (0.0, BAR_HEIGHT, 0.0, body_h * 0.5),
                Side::Bottom => (0.0, BAR_HEIGHT + body_h * 0.5, 0.0, 0.0),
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
                    .absolute(x.max(0.0), 5.0)
                    .w(3.0)
                    .h(STRIP_HEIGHT - 10.0)
                    .radius(2.0)
                    .fill(p.accent),
            )
        }
        _ => None,
    }
}

/// The release version. The build scripts pass `FILEDECK_VERSION_NAME`, which is the tag.
pub fn version() -> &'static str {
    option_env!("FILEDECK_VERSION_NAME").unwrap_or(env!("CARGO_PKG_VERSION"))
}
