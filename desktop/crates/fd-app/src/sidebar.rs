//! The sidebar of the web app (`aside.side`): the brand header, collapsible Nodes, Networks
//! and Bookmarks sections, the view buttons, a quiet status line and the footer with the
//! theme switcher and the Settings button. A phone shows the same content in a drawer.

use rune::tok::motion;
use rune::{Color, Cursor, El, Icon, Key, Orientation, Phase, ScrollSpec, col, el, row, text};

use crate::icons::{self, glyph};
use crate::state::{AppState, Conn, Source, Tab, ThemeMode};
use crate::theme::{
    self, BRAND, CELL, HEADER_H, NAV, Palette, RADIUS_BTN, SECTION, SIDEBAR_WIDTH, SMALL,
    TREE_ROW_H,
};
use crate::ui::{Kind, button, dot, line, para};
use crate::workspace::DropTarget;

/// The mark and the name, as the web `.side-brand` draws them: monochrome, upper case.
pub(crate) fn brand(p: &Palette, top: f32) -> El {
    col()
        .w_full()
        .pt(top)
        .child(
            row()
                .key("brand")
                .w_full()
                .h(HEADER_H - 1.0)
                .px(20.0)
                .gap(10.0)
                .items_center()
                .child(glyph(&icons::MARK, 20.0, p.fg).key("brand-mark"))
                .child(text("FILEDECK").font(BRAND).color(p.fg)),
        )
        .child(el().w_full().h(1.0).fill(p.border))
}

/// One row of the tree.
struct Leaf<'a> {
    key: String,
    /// How deep the row sits: 0 for a device or a server, 1 for what is inside it.
    level: u8,
    /// The fold key and whether it is open. `None` for a row with nothing inside.
    fold: Option<(String, bool)>,
    lead: Lead,
    label: &'a str,
    here: bool,
    badge: Option<&'a str>,
    /// The share of the disk that is used, drawn as a thin bar under the label.
    bar: Option<f32>,
    dim: bool,
}

enum Lead {
    Icon(&'static Icon),
    Dot(Color),
}

/// The vertical indent guide of one level: a 1 point line in `--surface-3`.
fn guide(p: &Palette) -> El {
    row()
        .w(14.0)
        .h_full()
        .justify_center()
        .child(el().w(1.0).h_full().fill(p.surface3))
}

fn tree_row(l: Leaf, h: f32, p: &Palette) -> El {
    let fg = if l.here { p.fg } else { p.fg_soft };
    let mut r = row()
        .w_full()
        .min_w(0.0)
        .h(h)
        .pl(4.0)
        .pr(8.0)
        .items_center();
    for _ in 0..l.level {
        r = r.child(guide(p));
    }
    r = match l.fold {
        Some((fold, open)) => r.child(chevron(&l.key, &fold, open, p)),
        None => r.child(el().w(24.0).h(24.0)),
    };
    r = r.child(el().w(4.0));
    r = match l.lead {
        Lead::Icon(i) => r.child(glyph(i, 15.0, p.muted)),
        Lead::Dot(c) => r.child(row().w(15.0).justify_center().child(dot(c))),
    };
    r = r.child(el().w(7.0)).child(
        line(l.label, CELL, fg)
            .grow(1.0)
            .min_w(0.0)
            .shrink()
            .help_when_truncated(l.label),
    );
    if let Some(b) = l.badge {
        r = r.child(
            row()
                .px(6.0)
                .py(1.0)
                .radius(8.0)
                .fill(p.accent_tint)
                .border(1.0, p.accent_line)
                .child(
                    text(b)
                        .font(NAV)
                        .color(if b == "!" { p.danger } else { p.accent_text }),
                ),
        );
    }
    let mut out = col()
        .key(l.key)
        .role("button")
        .label(l.label)
        .w_full()
        .min_w(0.0)
        .radius(RADIUS_BTN)
        .fill(if l.here {
            p.accent_tint
        } else {
            Color::TRANSPARENT
        })
        .hover_fill(if l.here { p.accent_tint } else { p.surface2 })
        .motion(motion::SNAPPY)
        .child(r);
    if let Some(frac) = l.bar {
        out = out.child(
            row()
                .w_full()
                .pl(l.level as f32 * 14.0 + 4.0 + 24.0 + 4.0)
                .pr(10.0)
                .pb(5.0)
                .child(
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
        out = out.dim(0.6);
    }
    out
}

/// The twisty of a row. It folds and unfolds the row and never opens it.
fn chevron(row_key: &str, fold: &str, open: bool, p: &Palette) -> El {
    let fold = fold.to_owned();
    row()
        .key(format!("{row_key}-fold"))
        .role("button")
        .label(if open { "Collapse" } else { "Expand" })
        .w(24.0)
        .h(24.0)
        .radius(4.0)
        .items_center()
        .justify_center()
        .hover_fill(p.surface3)
        .on_press(move |s: &mut AppState| s.toggle_side(&fold))
        .child(glyph(
            if open {
                &icons::CHEVRON_DOWN
            } else {
                &icons::CHEVRON_RIGHT
            },
            14.0,
            p.muted,
        ))
}

/// A collapsible section header: a rounded `--band` row with a twisty and an upper case name.
fn section(key: &str, label: &str, open: bool, h: f32, p: &Palette) -> El {
    let fold = key.to_owned();
    row()
        .key(format!("side-sec-{key}"))
        .role("button")
        .label(label)
        .w_full()
        .h(h)
        .px(10.0)
        .gap(8.0)
        .items_center()
        .radius(RADIUS_BTN)
        .fill(p.band)
        .hover_fill(p.surface2)
        .motion(motion::SNAPPY)
        .on_press(move |s: &mut AppState| s.toggle_side(&fold))
        .child(glyph(
            if open {
                &icons::CHEVRON_DOWN
            } else {
                &icons::CHEVRON_RIGHT
            },
            14.0,
            p.muted,
        ))
        .child(text(label.to_uppercase()).font(SECTION).color(p.fg_soft))
}

/// A quiet line of muted text inside a section.
fn note(label: &str, p: &Palette) -> El {
    row()
        .w_full()
        .pl(46.0)
        .pr(10.0)
        .py(7.0)
        .child(para(label, SMALL, p.muted).grow(1.0).min_w(0.0).shrink())
}

fn conn_colour(conn: &Conn, p: &Palette) -> Color {
    match conn {
        Conn::Connected => p.fg,
        Conn::Connecting => p.accent_text,
        Conn::Failed(_) => p.danger,
        Conn::Idle => p.muted,
    }
}

/// The three sections. `h` is the height of a row: 40 on a desktop, 48 for a finger.
fn tree(s: &AppState, p: &Palette, h: f32) -> El {
    let cur = s.cur();
    let focus = s.tab().is_data();
    let local_here = focus && cur.source == Some(Source::Local);
    let mut t = col().w_full().gap(2.0).pt(10.0).pb(8.0).px(10.0);

    // ---- Nodes
    let open = s.side_open("sec-nodes");
    t = t.child(section("sec-nodes", "Nodes", open, h, p));
    if open {
        t = t.child(local_node(s, p, h, local_here));
        t = t.child(servers(s, p, h, focus));
        t = t.child(
            row()
                .key("btn-add-server-side")
                .role("button")
                .label("Add Server")
                .w_full()
                .h(h - 6.0)
                .pl(32.0)
                .gap(8.0)
                .items_center()
                .radius(RADIUS_BTN)
                .hover_fill(p.surface2)
                .motion(motion::SNAPPY)
                .on_press(|s: &mut AppState| s.open_add_server())
                .child(glyph(&icons::PLUS, 14.0, p.muted))
                .child(text("Add Server").font(SMALL).color(p.muted)),
        );
    }

    // ---- Networks
    t = t.child(el().h(4.0));
    let open = s.side_open("sec-networks");
    t = t.child(section("sec-networks", "Networks", open, h, p));
    if open {
        t = t.child(note("No network sources", p));
    }

    // ---- Bookmarks
    t = t.child(el().h(4.0));
    let open = s.side_open("sec-bookmarks");
    t = t.child(section("sec-bookmarks", "Bookmarks", open, h, p));
    if open {
        if s.config.bookmarks.is_empty() {
            t = t.child(note("Star a folder to keep it here.", p));
        }
        for (i, b) in s.config.bookmarks.iter().enumerate() {
            let here = focus
                && cur.source.as_ref() == Some(&b.source)
                && cur.current_path == b.path
                && (b.node.is_none() || cur.selected_node == b.node);
            t = t.child(
                tree_row(
                    Leaf {
                        key: format!("bookmark-{i}"),
                        level: 0,
                        fold: None,
                        lead: Lead::Icon(&icons::STAR_FILLED),
                        label: &b.label(),
                        here,
                        badge: None,
                        bar: None,
                        dim: false,
                    },
                    h,
                    p,
                )
                .on_press(move |s: &mut AppState| s.open_bookmark(i)),
            );
        }
    }
    t
}

/// This device with its folders and its Trash.
fn local_node(s: &AppState, p: &Palette, h: f32, local_here: bool) -> El {
    let cur = s.cur();
    let open = s.side_open("node-local");
    let on_root = s
        .quick_roots
        .iter()
        .any(|(_, path)| *path == cur.current_path);
    let mut t = col().w_full().gap(1.0).child(
        tree_row(
            Leaf {
                key: "tree-device".to_owned(),
                level: 0,
                fold: Some(("node-local".to_owned(), open)),
                lead: Lead::Dot(p.fg),
                label: &s.device.name,
                here: local_here
                    && cur.selected_entry.is_none()
                    && !on_root
                    && s.tab() == Tab::Browse,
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
    if !open {
        return t;
    }
    // the root of the file system first, then Home and Downloads
    let mut roots: Vec<&(&'static str, String)> = s.quick_roots.iter().collect();
    roots.sort_by_key(|(name, _)| *name != "Root");
    for (name, path) in roots {
        let target = path.clone();
        let label = if *name == "Root" { "/ (root)" } else { name };
        t = t.child(
            tree_row(
                Leaf {
                    key: format!("tree-root-{}", name.to_lowercase()),
                    level: 1,
                    fold: None,
                    lead: Lead::Icon(&icons::FOLDER),
                    label,
                    here: local_here && s.tab() == Tab::Browse && cur.current_path == *path,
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
    t.child(
        tree_row(
            Leaf {
                key: "tree-trash".to_owned(),
                level: 1,
                fold: None,
                lead: Lead::Icon(&icons::TRASH),
                label: "Trash",
                here: local_here && s.tab() == Tab::Cleanup,
                badge: None,
                bar: None,
                dim: false,
            },
            h,
            p,
        )
        .on_press(|s: &mut AppState| {
            if s.cur().source != Some(Source::Local) {
                s.select_source(Source::Local);
            }
            s.set_tab(Tab::Cleanup);
        }),
    )
}

/// Every saved server with its nodes.
fn servers(s: &AppState, p: &Palette, h: f32, focus: bool) -> El {
    let cur = s.cur();
    let mut t = col().w_full().gap(1.0);
    for server in &s.config.servers {
        let live = s.servers_live.get(&server.id);
        let conn = live.map_or(Conn::Idle, |l| l.conn.clone());
        let open = s.side_open(&format!("server-{}", server.id));
        let id = server.id.clone();
        t = t.child(
            row()
                .w_full()
                .items_center()
                .child(
                    tree_row(
                        Leaf {
                            key: format!("tree-server-{}", server.id),
                            level: 0,
                            fold: Some((format!("server-{}", server.id), open)),
                            lead: Lead::Dot(conn_colour(&conn, p)),
                            label: &server.name,
                            here: false,
                            badge: if s.server_view_as(&server.id).is_some() {
                                Some("View as")
                            } else {
                                (server.share_local && s.share_port_of(&server.id).is_some())
                                    .then_some("Sharing")
                            },
                            bar: None,
                            dim: false,
                        },
                        h,
                        p,
                    )
                    .on_press(move |s: &mut AppState| {
                        s.fetch_server_nodes(&id);
                        s.set_tab(Tab::Devices);
                    })
                    .grow(1.0)
                    .w_frac(0.0),
                )
                .child(side_share(p, h, &server.id, None)),
        );
        if !open {
            continue;
        }
        match &conn {
            Conn::Failed(why) => {
                t = t.child(
                    row().w_full().pl(46.0).pr(10.0).py(3.0).child(
                        para(format!("Offline: {why}"), SMALL, p.danger)
                            .grow(1.0)
                            .min_w(0.0)
                            .shrink(),
                    ),
                );
            }
            Conn::Connecting => t = t.child(note("Connecting…", p)),
            _ => {}
        }
        for node in live.map(|l| l.nodes.as_slice()).unwrap_or_default() {
            let here = focus
                && cur.source == Some(Source::Server(server.id.clone()))
                && cur.selected_node.as_deref() == Some(node.name.as_str());
            let (sid, name) = (server.id.clone(), node.name.clone());
            t = t.child(
                row()
                    .w_full()
                    .items_center()
                    .child(
                        tree_row(
                            Leaf {
                                key: format!("tree-node-{}-{}", server.id, node.name),
                                level: 1,
                                fold: None,
                                lead: Lead::Dot(if node.online { p.fg } else { p.danger }),
                                label: &node.name,
                                here,
                                badge: None,
                                bar: None,
                                dim: !node.online,
                            },
                            h,
                            p,
                        )
                        .on_press(move |s: &mut AppState| s.open_node(&sid, &name))
                        .grow(1.0)
                        .w_frac(0.0),
                    )
                    .child(side_share(p, h, &server.id, Some(&node.name))),
            );
            if here && node.online {
                for mount in &cur.mounts {
                    let path = mount.path.clone();
                    let bar = (mount.total_bytes > 0)
                        .then(|| mount.used() as f32 / mount.total_bytes as f32);
                    t = t.child(
                        tree_row(
                            Leaf {
                                key: format!("tree-mount-{}-{}-{path}", server.id, node.name),
                                level: 2,
                                fold: None,
                                lead: Lead::Icon(&icons::DISK),
                                label: if path == "/" { "/ (root)" } else { &path },
                                here: s.tab() == Tab::Browse && cur.current_path == path,
                                badge: mount.high().then_some("!"),
                                bar,
                                dim: false,
                            },
                            h,
                            p,
                        )
                        .label(if mount.high() {
                            format!("{path}, High disk usage")
                        } else {
                            path.clone()
                        })
                        .on_press(move |s: &mut AppState| s.open_mount(path.clone())),
                    );
                }
            }
        }
        if conn == Conn::Connected && s.server_view_as(&server.id).is_none() {
            let sid = server.id.clone();
            let here_cleanup = focus
                && s.tab() == Tab::Cleanup
                && cur.source == Some(Source::Server(server.id.clone()));
            t = t.child(
                tree_row(
                    Leaf {
                        key: format!("tree-cleanup-{}", server.id),
                        level: 1,
                        fold: None,
                        lead: Lead::Icon(&icons::TRASH),
                        label: "Cleanup",
                        here: here_cleanup,
                        badge: None,
                        bar: None,
                        dim: false,
                    },
                    h,
                    p,
                )
                .on_press(move |s: &mut AppState| s.open_server_cleanup(&sid, None)),
            );
        }
    }
    t
}

fn side_share(p: &Palette, h: f32, server: &str, node: Option<&str>) -> El {
    let key = format!("side-share-{server}-{}", node.unwrap_or_default());
    let server = server.to_owned();
    let node = node.map(str::to_owned);
    button(&key, "Invite", Kind::Secondary, p)
        .label("Invite a device")
        .h(h)
        .px(10.0)
        .on_press(move |s: &mut AppState| s.open_share_panel(&server, node.as_deref()))
}

/// The view buttons under the tree: rounded `--surface-2` pills.
fn views(s: &AppState, p: &Palette, h: f32, two_columns: bool) -> El {
    let pill = |tab: Tab, label: &str, mark: &'static Icon| {
        let active = s.tab().nav() == tab;
        row()
            .key(tab.key())
            .role("tab")
            .label(label)
            .w_full()
            .grow(1.0)
            .min_w(0.0)
            .h(h)
            .px(10.0)
            .gap(8.0)
            .items_center()
            .radius(RADIUS_BTN)
            .fill(if active { p.accent_tint } else { p.surface2 })
            .border(
                1.0,
                if active {
                    p.accent_line
                } else {
                    Color::TRANSPARENT
                },
            )
            .hover_fill(if active { p.accent_tint } else { p.surface3 })
            .motion(motion::SNAPPY)
            .on_press(move |s: &mut AppState| s.open_view(tab))
            .child(glyph(
                mark,
                15.0,
                if active { p.accent_text } else { p.muted },
            ))
            .child(line(label, CELL, p.fg).grow(1.0))
    };
    let mut c = col().key("side-views").w_full().gap(6.0).px(10.0).py(8.0);
    // the five view buttons, in the order of the web `VIEW_ORDER`
    let all = Tab::VIEW_ORDER.map(|tab| pill(tab, tab.label(), crate::ui::nav_icon(tab)));
    if two_columns {
        let mut it = all.into_iter();
        while let Some(a) = it.next() {
            let mut r = row().w_full().gap(6.0).child(a);
            // an odd last button takes the whole row
            if let Some(b) = it.next() {
                r = r.child(b);
            }
            c = c.child(r);
        }
        c
    } else {
        for v in all {
            c = c.child(v);
        }
        c
    }
}

/// The quiet status line above the footer. It also holds the drag hint and the errors.
fn status(s: &AppState, p: &Palette) -> El {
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
        .key("side-status")
        .w_full()
        .min_h(26.0)
        .px(14.0)
        .py(4.0)
        .items_center()
        .child(para(msg, SMALL, color).grow(1.0).shrink())
}

/// The footer: the theme switcher (Light, Dark, System) and the Settings button.
fn footer(s: &AppState, p: &Palette, h: f32) -> El {
    let mode = s.theme_mode();
    let seg = |key: &'static str, label: &str, mark: &'static Icon, to: ThemeMode| {
        let on = mode == to;
        row()
            .key(key)
            .role("radio")
            .label(label)
            .checked(on)
            .grow(1.0)
            .min_w(0.0)
            .h(h - 8.0)
            .items_center()
            .justify_center()
            .radius(RADIUS_BTN - 2.0)
            .fill(if on { p.surface } else { Color::TRANSPARENT })
            .hover_fill(if on { p.surface } else { p.surface3 })
            .motion(motion::SNAPPY)
            .on_press(move |s: &mut AppState| s.set_theme_mode(to))
            .child(glyph(mark, 15.0, if on { p.fg } else { p.muted }))
    };
    let settings = s.tab() == Tab::Settings;
    row()
        .key("side-foot")
        .w_full()
        .gap(8.0)
        .px(10.0)
        .pb(10.0)
        .pt(4.0)
        .child(
            row()
                .key("theme-seg")
                .grow(1.0)
                .min_w(0.0)
                .h(h)
                .padding(4.0)
                .gap(2.0)
                .radius(RADIUS_BTN)
                .fill(p.surface2)
                .child(seg("theme-light", "Light", &icons::SUN, ThemeMode::Light))
                .child(seg("theme-dark", "Dark", &icons::MOON, ThemeMode::Dark))
                .child(seg(
                    "theme-system",
                    "System",
                    &icons::DEVICES,
                    ThemeMode::System,
                )),
        )
        .child(
            row()
                .key(Tab::Settings.key())
                .role("tab")
                .label("Settings")
                .w(h)
                .h(h)
                .items_center()
                .justify_center()
                .radius(RADIUS_BTN)
                .fill(if settings { p.accent_tint } else { p.surface2 })
                .hover_fill(if settings { p.accent_tint } else { p.surface3 })
                .motion(motion::SNAPPY)
                .on_press(|s: &mut AppState| s.set_tab(Tab::Settings))
                .child(glyph(
                    &icons::SETTINGS,
                    16.0,
                    if settings { p.accent_text } else { p.fg_soft },
                )),
        )
}

/// What sits under the brand: the scrolling tree, the view buttons, the status line and the
/// footer.
fn body(s: &AppState, p: &Palette, row_h: f32, foot_h: f32, two_columns: bool) -> El {
    col()
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .child(
            col()
                .key("side-scroll")
                .w_full()
                .grow(1.0)
                .min_h(0.0)
                // a short window scrolls the tree instead of clipping the last entries
                .scroll(ScrollSpec::default())
                .child(tree(s, p, row_h)),
        )
        .child(views(s, p, row_h - 4.0, two_columns))
        .child(status(s, p))
        .child(footer(s, p, foot_h))
}

const MIN_WIDTH: f32 = 200.0;
const KEY_STEP: f32 = 16.0;

fn max_width(window_width: f32) -> f32 {
    (window_width / 2.0).floor().max(MIN_WIDTH)
}

pub(crate) fn width(s: &AppState, window_width: f32) -> f32 {
    let preferred = s
        .sidebar_drag_width
        .or(s.config.sidebar_width.map(|width| width as f32))
        .unwrap_or(SIDEBAR_WIDTH);
    if window_width > 0.0 {
        preferred.clamp(MIN_WIDTH, max_width(window_width))
    } else {
        preferred.max(MIN_WIDTH)
    }
}

fn save_width(s: &mut AppState, width: Option<f32>) {
    let width = width.map(|width| width as u32);
    if width != s.config.sidebar_width {
        s.config.sidebar_width = width;
        s.save_config();
    }
}

fn separator(width: f32, max: f32, p: &Palette) -> El {
    col()
        .key("sidebar-separator")
        .role("separator")
        .label("Resize left panel")
        .orientation(Orientation::Vertical)
        .focusable(true)
        .w(13.0)
        .h_full()
        .mx(-6.0)
        .items_center()
        .justify_center()
        .cursor(Cursor::ResizeColumn)
        .paint_order(1)
        .hover_fill(p.accent_tint)
        .child(el().w(1.0).h_full().fill(p.border))
        .on_drag(move |s: &mut AppState, drag, tx| {
            if drag.phase == Phase::Down {
                drag.data = width;
                return;
            }
            let next = (drag.data + drag.dx).round().clamp(MIN_WIDTH, max);
            if drag.phase == Phase::Up {
                s.sidebar_drag_width = None;
                if !drag.cancelled() && drag.dx != 0.0 {
                    save_width(s, Some(next));
                }
            } else {
                s.sidebar_drag_width = Some(next);
            }
            tx.instant();
        })
        .on_double_press_tx(|s: &mut AppState, tx| {
            save_width(s, None);
            tx.instant();
        })
        .on_key(move |s: &mut AppState, key, tx| {
            let next = match key.key {
                Key::Left => Some((width - KEY_STEP).max(MIN_WIDTH)),
                Key::Right => Some((width + KEY_STEP).min(max)),
                Key::End => Some(max),
                Key::Home => None,
                _ => return false,
            };
            if next != Some(width) {
                save_width(s, next);
                tx.instant();
            }
            true
        })
}

/// The desktop sidebar with its resize handle on the right edge.
pub(crate) fn sidebar(s: &AppState, p: &Palette, top: f32, bottom: f32, window_width: f32) -> El {
    let width = width(s, window_width);
    row()
        .h_full()
        .child(
            col()
                .key("sidebar")
                .w(width)
                .h_full()
                .fill(p.surface)
                .pb(bottom)
                .child(brand(p, top))
                .child(body(s, p, TREE_ROW_H, 44.0, false)),
        )
        .child(separator(width, max_width(window_width), p))
}

/// The phone drawer: the same sidebar over a dimmed page.
pub(crate) fn drawer(s: &AppState, p: &Palette, top: f32, bottom: f32) -> El {
    let scrim = el()
        .key("drawer-scrim")
        .pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0))
        .fill(theme::rgba(0, 0, 0, 0.5))
        .on_press(|s: &mut AppState| {
            s.drawer_open = false;
            s.panel_menu = None;
        });
    let sheet = col()
        .key("drawer")
        .pin(Some(0.0), Some(0.0), None, Some(0.0))
        .w(300.0)
        .fill(p.surface)
        .border(1.0, p.border)
        .pb(bottom)
        .child(brand(p, top))
        .child(body(s, p, 44.0, 48.0, true));
    col()
        .key("drawer-root")
        .pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0))
        .child(scrim)
        .child(sheet)
}
