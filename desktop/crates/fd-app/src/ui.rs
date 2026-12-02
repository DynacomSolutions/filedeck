//! The Rune view. Colours and sizes come from [`crate::theme`].
//!
//! Narrow screens get a bottom navigation bar, wide screens get a sidebar.
//! Safe areas and the keyboard inset move the content, never hide it.

use fd_client::format_bytes;
use rune::tok::motion;
use rune::{Color, Cx, El, ScrollSpec, col, el, row, text, text_input};

use crate::local::{self, Control};
use crate::state::{AppState, Conn, Source, Tab};
use crate::theme::{
    self, BODY, H1, H2, NAV, Palette, RADIUS, RADIUS_BTN, SECTION, SIDEBAR_WIDTH, SMALL, TOUCH,
    WIDE_BREAKPOINT,
};

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Primary,
    Secondary,
    Danger,
}

fn button(key: &str, label: &str, kind: Kind, p: &Palette) -> El {
    let (fill, fg, edge) = match kind {
        Kind::Primary => (p.accent_fill, p.on_accent, p.accent_fill),
        Kind::Secondary => (p.surface2, p.fg, p.border),
        Kind::Danger => (p.surface2, p.danger, p.border),
    };
    row()
        .key(key)
        .role("button")
        .label(label)
        .h(TOUCH)
        .px(16.0)
        .radius(RADIUS_BTN)
        .fill(fill)
        .border(1.0, edge)
        .items_center()
        .justify_center()
        .motion(motion::SNAPPY)
        .child(text(label).font(BODY).color(fg))
}

fn card(p: &Palette) -> El {
    col()
        .w_full()
        .gap(10.0)
        .padding(16.0)
        .radius(RADIUS)
        .fill(p.surface)
        .border(1.0, p.border)
}

fn section_label(label: &str, p: &Palette) -> El {
    text(label.to_uppercase()).font(SECTION).color(p.muted)
}

fn muted(label: impl Into<String>, p: &Palette) -> El {
    text(label.into()).font(SMALL).color(p.muted)
}

fn pill(label: &str, color: Color, p: &Palette) -> El {
    row()
        .px(10.0)
        .py(3.0)
        .radius(10.0)
        .fill(p.surface2)
        .border(1.0, color)
        .child(text(label).font(SMALL).color(color))
}

fn field(
    key: &'static str,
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
        .w_full()
        .h(TOUCH)
        .px(12.0)
        .radius(RADIUS_BTN)
        .fill(p.surface2)
        .border(1.0, p.border)
}

fn empty(title: &str, body: &str, p: &Palette) -> El {
    card(p)
        .child(text(title).font(H2).color(p.fg))
        .child(text(body).font(BODY).color(p.muted))
}

pub fn view(s: &AppState, cx: &mut Cx<AppState>) -> El {
    let dark = s.dark_override.unwrap_or_else(|| cx.system_dark());
    let p = theme::palette(dark);
    let [top, right, bottom, left] = cx.safe_area();
    let keyboard = cx.keyboard_inset();
    let phone = cfg!(any(target_os = "android", target_os = "ios"));
    let wide = cx
        .window_layout_with("app-root", |r| r[2] >= WIDE_BREAKPOINT)
        .unwrap_or(!phone);

    let content = content(
        s,
        &p,
        wide,
        top,
        if wide { bottom.max(keyboard) } else { 0.0 },
    );

    if wide {
        row()
            .key("app-root")
            .w_full()
            .h_full()
            .fill(p.bg)
            .pl(left)
            .pr(right)
            .child(sidebar(s, &p, top, bottom))
            .child(content)
    } else {
        let mut r = col()
            .key("app-root")
            .w_full()
            .h_full()
            .fill(p.bg)
            .pl(left)
            .pr(right)
            .child(content);
        if keyboard > 0.0 {
            // the keyboard covers the bottom bar, so leave room for it instead
            r = r.pb(keyboard);
        } else {
            r = r.child(bottom_nav(s, &p, bottom));
        }
        r
    }
}

fn content(s: &AppState, p: &Palette, wide: bool, top: f32, bottom: f32) -> El {
    let title = match s.tab {
        Tab::AddServer => "Add Server",
        other => other.label(),
    };
    let subtitle = match (&s.source, s.tab) {
        (_, Tab::Devices | Tab::AddServer | Tab::Settings) => String::new(),
        (Some(source), _) => format!(
            "{} · {}",
            s.server_name_of(source),
            s.selected_node.as_deref().unwrap_or("no node")
        ),
        (None, _) => String::new(),
    };
    let busy = s.loading_nodes
        || s.loading.list
        || s.loading.du
        || s.loading.pressure
        || s.loading.cleanup;
    let head = row()
        .w_full()
        .gap(12.0)
        .items_center()
        .child(
            col()
                .gap(2.0)
                .child(text(title).font(H1).color(p.fg))
                .child(muted(subtitle, p)),
        )
        .child(el().grow(1.0))
        .child(if busy { muted("Loading…", p) } else { el() })
        .child(
            button("btn-refresh", "Refresh", Kind::Secondary, p)
                .on_press(|s: &mut AppState| s.refresh()),
        );

    let body = match s.tab {
        Tab::Devices => view_devices(s, p),
        Tab::AddServer => view_add_server(s, p),
        Tab::Browse => view_browse(s, p),
        Tab::Sizes => view_sizes(s, p),
        Tab::Pressure => view_pressure(s, p),
        Tab::Cleanup => view_cleanup(s, p),
        Tab::Settings => view_settings(s, p),
    };

    let scroller = col()
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .items_center()
        .scroll(ScrollSpec::default())
        .child(col().w_full().max_w(880.0).gap(12.0).child(body));

    let (msg, color) = match s.last_error.as_ref().or(s.config_error.as_ref()) {
        Some(e) => (e.as_str(), p.danger),
        None => (s.status_message.as_str(), p.muted),
    };
    let status = row().w_full().child(text(msg).font(SMALL).color(color));

    col()
        .grow(1.0)
        .min_w(0.0)
        .h_full()
        .gap(12.0)
        .pt(if wide { 16.0 + top } else { 12.0 + top })
        .px(16.0)
        .pb(12.0 + bottom)
        .child(head)
        .child(scroller)
        .child(status)
}

fn sidebar(s: &AppState, p: &Palette, top: f32, bottom: f32) -> El {
    let mut nav = col().w_full().gap(4.0);
    for tab in Tab::ALL {
        let active = s.tab.nav() == tab;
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
                .child(text("FileDeck").font(H1).color(p.fg).px(12.0))
                .child(section_label("Navigate", p).px(12.0))
                .child(nav),
        )
        .child(el().w(1.0).h_full().fill(p.border))
}

fn bottom_nav(s: &AppState, p: &Palette, bottom: f32) -> El {
    let mut bar = row().w_full().h(56.0);
    let share = 1.0 / Tab::ALL.len() as f32;
    for tab in Tab::ALL {
        let active = s.tab.nav() == tab;
        bar = bar.child(
            col()
                .key(tab.key())
                .role("tab")
                .label(tab.label())
                .w_frac(share)
                .h_full()
                .items_center()
                .justify_center()
                .gap(5.0)
                .motion(motion::SNAPPY)
                .on_press(move |s: &mut AppState| s.set_tab(tab))
                .child(el().w(24.0).h(3.0).radius(2.0).fill(if active {
                    p.accent
                } else {
                    Color::TRANSPARENT
                }))
                .child(text(tab.label()).font(NAV).color(if active {
                    p.accent_text
                } else {
                    p.muted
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

fn view_devices(s: &AppState, p: &Palette) -> El {
    let mut list = col().w_full().gap(12.0);
    list = list.child(section_label("This Device", p));
    list = list.child(view_this_device(s, p));
    list = list.child(section_label("Servers", p));
    if s.config.servers.is_empty() {
        list = list.child(
            empty(
                "Add a server",
                "FileDeck connects to FileDeck servers, as Syncthing connects to its peers. \
                 Add one to browse its files and disks.",
                p,
            )
            .key("card-add-server-empty")
            .child(
                button("btn-add-server", "Add Server", Kind::Primary, p)
                    .on_press(|s: &mut AppState| s.open_add_server()),
            ),
        );
        return list;
    }
    for server in &s.config.servers {
        list = list.child(view_server_card(s, p, server));
    }
    list.child(
        button("btn-add-server", "Add Server", Kind::Secondary, p)
            .on_press(|s: &mut AppState| s.open_add_server()),
    )
}

fn view_this_device(s: &AppState, p: &Palette) -> El {
    let control = local::control();
    let running = s.local_running();
    let (state_label, state_color) = match (control, running) {
        (Control::None, _) => ("Client only", p.muted),
        (_, true) => ("Running", p.ok),
        (_, false) => ("Stopped", p.muted),
    };
    let mut c = card(p)
        .key("card-this-device")
        .child(
            row()
                .w_full()
                .gap(8.0)
                .items_center()
                .child(
                    col()
                        .gap(2.0)
                        .child(text(&s.device.name).font(H2).color(p.fg))
                        .child(muted(format!("{} · local daemon", s.device.platform), p)),
                )
                .child(el().grow(1.0))
                .child(pill(state_label, state_color, p).key("pill-local-state")),
        )
        .child(muted(
            format!(
                "Shared folder: {}",
                local::short_path(&s.shared_path_in_use(), 48)
            ),
            p,
        ));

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
                        "input-shared-path",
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
                            button("btn-daemon-start", "Start", Kind::Primary, p)
                                .on_press(|s: &mut AppState| s.start_daemon()),
                        )
                        .child(
                            button("btn-daemon-stop", "Stop", Kind::Secondary, p)
                                .on_press(|s: &mut AppState| s.stop_daemon()),
                        )
                        .child(
                            button("btn-save-path", "Save folder", Kind::Secondary, p)
                                .on_press(|s: &mut AppState| s.save_shared_path()),
                        ),
                );
            if s.local_busy {
                c = c.child(muted("Working…", p));
            }
            if running {
                c = c.child(
                    button("btn-open-local", "Browse this device", Kind::Secondary, p)
                        .on_press(|s: &mut AppState| s.select_source(Source::Local)),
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
                button("btn-daemon-replace", replace_label, Kind::Primary, p)
                    .on_press(|s: &mut AppState| s.replace_legacy_daemon()),
            )
            .child(muted(
                "Grant FileDeck.app Full Disk Access in System Settings > Privacy & Security.",
                p,
            ));
    }
    for line in &s.daemon_message {
        c = c.child(text(line).font(SMALL).color(p.fg_soft));
    }
    c
}

fn view_server_card(s: &AppState, p: &Palette, server: &crate::config::ServerConfig) -> El {
    let active = s.source == Some(Source::Server(server.id.clone()));
    let (state, color) = match (active, &s.conn) {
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
        .key(format!("server-{}", server.id))
        .border(
            if active { 1.5 } else { 1.0 },
            if active { p.accent } else { p.border },
        )
        .child(
            row()
                .w_full()
                .gap(8.0)
                .items_center()
                .child(
                    col()
                        .gap(2.0)
                        .child(text(&server.name).font(H2).color(p.fg))
                        .child(muted(&server.address, p)),
                )
                .child(el().grow(1.0))
                .child(pill(state, color, p)),
        );
    if let (true, Conn::Failed(e)) = (active, &s.conn) {
        c = c.child(text(e).font(SMALL).color(p.danger));
    }
    c = c.child(
        row()
            .w_full()
            .gap(8.0)
            .child(
                button(
                    &format!("btn-open-{}", server.id),
                    if active { "Reconnect" } else { "Connect" },
                    Kind::Primary,
                    p,
                )
                .on_press(move |s: &mut AppState| s.select_server(&id)),
            )
            .child(
                button(
                    &format!("btn-remove-{}", server.id),
                    if confirming {
                        "Confirm remove"
                    } else {
                        "Remove"
                    },
                    Kind::Danger,
                    p,
                )
                .on_press(move |s: &mut AppState| s.remove_server(&id_remove)),
            ),
    );
    if active && s.conn == Conn::Connected {
        c = c.child(section_label("Nodes", p));
        if s.nodes.is_empty() {
            c = c.child(muted("This server has no nodes yet.", p));
        }
        for node in &s.nodes {
            let selected = s.selected_node.as_deref() == Some(node.name.as_str());
            let name = node.name.clone();
            let meta = format!(
                "{} | {} | {}",
                if node.online { "online" } else { "offline" },
                node.os.as_deref().unwrap_or("unknown"),
                node.version.as_deref().unwrap_or("-")
            );
            c = c.child(
                row()
                    .key(format!("node-{}", node.name))
                    .role("button")
                    .label(&node.name)
                    .w_full()
                    .min_h(TOUCH)
                    .px(12.0)
                    .py(8.0)
                    .radius(RADIUS_BTN)
                    .fill(if selected { p.accent_tint } else { p.surface2 })
                    .border(1.0, if selected { p.accent_line } else { p.border })
                    .on_press(move |s: &mut AppState| s.select_node(name.clone()))
                    .child(
                        col()
                            .gap(2.0)
                            .child(text(&node.name).font(BODY).color(p.fg))
                            .child(muted(meta, p)),
                    ),
            );
        }
    }
    c
}

// ---- Add Server ----------------------------------------------------------

fn view_add_server(s: &AppState, p: &Palette) -> El {
    let mut form = card(p)
        .key("form-add-server")
        .child(text("Connect to a FileDeck server").font(H2).color(p.fg))
        .child(muted("Server name", p))
        .child(
            field(
                "input-server-name",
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
                "input-server-address",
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
                "input-server-token",
                "Access token",
                "Optional",
                &s.server_token,
                p,
            )
            .secure()
            .on_edit(|s: &mut AppState| &mut s.server_token),
        );
    if let Some(e) = &s.form_error {
        form = form.child(text(e).font(SMALL).color(p.danger).key("form-error"));
    }
    form.child(
        row()
            .w_full()
            .gap(8.0)
            .child(
                button("btn-save-server", "Add Server", Kind::Primary, p)
                    .on_press(|s: &mut AppState| s.submit_server()),
            )
            .child(
                button("btn-cancel-server", "Cancel", Kind::Secondary, p)
                    .on_press(|s: &mut AppState| s.cancel_add_server()),
            ),
    )
}

// ---- data tabs -----------------------------------------------------------

fn need_node(s: &AppState, p: &Palette) -> Option<El> {
    if s.selected_node.is_some() {
        return None;
    }
    Some(
        empty(
            "No node selected",
            "Open Devices, connect to a server and pick a node.",
            p,
        )
        .child(
            button("btn-go-devices", "Go to Devices", Kind::Secondary, p)
                .on_press(|s: &mut AppState| s.set_tab(Tab::Devices)),
        ),
    )
}

fn row_card(p: &Palette) -> El {
    row()
        .w_full()
        .px(12.0)
        .py(10.0)
        .radius(RADIUS_BTN)
        .fill(p.surface)
        .border(1.0, p.border)
}

fn view_browse(s: &AppState, p: &Palette) -> El {
    if let Some(e) = need_node(s, p) {
        return e;
    }
    let mut list = col().w_full().gap(6.0).child(
        row()
            .w_full()
            .gap(8.0)
            .items_center()
            .child(
                button("btn-up", "Up", Kind::Secondary, p).on_press(|s: &mut AppState| s.go_up()),
            )
            .child(muted(format!("Path: {}", s.current_path), p)),
    );
    if s.entries.is_empty() {
        let note = if s.loading.list {
            "Loading…"
        } else {
            "Folder is empty"
        };
        return list.child(text(note).font(BODY).color(p.muted));
    }
    for entry in &s.entries {
        let path = entry.path.clone();
        let label = if entry.is_dir {
            format!("{}/", entry.name)
        } else {
            format!("{} ({})", entry.name, format_bytes(entry.size))
        };
        let mut item = row_card(p).key(format!("entry-{}", entry.path)).child(
            text(label)
                .font(BODY)
                .color(if entry.is_dir { p.accent_text } else { p.fg }),
        );
        if entry.is_dir {
            item = item
                .role("button")
                .on_press(move |s: &mut AppState| s.open_dir(path.clone()));
        }
        list = list.child(item);
    }
    list
}

fn view_sizes(s: &AppState, p: &Palette) -> El {
    if let Some(e) = need_node(s, p) {
        return e;
    }
    let max_bytes = s
        .du_entries
        .iter()
        .map(|d| d.disk_bytes.max(d.bytes))
        .max()
        .unwrap_or(1)
        .max(1);
    let mut list = col().w_full().gap(8.0);
    if s.du_entries.is_empty() {
        let note = if s.loading.du {
            "Loading…"
        } else {
            "No cached sizes"
        };
        return list.child(text(note).font(BODY).color(p.muted));
    }
    for item in &s.du_entries {
        let size = item.disk_bytes.max(item.bytes);
        let frac = ((size as f32) / (max_bytes as f32)).clamp(0.02, 1.0);
        let suffix = if item.stale { " (stale)" } else { "" };
        list = list.child(
            col()
                .key(format!("du-{}", item.path))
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
                        .child(text(&item.path).font(BODY).color(p.fg))
                        .child(el().grow(1.0))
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

fn view_pressure(s: &AppState, p: &Palette) -> El {
    if let Some(e) = need_node(s, p) {
        return e;
    }
    let mut list = col().w_full().gap(8.0);
    let Some(snap) = &s.pressure else {
        let note = if s.loading.pressure {
            "Loading…"
        } else {
            "No disk pressure data"
        };
        return list.child(text(note).font(BODY).color(p.muted));
    };
    list = list.child(muted(
        format!("Node {} | state: {}", snap.node, snap.state),
        p,
    ));
    for disk in &snap.disks {
        let line = format!(
            "{}: util {:.1}% | PSI10 {:.2}% | R {:.1} MB/s | W {:.1} MB/s",
            disk.name, disk.util, disk.psi_full_10, disk.read_mb_s, disk.write_mb_s
        );
        list = list.child(
            row_card(p)
                .key(format!("disk-{}", disk.name))
                .child(text(line).font(BODY).color(p.fg)),
        );
    }
    list
}

fn view_cleanup(s: &AppState, p: &Palette) -> El {
    if let Some(e) = need_node(s, p) {
        return e;
    }
    let mut list = col().w_full().gap(8.0).child(muted(
        "Nothing is deleted directly. Approved items move to FileDeck trash.",
        p,
    ));
    if s.cleanup.is_empty() && s.loading.cleanup {
        list = list.child(text("Loading…").font(BODY).color(p.muted));
    }
    for group in &s.cleanup {
        list = list.child(
            text(format!(
                "{} ({}) - {}",
                group.category,
                format_bytes(group.total_bytes),
                group.reason
            ))
            .font(BODY)
            .color(p.fg),
        );
        for item in &group.items {
            let checked = s.selected_cleanup.contains(&item.path);
            let path = item.path.clone();
            let mark = if checked { "[x]" } else { "[ ]" };
            list = list.child(
                row_card(p)
                    .key(format!("cleanup-{}", item.path))
                    .role("checkbox")
                    .fill(if checked { p.accent_tint } else { p.surface })
                    .border(1.0, if checked { p.accent_line } else { p.border })
                    .on_press(move |s: &mut AppState| s.toggle_cleanup_item(&path))
                    .child(
                        text(format!(
                            "{mark} {} ({})",
                            item.path,
                            format_bytes(item.bytes)
                        ))
                        .font(BODY)
                        .color(p.fg),
                    ),
            );
        }
    }
    list.child(
        el().key("btn-approve-trash")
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
                    .child(
                        text(format!(
                            "Move {} selected to trash",
                            s.selected_cleanup.len()
                        ))
                        .font(BODY)
                        .color(p.on_accent),
                    ),
            )
            .on_press(|s: &mut AppState| s.approve_selected_cleanup()),
    )
}

// ---- Settings ------------------------------------------------------------

fn view_settings(s: &AppState, p: &Palette) -> El {
    let dark = p.dark;
    let toggle = button(
        "btn-toggle-theme",
        if dark {
            "Switch to light"
        } else {
            "Switch to dark"
        },
        Kind::Secondary,
        p,
    )
    .on_press(move |s: &mut AppState| s.set_dark(!dark));
    let mut about = card(p)
        .child(text("About").font(H2).color(p.fg))
        .child(muted(format!("FileDeck {}", env!("CARGO_PKG_VERSION")), p));
    about = about.child(muted(
        match s.config_path() {
            Some(path) => format!("Settings file: {path}"),
            None => "Settings are kept in memory only on this device.".to_owned(),
        },
        p,
    ));
    col()
        .w_full()
        .gap(12.0)
        .child(
            card(p)
                .child(text("Appearance").font(H2).color(p.fg))
                .child(toggle),
        )
        .child(about)
}
