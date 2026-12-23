//! The body of the Storage view: the web `StorageSunburst` panel, drawn natively. It shows the
//! lede, the Size, Read and Write toggle, the node selector, the sunburst with its centre text,
//! the legend and the detail of the picked slice. The data is `GET /api/groups` of the hub.

use fd_client::format_bytes;
use rune::{El, ScrollSpec, canvas, col, el, row, text};

use crate::state::{AppState, StorageTab};
use crate::storage::{self, Level, MODES, Mode, Paint, Slice};
use crate::theme::{BODY, CELL, CELL_BOLD, Palette, RADIUS_BTN, SMALL};
use crate::ui::{Kind, Tcx, button, card, dot, line, para, pill, section_label};
use crate::views::{disk_state_color, disk_state_label};

const WHEEL: f32 = 300.0;

fn storage_tabs(c: &Tcx, p: &Palette) -> El {
    let s = c.s;
    let h = if c.phone { 44.0 } else { 36.0 };
    let mut r = row().key(c.k("storage-tabs")).w_full().gap(6.0);
    for (tab, id, label) in [
        (StorageTab::Map, "map", "Storage map"),
        (StorageTab::Disk, "disk", "Disk pressure"),
    ] {
        let on = s.storage.tab == tab;
        r = r.child(
            row()
                .key(c.k(&format!("storage-tab-{id}")))
                .role("tab")
                .label(label)
                .grow(1.0)
                .h(h)
                .items_center()
                .justify_center()
                .radius(RADIUS_BTN)
                .fill(if on { p.accent_tint } else { p.surface2 })
                .border(
                    1.0,
                    if on {
                        p.accent_line
                    } else {
                        rune::Color::TRANSPARENT
                    },
                )
                .on_press(move |s: &mut AppState| s.set_storage_tab(tab))
                .child(
                    text(label)
                        .font(CELL_BOLD)
                        .color(if on { p.accent_text } else { p.fg }),
                ),
        );
    }
    r
}

fn toggle(c: &Tcx, p: &Palette) -> El {
    let s = c.s;
    let h = if c.phone { 44.0 } else { 36.0 };
    let mut r = row().key(c.k("storage-modes")).w_full().gap(6.0);
    for mode in MODES {
        let on = s.storage.mode == mode;
        r = r.child(
            row()
                .key(c.k(&format!("storage-mode-{}", mode.label().to_lowercase())))
                .role("button")
                .label(mode.label())
                .grow(1.0)
                .h(h)
                .items_center()
                .justify_center()
                .radius(RADIUS_BTN)
                .fill(if on { p.accent_tint } else { p.surface2 })
                .border(
                    1.0,
                    if on {
                        p.accent_line
                    } else {
                        rune::Color::TRANSPARENT
                    },
                )
                .on_press(move |s: &mut AppState| s.set_storage_mode(mode))
                .child(text(mode.label()).font(CELL_BOLD).color(if on {
                    p.accent_text
                } else {
                    p.fg
                })),
        );
    }
    r
}

fn node_selector(c: &Tcx, p: &Palette) -> El {
    let s = c.s;
    let mut names: Vec<String> = s
        .storage_server()
        .and_then(|id| s.servers_live.get(&id))
        .map(|l| l.nodes.iter().map(|n| n.name.clone()).collect())
        .unwrap_or_default();
    if let Some(n) = &s.storage.node
        && !names.contains(n)
    {
        names.push(n.clone());
    }
    let chip_h = if c.phone { 44.0 } else { 30.0 };
    let chip = |key: String, label: String, node: Option<String>| {
        let on = s.storage.node == node;
        row()
            .key(key)
            .role("button")
            .label(label.clone())
            .h(chip_h)
            .px(10.0)
            .items_center()
            .radius(RADIUS_BTN)
            .fill(if on { p.accent_tint } else { p.surface2 })
            .on_press(move |s: &mut AppState| s.set_storage_node(node.clone()))
            .child(line(label, CELL, if on { p.accent_text } else { p.fg }))
    };
    let mut r = row().key(c.k("storage-node")).w_full().gap(6.0).wrap();
    r = r.child(para("Node", CELL, p.muted));
    r = r.child(chip(c.k("storage-node-all"), "All nodes".to_owned(), None));
    for n in names {
        r = r.child(chip(c.k(&format!("storage-node-{n}")), n.clone(), Some(n)));
    }
    r
}

fn swatch(paint: &Paint, tone: f32, p: &Palette, dark: bool) -> El {
    let b = el().w(10.0).h(10.0).radius(2.0);
    match paint {
        Paint::Tone(_) => b.fill(rune::Color { a: tone, ..p.fg }),
        Paint::Fill(hex) => b.fill(storage::color_of(hex, 1.0)),
        Paint::Hatch => b
            .fill(storage::color_of(storage::NEUTRAL[usize::from(dark)], 0.25))
            .border(
                1.0,
                storage::color_of(storage::NEUTRAL[usize::from(dark)], 0.8),
            ),
        Paint::Stripes => b.fill(storage::color_of(storage::NEUTRAL[usize::from(dark)], 0.45)),
    }
}

fn detail(c: &Tcx, slice: &Slice, p: &Palette) -> El {
    let mut card = col()
        .key(c.k("storage-detail"))
        .w_full()
        .gap(4.0)
        .px(12.0)
        .py(10.0)
        .radius(RADIUS_BTN)
        .fill(p.surface2)
        .child(text(slice.description.clone()).font(CELL_BOLD).color(p.fg))
        .child(para(format_bytes(slice.bytes), CELL, p.fg));
    if let Some(d) = &slice.drive {
        if !d.mounts.is_empty() {
            card = card.child(para(
                format!("Mounted at {}", d.mounts.join(", ")),
                SMALL,
                p.muted,
            ));
        }
        card = card.child(
            para(used_line(d.used_bytes, d.capacity_bytes), SMALL, p.muted)
                .key(c.k("storage-used")),
        );
    }
    if let Some(g) = &slice.group {
        for path in &g.paths {
            card = card.child(para(path.clone(), SMALL, p.muted));
        }
    }
    card
}

/// "346.6 GiB used of 460.4 GiB", the line of the web detail card.
pub(crate) fn used_line(used: Option<u64>, capacity: Option<u64>) -> String {
    match (used, capacity) {
        (Some(u), Some(c)) => format!("{} used of {}", format_bytes(u), format_bytes(c)),
        _ => "Filesystem capacity unavailable".to_owned(),
    }
}

/// The text of the centre of the wheel: what is picked, else the whole (web `centre*`).
pub(crate) fn centre(total: u64, shown: Option<&Slice>) -> (String, String, String) {
    match shown {
        None => (
            "Storage".to_owned(),
            format_bytes(total),
            "allocated".to_owned(),
        ),
        Some(s) => {
            let share = storage::percent(if total == 0 {
                0.0
            } else {
                s.bytes as f64 / total as f64
            });
            let sub = if s.level == Level::Node {
                format!("{share} of storage")
            } else {
                format!("{} · {share}", s.node)
            };
            (s.label.clone(), format_bytes(s.bytes), sub)
        }
    }
}

fn fleet_disk_pressure(c: &Tcx, p: &Palette, result: &fd_client::groups::GroupsResult) -> El {
    let mut list = col().key(c.k("storage-disk-pressure")).w_full().gap(8.0);
    let mut any = false;
    for node in &result.nodes {
        for drive in &node.drives {
            any = true;
            let (pct, state_raw) = match (drive.used_bytes, drive.capacity_bytes) {
                (Some(used), Some(cap)) if cap > 0 => {
                    let ratio = used as f64 / cap as f64;
                    let raw = if ratio >= 0.90 {
                        Some("critical")
                    } else if ratio >= 0.80 {
                        Some("high")
                    } else {
                        Some("ok")
                    };
                    (Some(ratio * 100.0), raw)
                }
                _ => (None, Some("no_history")),
            };
            let label = disk_state_label(state_raw);
            let color = disk_state_color(state_raw, p);
            let title = if drive.mounts.is_empty() {
                format!("{} · {}", node.node, drive.label())
            } else {
                format!("{} · {}", node.node, drive.mounts.join(", "))
            };
            list = list.child(
                card(p)
                    .child(
                        row()
                            .w_full()
                            .min_w(0.0)
                            .gap(8.0)
                            .items_center()
                            .child(para(title, CELL_BOLD, p.fg).grow(1.0).shrink())
                            .child(pill(label, color, p)),
                    )
                    .child(para(
                        match pct {
                            Some(pct) => format!(
                                "{:.0}% used · {}",
                                pct,
                                used_line(drive.used_bytes, drive.capacity_bytes)
                            ),
                            None => used_line(drive.used_bytes, drive.capacity_bytes),
                        },
                        SMALL,
                        p.muted,
                    )),
            );
        }
    }
    if !any {
        list = list.child(para(
            "No fleet disk pressure data reported for this view.",
            BODY,
            p.muted,
        ));
    }
    list
}

fn storage_node_health(c: &Tcx, p: &Palette) -> Option<El> {
    let s = c.s;
    let id = s.storage_server()?;
    let live = s.servers_live.get(&id)?;
    let nodes: Vec<_> = live
        .nodes
        .iter()
        .filter(|n| s.storage.node.as_deref().is_none_or(|want| want == n.name))
        .collect();
    if nodes.is_empty() {
        return None;
    }
    let mut section = col()
        .key(c.k("storage-node-health"))
        .w_full()
        .gap(8.0)
        .child(section_label("Node health", p));
    for n in nodes {
        let state = if n.online { "online" } else { "offline" };
        let detail = [n.os.as_deref(), n.version.as_deref()]
            .into_iter()
            .flatten()
            .collect::<Vec<_>>()
            .join(" · ");
        section = section.child(
            card(p).child(
                row()
                    .w_full()
                    .min_w(0.0)
                    .gap(8.0)
                    .items_center()
                    .child(dot(if n.online { p.ok } else { p.danger }))
                    .child(para(&n.name, CELL_BOLD, p.fg).grow(1.0).shrink())
                    .child(para(
                        if detail.is_empty() {
                            state.to_owned()
                        } else {
                            format!("{state} · {detail}")
                        },
                        SMALL,
                        p.muted,
                    )),
            ),
        );
    }
    Some(section)
}

pub(crate) fn storage_body(c: &Tcx, p: &Palette) -> El {
    let s = c.s;
    let dark = p.dark;
    let mut body = col().key(c.k("view-storage")).w_full().gap(12.0);
    body = body.child(storage_tabs(c, p));
    body = body.child(para(
        format!(
            "Storage, read and write pressure{}. Your account sees only the nodes and folders it may open.",
            s.storage.node.as_ref().map(|n| format!(" on {n}")).unwrap_or_default()
        ),
        BODY,
        p.muted,
    ));
    if s.storage_server().is_none() {
        return body.child(para(
            "Add a server to see the storage of its nodes. This device alone has no grouped storage data.",
            BODY,
            p.muted,
        ))
        .child(
            button(&c.k("btn-storage-add"), "Add Server", Kind::Primary, p)
                .on_press(|s: &mut AppState| s.open_add_server()),
        );
    }
    if s.storage.tab == StorageTab::Map {
        body = body.child(toggle(c, p));
    }
    body = body.child(node_selector(c, p));
    if s.storage.loading && s.storage.result.is_none() {
        body = body.child(para("Loading storage data…", BODY, p.muted));
    }
    if let Some(e) = &s.storage.error {
        body = body.child(para(e.clone(), BODY, p.muted).key(c.k("storage-message")));
    }
    let Some(result) = &s.storage.result else {
        if let Some(health) = storage_node_health(c, p) {
            body = body.child(health);
        }
        return body;
    };
    if !result.unavailable.is_empty() {
        body = body.child(para(
            format!("Unavailable nodes: {}", result.unavailable.join(", ")),
            CELL,
            p.muted,
        ));
    }
    if s.storage.tab == StorageTab::Disk {
        body = body.child(fleet_disk_pressure(c, p, result));
        if let Some(health) = storage_node_health(c, p) {
            body = body.child(health);
        }
        return body;
    }
    let (total, slices) = storage::slices(&result.nodes);
    let marked: Vec<&Slice> = slices.iter().filter(|x| x.bytes > 0).collect();
    if marked.is_empty() {
        return body.child(para(
            "No allocated bytes to chart. No node reported a filesystem for this view.",
            BODY,
            p.muted,
        ));
    }
    let mode: Mode = s.storage.mode;
    let selected = s.storage.selected.as_deref();
    let shown = selected.and_then(|id| slices.iter().find(|x| x.id == id));
    let focus = shown.or_else(|| slices.iter().find(|x| x.level == Level::Drive));
    let page = p.surface;
    let fg = p.fg;
    let sel_id = s.storage.selected.clone();
    let wheel = canvas(storage::wheel(
        &slices,
        mode,
        dark,
        fg,
        page,
        &|x| !related_of(&sel_id, &slices, x),
        WHEEL,
    ))
    .key(c.k("storage-wheel"))
    .w(WHEEL)
    .h(WHEEL);
    let (label, value, sub) = centre(total, shown);
    let centre_el = col()
        .w(WHEEL)
        .h(WHEEL)
        .items_center()
        .justify_center()
        .pin(Some(0.0), Some(0.0), None, None)
        .child(text(label).font(CELL).color(p.muted))
        .child(text(value).font(crate::theme::H2).color(p.fg))
        .child(text(sub).font(SMALL).color(p.muted));
    body = body.child(
        row().w_full().justify_center().child(
            col()
                .key(c.k("storage-sunburst"))
                .w(WHEEL)
                .h(WHEEL)
                .child(wheel)
                .child(centre_el.key(c.k("storage-centre"))),
        ),
    );
    // the legend: one row for each slice with bytes, as the web `storage-key`
    let maximums = storage::ring_maximums(&marked, mode);
    let mut legend = col().key(c.k("storage-legend")).w_full().gap(2.0);
    for x in &marked {
        let paint = storage::paint(x, mode, &maximums, dark);
        let indent = match x.level {
            Level::Node => 0.0,
            Level::Drive => 12.0,
            Level::Group => 24.0,
        };
        let id = x.id.clone();
        let share = storage::percent(if total == 0 {
            0.0
        } else {
            x.bytes as f64 / total as f64
        });
        legend = legend.child(
            row()
                .key(c.k(&format!("legend-{}", x.id)))
                .role("button")
                .label(x.description.clone())
                .w_full()
                .min_h(if c.phone { 44.0 } else { 28.0 })
                .pl(indent)
                .gap(8.0)
                .items_center()
                .on_press(move |s: &mut AppState| s.storage.selected = Some(id.clone()))
                .child(swatch(
                    &paint,
                    storage::node_tone(x.node_index, dark),
                    p,
                    dark,
                ))
                .child(line(x.label.clone(), CELL, p.fg).grow(1.0).shrink())
                .child(line(format_bytes(x.bytes), CELL, p.fg))
                .child(line(share, CELL, p.muted)),
        );
    }
    body = body.child(legend);
    if let Some(f) = focus {
        body = body.child(detail(c, f, p));
    }
    if let Some(health) = storage_node_health(c, p) {
        body = body.child(health);
    }
    body
}

fn related_of(sel: &Option<String>, all: &[Slice], x: &Slice) -> bool {
    let Some(id) = sel else { return true };
    let Some(sh) = all.iter().find(|y| &y.id == id) else {
        return true;
    };
    let drive_of = |y: &Slice| {
        if y.level == Level::Drive {
            Some(y.id.clone())
        } else {
            y.parent.clone()
        }
    };
    x.node == sh.node
        && (x.level == Level::Node || sh.level == Level::Node || drive_of(x) == drive_of(sh))
}

/// The Storage tab page: the body in a scroller, like every tab.
pub(crate) fn storage_scroll(c: &Tcx, p: &Palette) -> El {
    col()
        .key(c.k("tab-body"))
        .grow(1.0)
        .min_w(0.0)
        .min_h(0.0)
        .w_full()
        .instant_changes()
        .child(
            col()
                .w_full()
                .grow(1.0)
                .min_h(0.0)
                .items_center()
                .px(16.0)
                .py(12.0)
                .scroll(ScrollSpec::default())
                .child(col().w_full().max_w(880.0).child(storage_body(c, p))),
        )
}

/// The text for a failed `/api/groups` call, with the rules of the web `fetchStorage`.
pub(crate) fn groups_failure_text(e: &fd_client::ClientError) -> String {
    use fd_client::ClientError;
    match e {
        ClientError::Status { status: 403, .. } => {
            "Your account may not read storage totals on this hub.".to_owned()
        }
        // an older hub: no route, or a page that is not JSON (even with an auth token)
        ClientError::Status { status: 404, .. }
        | ClientError::Json(_)
        | ClientError::AuthenticatedDecode => {
            "This hub does not provide grouped storage data yet.".to_owned()
        }
        _ => "This hub could not provide grouped storage data.".to_owned(),
    }
}
