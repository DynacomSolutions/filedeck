//! The view of each tab kind: the ledger file table, sizes, disks, cleanup, the server list,
//! the Add Server form and Settings. [`crate::ui`] draws the chrome around them.

use fd_client::{DiskHistory, FsEntry, MountInfo, format_bytes};
use rune::{Align, El, ScrollSpec, col, edit_access, el, row, text};

use crate::config::SidePanelPosition;
use crate::format::fmt_date;
use crate::icons::{self, glyph};
use crate::mobile::StorageAccess;
use crate::side_panel::{MIN_WIDE_PANEL_WIDTH, narrow_side_panel, pane, pane_separator};
use crate::state::{
    AppState, AuthStatus, Conn, Pane, SettingsSection, SharingState, SortKey, Source, Tab,
};
use crate::theme;
use crate::theme::{
    BODY, CELL, CELL_BOLD, COLUMN, H2, Palette, RADIUS_BTN, ROW_H, SMALL, TABLE_HEAD_H, TOUCH,
};
use crate::ui::{
    Kind, Tcx, act, badge, button, card, dot, empty_with, field, icon_button, line, muted, para,
    pill, section_label, switch_row, version,
};

/// The view of one tab, below the header of its panel.
pub(crate) fn tab_body(c: &Tcx, kind: Tab, p: &Palette) -> El {
    let inner = match kind {
        Tab::Browse => return browse(c, p),
        Tab::Devices => match &c.v.share_panel {
            Some(panel) => share_panel(c, p, panel),
            None => devices(c, p),
        },
        Tab::AddServer => add_server(c, p),
        Tab::Storage => return crate::storage_view::storage_scroll(c, p),
        Tab::Sizes => with_storage_banner(c, p, sizes(c, p)),
        Tab::Pressure => pressure(c, p),
        Tab::Cleanup => with_storage_banner(c, p, cleanup(c, p)),
        Tab::Jobs => jobs_view(c, p),
        Tab::Nodes => nodes_view(c, p),
        Tab::Events => events_view(c, p),
        Tab::Settings => settings(c, p),
    };
    let scroll_key = if kind == Tab::Devices && c.v.share_panel.is_some() {
        c.k("tab-scroll-share-panel")
    } else {
        c.k(&format!("tab-scroll-{kind:?}"))
    };
    let scroller = col()
        .key(scroll_key)
        .w_full()
        .grow(1.0)
        .min_h(0.0)
        .items_center()
        .px(if c.phone { 12.0 } else { 16.0 })
        .py(12.0)
        .scroll(ScrollSpec::default())
        .child(col().w_full().max_w(880.0).gap(12.0).child(inner));
    // a page change lands whole: the old page never fades over the new one
    col()
        .key(c.k("tab-body"))
        .grow(1.0)
        .min_w(0.0)
        .min_h(0.0)
        .w_full()
        .instant_changes()
        .child(scroller)
}

// ---- The banner for the missing "All files access" ----------------------------

/// The text of the banner for a phone that has not allowed "All files access".
pub const STORAGE_BANNER: &str =
    "FileDeck cannot read all of your files yet. Allow access to all files to see every folder.";
/// The label of the button that opens the Android page for "All files access".
pub const ALLOW_ALL_FILES: &str = "Allow access to all files";
/// What the sizes say when Android has not let the app read the storage.
pub const SIZES_DENIED: &str =
    "Android has not let FileDeck read your files yet, so there is nothing to count.";
/// The note under the sizes when Android keeps some folders private or the scan stopped early.
pub const PARTIAL_SIZES: &str =
    "Some sizes are partial. Android keeps some folders private, and a long scan can stop early.";
/// What a protected folder says when the permission is already granted.
pub const PROTECTED_FOLDER: &str = "Android protects this system folder";

/// A compact note at the top of a local view when Android has not granted "All files access".
/// It never blocks the view below it.
fn storage_banner(c: &Tcx, p: &Palette) -> Option<El> {
    if !c.s.storage_banner() || c.v.source != Some(Source::Local) {
        return None;
    }
    Some(
        col()
            .key(c.k("banner-storage-access"))
            .w_full()
            .gap(6.0)
            .padding(10.0)
            .radius(RADIUS_BTN)
            .fill(p.surface2)
            .border(1.0, p.border)
            .child(para(STORAGE_BANNER, SMALL, p.fg))
            .child(
                row()
                    .w_full()
                    .min_w(0.0)
                    .gap(8.0)
                    .wrap()
                    .child(
                        button(
                            &c.k("btn-grant-storage-access"),
                            ALLOW_ALL_FILES,
                            Kind::Primary,
                            p,
                        )
                        .on_press(act(c.tid, |s: &mut AppState| s.grant_storage_access())),
                    )
                    .child(
                        icon_button(
                            &c.k("btn-banner-app-storage"),
                            "Open app storage",
                            Some(&icons::FOLDER),
                            Kind::Secondary,
                            p,
                        )
                        .on_press(act(c.tid, |s: &mut AppState| s.open_app_storage())),
                    ),
            ),
    )
}

/// `body` under the storage banner, when the banner shows.
fn with_storage_banner(c: &Tcx, p: &Palette, body: El) -> El {
    match storage_banner(c, p) {
        Some(b) => col().w_full().gap(12.0).child(b).child(body),
        None => body,
    }
}

// ---- Browse: the ledger file table ---------------------------------------------

/// One column title of the table head. A press sorts by that column.
fn head_cell(c: &Tcx, p: &Palette, label: &str, key: SortKey) -> El {
    let v = c.v;
    let tid = c.tid;
    let on = v.sort == key;
    let mut r = row()
        .key(c.k(&format!("sort-{}", label.to_lowercase())))
        .role("button")
        .label(format!("Sort by {}", label.to_lowercase()))
        .h(TABLE_HEAD_H)
        .gap(4.0)
        .items_center()
        .on_press(act(tid, move |s: &mut AppState| s.sort_by(key)))
        .child(
            text(label)
                .font(COLUMN)
                .color(if on { p.fg } else { p.muted }),
        );
    if on {
        r = r.child(glyph(
            if v.sort_desc {
                &icons::CHEVRON_DOWN
            } else {
                &icons::CHEVRON_UP
            },
            12.0,
            p.fg,
        ));
    }
    r
}

/// The column header on the `--band` colour: darker than the toolbar above and the rows below.
fn table_head(c: &Tcx, p: &Palette, compact: bool) -> El {
    let phone = c.phone;
    let mut head = row()
        .w_full()
        .h(TABLE_HEAD_H)
        .px(14.0)
        .gap(10.0)
        .items_center()
        .fill(p.band)
        .child(el().w(if phone { 20.0 } else { 16.0 }))
        .child(head_cell(c, p, "NAME", SortKey::Name).grow(1.0));
    if !compact {
        head = head
            .child(head_cell(c, p, "SIZE", SortKey::Size).w(90.0).justify_end())
            .child(head_cell(c, p, "MODIFIED", SortKey::Modified).w(140.0));
    }
    head
}

/// The row that goes up one folder. It shows inside every folder except the top.
fn parent_row(c: &Tcx, p: &Palette) -> El {
    let tid = c.tid;
    let phone = c.phone;
    col()
        .key(c.k("entry-up"))
        .role("button")
        .label("Up one folder")
        .w_full()
        .min_w(0.0)
        .on_press(act(tid, |s: &mut AppState| s.go_up()))
        .child(
            row()
                .w_full()
                .h(if phone { TOUCH } else { ROW_H })
                .px(14.0)
                .gap(10.0)
                .items_center()
                .hover_fill(p.surface2)
                .child(glyph(&icons::UP, if phone { 20.0 } else { 16.0 }, p.muted))
                .child(text("..").font(CELL_BOLD).color(p.muted)),
        )
        .child(el().w_full().h(1.0).fill(p.border))
}

/// True when another open Browse panel does not hold an entry of this name. Compare shows it.
fn only_here(c: &Tcx, name: &str) -> bool {
    if !c.s.compare {
        return false;
    }
    let mut others =
        c.s.ws
            .panels
            .iter()
            .filter_map(|panel| panel.active_tab())
            .filter(|t| t.kind == Tab::Browse && t.id != c.tid)
            .peekable();
    others.peek().is_some()
        && others.all(|t| !c.s.view_of(t.id).entries.iter().any(|e| e.name == name))
}

fn entry_row(c: &Tcx, p: &Palette, e: &FsEntry, compact: bool) -> El {
    let selected = c.v.selected_entry.as_deref() == Some(e.path.as_str());
    let (tid, path, is_dir, phone) = (c.tid, e.path.clone(), e.is_dir, c.phone);
    let size = e
        .display_size()
        .map_or_else(|| "–".to_owned(), format_bytes);
    let age = e
        .size_scanned_at
        .map(|at| format!("As of {}", fmt_date(at)));
    let label = age.as_ref().map_or_else(
        || e.name.clone(),
        |age| format!("{}, {size}, {age}", e.name),
    );
    let mark = glyph(
        if e.is_dir {
            &icons::FOLDER
        } else {
            &icons::FILE
        },
        if phone { 20.0 } else { 16.0 },
        p.fg,
    );
    let fill = if selected {
        p.accent_tint
    } else if only_here(c, &e.name) {
        theme::rgba(0x4f, 0x8c, 0xff, 0.07)
    } else {
        rune::Color::TRANSPARENT
    };
    let wrap_name = compact && c.s.compare;
    let mut line_row = row()
        .w_full()
        .min_w(0.0)
        .px(14.0)
        .gap(10.0)
        .items_center()
        .fill(fill)
        .hover_fill(if selected { p.accent_tint } else { p.surface2 })
        .child(mark);
    line_row = if wrap_name {
        line_row.min_h(if phone { TOUCH } else { ROW_H }).py(6.0)
    } else {
        line_row.h(if phone { TOUCH } else { ROW_H })
    };
    if compact {
        let name_el = if wrap_name {
            para(&e.name, CELL_BOLD, p.fg)
        } else {
            line(&e.name, CELL_BOLD, p.fg)
        };
        line_row = line_row.child(
            col()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .gap(1.0)
                .child(name_el)
                .child(line(
                    if e.display_size().is_none() {
                        fmt_date(e.mtime_ms)
                    } else {
                        format!("{size} · {}", fmt_date(e.mtime_ms))
                    },
                    SMALL,
                    p.muted,
                )),
        );
    } else {
        line_row = line_row
            .child(line(&e.name, CELL_BOLD, p.fg).grow(1.0))
            .child(
                text(size)
                    .font(CELL)
                    .color(p.muted)
                    .w(90.0)
                    .align(Align::End),
            )
            .child(
                row()
                    .w(140.0)
                    .child(text(fmt_date(e.mtime_ms)).font(CELL).color(p.muted)),
            );
    }
    let row = col()
        .key(c.k(&format!("entry-{}", e.path)))
        .role("button")
        .label(&label)
        .w_full()
        .min_w(0.0)
        .on_press(act(tid, move |s: &mut AppState| {
            s.press_entry(&path, is_dir, phone)
        }))
        .child(line_row)
        .child(el().w_full().h(1.0).fill(p.border));
    if let Some(age) = age {
        row.help(age)
    } else {
        row
    }
}

/// Why a folder shows nothing: the system's reason, and on Android how to allow access.
fn list_failure(c: &Tcx, p: &Palette) -> Option<El> {
    let v = c.v;
    let why = v.list_error.as_ref()?;
    let denied = crate::local_fs::is_storage_denied(why);
    if denied && c.s.storage_access == StorageAccess::Granted {
        // the permission is on: this folder is closed by Android itself
        return Some(
            col()
                .w_full()
                .padding(16.0)
                .child(para(PROTECTED_FOLDER, BODY, p.muted).key(c.k("note-protected-folder"))),
        );
    }
    let mut note = col()
        .w_full()
        .gap(6.0)
        .padding(16.0)
        .child(para(why, BODY, p.danger));
    if denied && c.s.storage_banner() {
        // the banner above already has the buttons
    } else if denied {
        note = note.child(
            icon_button(
                &c.k("btn-app-storage"),
                "Open app storage",
                Some(&icons::FOLDER),
                Kind::Secondary,
                p,
            )
            .on_press(act(c.tid, |s: &mut AppState| s.open_app_storage())),
        );
    } else if let Some(Source::Server(sid)) = &v.source
        && c.s.server_needs_sign_in(sid)
    {
        let sid = sid.clone();
        note = note.child(
            button(&c.k("btn-list-signin"), "Sign in", Kind::Primary, p)
                .on_press(act(c.tid, move |s: &mut AppState| s.open_sign_in(&sid))),
        );
    } else if cfg!(target_os = "android") && v.source == Some(Source::Local) {
        note = note.child(muted(
            "If Android blocked this folder, open Settings > Apps > FileDeck > Permissions \
             and allow access to files and media.",
            p,
        ));
    }
    Some(note)
}

fn browse(c: &Tcx, p: &Palette) -> El {
    let v = c.v;
    let panel = c.s.ws.panel_of(c.tid).unwrap_or(c.s.ws.focus);
    let width = crate::panelbar::panel_width(c.s, panel).unwrap_or(MIN_WIDE_PANEL_WIDTH);
    let narrow = narrow_side_panel(width);
    let position = v.side_panel.position.effective(narrow);
    let horizontal = matches!(position, SidePanelPosition::Left | SidePanelPosition::Right);
    let size = v.side_panel.size_for(narrow);
    let open = v.visible_pane() != Pane::None;
    let compact =
        c.phone || (open && horizontal && width * (1.0 - f32::from(size) / 1000.0) < 400.0);

    let body = col()
        .key(c.k("tab-body"))
        .grow(1.0)
        .min_w(0.0)
        .min_h(0.0)
        .w_full()
        .instant_changes();
    if crate::side_panel::replaces_list(c) {
        return body.child(pane(c, p, panel, position, width, true));
    }

    let (shown_indices, shown_version) = v.shown_entry_indices();
    let mut list = col().w_full();
    if !c.s.view_at_top(v) {
        list = list.child(parent_row(c, p));
    }
    if let Some(note) = list_failure(c, p) {
        list = list.child(note);
    } else if shown_indices.is_empty() {
        let note = if v.loading.list || v.loading_nodes {
            "Loading…"
        } else if v.entries.is_empty() {
            "Empty folder."
        } else if !v.show_hidden
            && v.filter.text.trim().is_empty()
            && v.entries.iter().all(|e| e.name.starts_with('.'))
        {
            "No visible items. Hidden files are off."
        } else {
            "No name matches the filter"
        };
        list = list.child(row().padding(16.0).child(para(note, BODY, p.muted)));
    } else {
        let tid = c.tid;
        let phone = c.phone;
        let sfx = c.sfx.clone();
        let sfx_key = sfx.clone();
        let palette = *p;
        let row_h = (if phone { TOUCH } else { ROW_H }) + 1.0;
        let indices_key = std::rc::Rc::clone(&shown_indices);
        let indices_build = std::rc::Rc::clone(&shown_indices);
        let rows = col()
            .key(c.k("entries-list"))
            .w_full()
            .growth(rune::GrowthSpec::default())
            .virtual_rows_version(shown_version)
            .virtual_rows(
                shown_indices.len(),
                row_h,
                move |s: &AppState, i: usize| {
                    let v = s.view_of(tid);
                    let Some(&idx) = indices_key.get(i) else {
                        return std::borrow::Cow::Borrowed("");
                    };
                    let Some(e) = v.entries.get(idx) else {
                        return std::borrow::Cow::Borrowed("");
                    };
                    std::borrow::Cow::Owned(format!("entry-{}{sfx_key}", e.path))
                },
                move |s: &AppState, i: usize| {
                    let v = s.view_of(tid);
                    let Some(&idx) = indices_build.get(i) else {
                        return el();
                    };
                    let Some(e) = v.entries.get(idx) else {
                        return el();
                    };
                    let tcx = Tcx {
                        s,
                        v,
                        tid,
                        sfx: sfx.clone(),
                        phone,
                    };
                    entry_row(&tcx, &palette, e, compact)
                },
            );
        list = list.child(rows);
    }
    let mut listing = col().key(c.k("pane-list")).min_w(0.0).min_h(0.0);
    if let Some(b) = storage_banner(c, p) {
        listing = listing.child(el().w_full().padding(8.0).child(b));
    }
    listing = listing.child(table_head(c, p, compact)).child(
        col()
            .key(c.k("table-scroll"))
            .w_full()
            .grow(1.0)
            .min_h(0.0)
            .scroll(ScrollSpec::default())
            .child(list),
    );
    let split = if open && horizontal { row() } else { col() }
        .key(c.k("pane-split"))
        .w_full()
        .grow(1.0)
        .min_w(0.0)
        .min_h(0.0);
    if !open {
        return body.child(split.child(listing.grow(1.0)));
    }
    let first = matches!(position, SidePanelPosition::Left | SidePanelPosition::Top);
    let fraction = f32::from(size) / 1000.0;
    let pane_width = if horizontal { width * fraction } else { width };
    let card = pane(c, p, panel, position, pane_width, false).grow(fraction);
    let listing = listing.grow(1.0 - fraction);
    let handle = pane_separator(c, p, narrow, horizontal, first);
    body.child(if first {
        split.child(card).child(handle).child(listing)
    } else {
        split.child(listing).child(handle).child(card)
    })
}

// ---- Devices -------------------------------------------------------------------

fn share_panel(c: &Tcx, p: &Palette, panel: &Result<crate::share_qr::SharePanel, String>) -> El {
    let mut content =
        card(p)
            .key(c.k("share-panel"))
            .max_w(520.0)
            .child(para("Invite a device", H2, p.fg));
    match panel {
        Ok(panel) => {
            let details = format!("{}\n{}", panel.link.name(), panel.link.url());
            content = content
                .child(para(panel.link.name(), BODY, p.fg))
                .child(para(panel.link.url(), SMALL, p.muted))
                .child(
                    el().key(c.k("share-qr"))
                        .role("img")
                        .label("FileDeck connection QR code")
                        .w_full()
                        .max_w(panel.size)
                        .aspect_ratio(1.0)
                        .pixels(&panel.pixels)
                        .image_filter(rune::ImageFilter::Nearest),
                )
                .child(muted(
                    "Scan this code from Add by QR on another install.",
                    p,
                ))
                .child(
                    button(&c.k("btn-copy-share"), "Copy details", Kind::Primary, p).on_press_tx(
                        move |s: &mut AppState, tx| s.copy_share_details(details.clone(), tx),
                    ),
                );
        }
        Err(error) => content = content.child(para(error, BODY, p.danger)),
    }
    content.child(
        button(&c.k("btn-close-share"), "Done", Kind::Secondary, p)
            .on_press(act(c.tid, AppState::close_share_panel)),
    )
}

fn share_button(c: &Tcx, p: &Palette, server: &str, node: Option<&str>) -> El {
    let key = c.k(&format!("share-link-{server}-{}", node.unwrap_or_default()));
    let server = server.to_owned();
    let node = node.map(str::to_owned);
    button(&key, "Invite a device", Kind::Secondary, p).on_press(act(c.tid, move |s| {
        s.open_share_panel(&server, node.as_deref())
    }))
}

fn devices(c: &Tcx, p: &Palette) -> El {
    let s = c.s;
    let mut list = col().w_full().gap(12.0);
    list = list.child(section_label("This Device", p));
    list = list.child(this_device(c, p));
    list = list.child(section_label("Servers", p));
    if s.config.servers.is_empty() {
        return list.child(
            empty_with(
                &icons::SERVER,
                "Add a server",
                "FileDeck connects to FileDeck servers, as Syncthing connects to its peers. \
                 Add one to browse its files and disks. This device stays browsable without one.",
                p,
            )
            .key(c.k("card-add-server-empty"))
            .child(
                icon_button(
                    &c.k("btn-add-server"),
                    "Add Server",
                    Some(&icons::PLUS),
                    Kind::Primary,
                    p,
                )
                .on_press(act(c.tid, |s: &mut AppState| s.open_add_server())),
            ),
        );
    }
    for server in &s.config.servers {
        list = list.child(server_card(c, p, server));
    }
    list.child(
        icon_button(
            &c.k("btn-add-server"),
            "Add Server",
            Some(&icons::PLUS),
            Kind::Secondary,
            p,
        )
        .on_press(act(c.tid, |s: &mut AppState| s.open_add_server())),
    )
}

/// A phone icon for the mobile platforms, a laptop for the rest.
fn device_icon(platform: &str) -> &'static rune::Icon {
    match platform {
        "Android" | "iOS" => &icons::PHONE,
        _ => &icons::LAPTOP,
    }
}

fn this_device(c: &Tcx, p: &Palette) -> El {
    let s = c.s;
    let (state_label, state_color) = match s.sharing_state() {
        SharingState::Shared => ("Sharing", p.ok),
        SharingState::Private => ("Private", p.muted),
    };
    let mut local =
        card(p)
            .key(c.k("card-this-device"))
            .child(
                row()
                    .w_full()
                    .gap(10.0)
                    .items_center()
                    .child(badge(
                        device_icon(&s.device.platform),
                        40.0,
                        p.accent_tint,
                        p.accent_text,
                    ))
                    .child(
                        col()
                            .grow(1.0)
                            .shrink()
                            .gap(2.0)
                            .child(para(&s.device.name, H2, p.fg))
                            .child(muted(&s.device.platform, p))
                            .child(row().pt(4.0).child(
                                pill(state_label, state_color, p).key(c.k("pill-local-state")),
                            )),
                    ),
            )
            .child(muted(
                "Its files are always browsable here. A server sees this device only when you turn \
             on sharing for that server.",
                p,
            ))
            .child(
                icon_button(
                    &c.k("btn-open-local"),
                    "Browse this device",
                    Some(&icons::FOLDER),
                    Kind::Secondary,
                    p,
                )
                .on_press(act(c.tid, |s: &mut AppState| {
                    let home = s.local_home.clone();
                    s.open_local(&home);
                })),
            );
    for server in s.shared_with() {
        local = local.child(
            row()
                .w_full()
                .gap(8.0)
                .items_center()
                .child(muted(&server.name, p).grow(1.0).shrink())
                .child(share_button(c, p, &server.id, Some(&s.device.name))),
        );
    }
    local
}

const AGENT_TOKEN_HINT: &str =
    "Must match the server's FILEDECK_AGENT_TOKEN (at least 16 characters).";

const SHARE_HINT: &str = "Off by default. Starts a sharing service for this server only, with \
     this server's agent token. It stops when you turn this off. Add this device to the \
     server's node list to connect.";

/// The switch that shares this device with a server (desktop only, mo-ndwqed).
fn share_control(
    c: &Tcx,
    p: &Palette,
    key: &str,
    on: bool,
    flip: impl Fn(&mut AppState) + 'static,
) -> El {
    switch_row(&c.k(key), "Share this device", SHARE_HINT, on, p).on_press(act(c.tid, flip))
}

/// The agent token of one server: the token that the sharing daemon of this device uses. It
/// differs from the hub API token. Sharing with this server needs it.
fn agent_token_block(c: &Tcx, p: &Palette, server: &crate::config::ServerConfig) -> El {
    let s = c.s;
    let id = server.id.clone();
    let id_edit = server.id.clone();
    let edit = s.agent_edit(&server.id);
    let mut block = col()
        .w_full()
        .gap(6.0)
        .child(muted("Agent token (for sharing)", p))
        .child(
            field(
                &c.k(&format!("input-agent-token-{}", server.id)),
                "Agent token for sharing",
                "Only to share this device",
                &edit,
                p,
            )
            .secure()
            .on_edit(edit_access(move |s: &mut AppState| {
                s.agent_edit_mut(&id_edit)
            })),
        )
        .child(muted(AGENT_TOKEN_HINT, p))
        .child(
            button(
                &c.k(&format!("btn-save-agent-token-{}", server.id)),
                "Save agent token",
                Kind::Secondary,
                p,
            )
            .on_press(act(c.tid, move |s: &mut AppState| s.save_agent_token(&id))),
        );
    if server.share_local
        && let Some(e) = crate::state::agent_token_problem(server.agent_token.as_deref())
    {
        block = block
            .child(para(e, SMALL, p.danger).key(c.k(&format!("agent-token-error-{}", server.id))));
    }
    block
}

/// The live sharing state of one server: `Sharing` with the port, or `Private`, and the reason
/// when the sharing service of this server could not start or stopped. The agent token block
/// shows a token problem itself, so it is not said twice.
fn share_status(c: &Tcx, p: &Palette, server: &crate::config::ServerConfig) -> El {
    let s = c.s;
    let port = s.share_port_of(&server.id).filter(|_| server.share_local);
    let (label, colour) = match port {
        Some(_) => ("Sharing", p.ok),
        None => ("Private", p.muted),
    };
    let mut line = row()
        .w_full()
        .gap(8.0)
        .items_center()
        .child(pill(label, colour, p).key(c.k(&format!("pill-share-{}", server.id))));
    if let Some(port) = port {
        line = line.child(muted(format!("Listens on port {port}"), p));
    }
    let mut block = col().w_full().gap(4.0).child(line);
    let token_shown = crate::state::agent_token_problem(server.agent_token.as_deref()).is_some();
    if !token_shown && let Some(e) = s.share_error_of(&server.id) {
        block =
            block.child(para(e, SMALL, p.danger).key(c.k(&format!("share-error-{}", server.id))));
    }
    block
}

fn server_card(c: &Tcx, p: &Palette, server: &crate::config::ServerConfig) -> El {
    let s = c.s;
    let live = s.servers_live.get(&server.id);
    let conn = live.map_or(Conn::Idle, |l| l.conn.clone());
    let (state, color) = match &conn {
        Conn::Idle => ("Saved", p.muted),
        Conn::Connected => ("Connected", p.ok),
        Conn::Connecting => ("Connecting…", p.accent_text),
        Conn::Failed(_) => ("Offline", p.danger),
    };
    let id = server.id.clone();
    let id_remove = server.id.clone();
    let id_share = server.id.clone();
    let id_auth = server.id.clone();
    let id_cleanup = server.id.clone();
    let share = server.share_local;
    let confirming = s.confirm_remove.as_deref() == Some(server.id.as_str());
    let auth = s.server_auth(&server.id);
    let view_as = s.server_view_as(&server.id);
    let mut card = card(p).key(c.k(&format!("server-{}", server.id))).child(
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
    if let Conn::Failed(e) = &conn {
        card = card.child(para(e, SMALL, p.danger));
    }
    if s.can_share() {
        card = card
            .child(agent_token_block(c, p, server))
            .child(share_control(
                c,
                p,
                &format!("share-{}", server.id),
                share,
                move |s| {
                    let on = s.config.server(&id_share).is_some_and(|x| x.share_local);
                    s.set_share_local(&id_share, !on);
                },
            ))
            .child(share_status(c, p, server));
    }
    card = card.child(share_button(c, p, &server.id, None));
    // Account sign-in status & visibility-only View-as controls (D05, W03).
    {
        let mut auth_row = row()
            .key(c.k(&format!("server-auth-{}", server.id)))
            .w_full()
            .min_w(0.0)
            .gap(8.0)
            .items_center()
            .flex_wrap();
        match auth.map(|a| &a.status) {
            Some(AuthStatus::SignedIn(me)) => {
                let who = match me.display_name() {
                    Some(u) if me.admin => format!("Signed in: {u} (admin)"),
                    Some(u) => format!("Signed in: {u}"),
                    None if me.admin => "Signed in (admin)".to_owned(),
                    None => "Signed in".to_owned(),
                };
                let sid_out = id_auth.clone();
                auth_row = auth_row.child(pill(&who, p.ok, p)).child(
                    button(
                        &c.k(&format!("btn-signout-{}", server.id)),
                        "Sign out",
                        Kind::Secondary,
                        p,
                    )
                    .on_press(act(c.tid, move |s: &mut AppState| s.sign_out(&sid_out))),
                );
                if me.can_view_as() {
                    let sid_pick = id_auth.clone();
                    auth_row = auth_row.child(
                        button(
                            &c.k(&format!("btn-view-as-{}", server.id)),
                            if view_as.is_some() {
                                "Change View-as…"
                            } else {
                                "View as…"
                            },
                            Kind::Secondary,
                            p,
                        )
                        .on_press(act(c.tid, move |s: &mut AppState| {
                            s.toggle_view_as_picker(&sid_pick)
                        })),
                    );
                    if let Some(target) = view_as {
                        let sid_exit = id_auth.clone();
                        auth_row = auth_row
                            .child(pill(
                                &format!("Viewing as {}", target.label()),
                                p.accent_text,
                                p,
                            ))
                            .child(
                                button(
                                    &c.k(&format!("btn-exit-view-as-{}", server.id)),
                                    "Exit View-as",
                                    Kind::Secondary,
                                    p,
                                )
                                .on_press(act(c.tid, move |s: &mut AppState| {
                                    s.exit_view_as(&sid_exit)
                                })),
                            );
                    }
                }
            }
            Some(AuthStatus::SignedOut) => {
                let sid_in = id_auth.clone();
                auth_row = auth_row.child(pill("Sign-in required", p.danger, p)).child(
                    button(
                        &c.k(&format!("btn-signin-{}", server.id)),
                        "Sign in",
                        Kind::Primary,
                        p,
                    )
                    .on_press(act(c.tid, move |s: &mut AppState| s.open_sign_in(&sid_in))),
                );
            }
            Some(AuthStatus::AuthOff) => {
                auth_row = auth_row.child(muted("Account sign-in is disabled on this server.", p));
            }
            Some(AuthStatus::Unknown) | Some(AuthStatus::Error(_)) | None => {
                let sid_in = id_auth.clone();
                auth_row = auth_row.child(
                    button(
                        &c.k(&format!("btn-signin-{}", server.id)),
                        "Sign in",
                        Kind::Secondary,
                        p,
                    )
                    .on_press(act(c.tid, move |s: &mut AppState| s.open_sign_in(&sid_in))),
                );
            }
        }
        card = card.child(auth_row);
        if let Some(a) = auth.filter(|a| a.is_admin() && a.view_as_picker_open) {
            let mut picker = col()
                .key(c.k(&format!("view-as-picker-{}", server.id)))
                .w_full()
                .min_w(0.0)
                .gap(6.0)
                .padding(10.0)
                .radius(RADIUS_BTN)
                .fill(p.surface2)
                .border(1.0, p.border)
                .child(para(
                    "View as another account (visibility only)",
                    CELL_BOLD,
                    p.fg,
                ))
                .child(muted(
                    "See which nodes and folders an account can view. File content previews, \
                     downloads, edits, and cleanup stay disabled.",
                    p,
                ));
            if a.loading_accounts {
                picker = picker.child(muted("Loading accounts…", p));
            } else if let Some(err) = &a.accounts_error {
                picker = picker.child(para(err.as_str(), SMALL, p.danger));
            } else if let Some(accounts) = &a.admin_accounts {
                let mut opts = row().w_full().min_w(0.0).gap(6.0).flex_wrap();
                let targets = accounts.view_as_targets();
                for target in &targets {
                    let sid = server.id.clone();
                    let chosen = target.clone();
                    let label = target.label();
                    opts = opts.child(
                        button(
                            &c.k(&format!("view-as-opt-{}-{}", target.kind, target.name)),
                            &label,
                            Kind::Secondary,
                            p,
                        )
                        .on_press(act(c.tid, move |s: &mut AppState| {
                            s.start_view_as(&sid, chosen.clone())
                        })),
                    );
                }
                if !targets.is_empty() {
                    picker = picker.child(opts);
                } else {
                    picker = picker.child(muted("No other accounts found on this server.", p));
                }
            }
            card = card.child(picker);
        }
    }
    let mut actions_row = row().w_full().min_w(0.0).gap(8.0).flex_wrap().child(
        icon_button(
            &c.k(&format!("btn-open-{}", server.id)),
            if matches!(conn, Conn::Connected) {
                "Reconnect"
            } else {
                "Connect"
            },
            Some(&icons::REFRESH),
            Kind::Primary,
            p,
        )
        .on_press(act(c.tid, move |s: &mut AppState| {
            s.fetch_server_nodes(&id);
            s.fetch_server_auth(&id);
        })),
    );
    if matches!(conn, Conn::Connected) && view_as.is_none() {
        actions_row = actions_row.child(
            icon_button(
                &c.k(&format!("btn-server-cleanup-{}", server.id)),
                "Cleanup",
                Some(&icons::TRASH),
                Kind::Secondary,
                p,
            )
            .on_press(act(c.tid, move |s: &mut AppState| {
                s.open_server_cleanup(&id_cleanup, None)
            })),
        );
    }
    actions_row = actions_row.child(
        icon_button(
            &c.k(&format!("btn-remove-{}", server.id)),
            if confirming {
                "Confirm remove"
            } else {
                "Remove"
            },
            Some(&icons::TRASH),
            Kind::Danger,
            p,
        )
        .on_press(act(c.tid, move |s: &mut AppState| {
            s.remove_server(&id_remove)
        })),
    );
    card = card.child(actions_row);
    if let Some(live) = live.filter(|l| l.conn == Conn::Connected) {
        card = card.child(section_label("Nodes", p));
        if live.nodes.is_empty() {
            card = card.child(muted("This server has no nodes yet.", p));
        }
        for node in &live.nodes {
            let here = c.v.source == Some(Source::Server(server.id.clone()))
                && c.v.selected_node.as_deref() == Some(node.name.as_str());
            let (sid, name) = (server.id.clone(), node.name.clone());
            let meta = format!(
                "{} | {} | {}",
                if node.online { "online" } else { "offline" },
                node.os.as_deref().unwrap_or("unknown"),
                node.version.as_deref().unwrap_or("-")
            );
            card = card.child(
                row()
                    .w_full()
                    .gap(8.0)
                    .items_center()
                    .child(
                        row()
                            .key(c.k(&format!("node-{}", node.name)))
                            .role("button")
                            .label(&node.name)
                            .grow(1.0)
                            .min_w(0.0)
                            .min_h(TOUCH)
                            .px(12.0)
                            .py(8.0)
                            .gap(10.0)
                            .items_center()
                            .radius(RADIUS_BTN)
                            .fill(if here { p.accent_tint } else { p.surface2 })
                            .border(1.0, if here { p.accent_line } else { p.border })
                            .on_press(act(c.tid, move |s: &mut AppState| s.open_node(&sid, &name)))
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
                    )
                    .child(share_button(c, p, &server.id, Some(&node.name))),
            );
        }
    }
    card
}

// ---- Add Server ----------------------------------------------------------------

fn add_server(c: &Tcx, p: &Palette) -> El {
    let s = c.s;
    let mut form = card(p)
        .key(c.k("form-add-server"))
        .child(para("Connect to a FileDeck server", H2, p.fg))
        .child(
            button(
                &c.k("btn-add-by-qr"),
                if s.qr_scan_active(c.tid) {
                    "Reading QR…"
                } else {
                    "Add by QR"
                },
                Kind::Secondary,
                p,
            )
            .on_press_tx({
                let tid = c.tid;
                move |s: &mut AppState, tx| {
                    s.focus_tab(tid);
                    s.begin_qr_scan(tx);
                }
            }),
        )
        .child(muted("Server name", p))
        .child(
            field(
                &c.k("input-server-name"),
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
                &c.k("input-server-address"),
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
                &c.k("input-server-token"),
                "Access token",
                "Optional",
                &s.server_token,
                p,
            )
            .secure()
            .on_edit(|s: &mut AppState| &mut s.server_token),
        );
    if let Some(expiry) = s.imported_share_expiry()
        && let Ok(utc) = time::OffsetDateTime::from_unix_timestamp((expiry / 1000) as i64)
    {
        form = form.child(muted(
            format!(
                "Includes a sharing token. Expires {} at {:02}:{:02} UTC.",
                utc.date(),
                utc.hour(),
                utc.minute()
            ),
            p,
        ));
    }
    if s.can_share() {
        form = form
            .child(muted("Agent token (for sharing)", p))
            .child(
                field(
                    &c.k("input-server-agent-token"),
                    "Agent token for sharing",
                    "Only to share this device",
                    &s.server_agent_token,
                    p,
                )
                .secure()
                .on_edit(|s: &mut AppState| &mut s.server_agent_token),
            )
            .child(muted(AGENT_TOKEN_HINT, p))
            .child(share_control(
                c,
                p,
                "toggle-share-local",
                s.server_share_local,
                |s| s.server_share_local = !s.server_share_local,
            ));
    }
    if s.qr_credentials_cleared {
        form = form.child(muted(
            "The QR code changed the server address. The form cleared both tokens and turned off sharing.",
            p,
        ).key(c.k("qr-credentials-cleared")));
    }
    if let Some(e) = &s.form_error {
        form = form.child(para(e, SMALL, p.danger).key(c.k("form-error")));
    }
    form.child(
        row()
            .w_full()
            .gap(8.0)
            .child(
                icon_button(
                    &c.k("btn-save-server"),
                    "Add Server",
                    Some(&icons::PLUS),
                    Kind::Primary,
                    p,
                )
                .on_press(act(c.tid, |s: &mut AppState| s.submit_server())),
            )
            .child(
                button(&c.k("btn-cancel-server"), "Cancel", Kind::Secondary, p)
                    .on_press(act(c.tid, |s: &mut AppState| s.cancel_add_server())),
            ),
    )
}

// ---- Sizes, Disk and Cleanup ---------------------------------------------------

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

/// The last part of a path, or the path itself for the root.
fn leaf(path: &str) -> String {
    match path.trim_end_matches('/').rsplit('/').next() {
        Some(n) if !n.is_empty() => n.to_owned(),
        _ => path.to_owned(),
    }
}

/// A thin bar that shows a share from 0 to 1.
fn bar(frac: f32, p: &Palette, h: f32) -> El {
    el().w_full().h(h).radius(h / 2.0).fill(p.surface3).child(
        el().w_frac(frac.clamp(0.02, 1.0))
            .h(h)
            .radius(h / 2.0)
            .fill(p.accent),
    )
}

fn sizes(c: &Tcx, p: &Palette) -> El {
    let v = c.v;
    let max_bytes = v
        .du_entries
        .iter()
        .map(|d| d.disk_bytes.max(d.bytes))
        .max()
        .unwrap_or(1)
        .max(1);
    let total: u64 = v.du_entries.iter().map(|d| d.disk_bytes.max(d.bytes)).sum();
    let files: u64 = v.du_entries.iter().map(|d| d.files).sum();
    let mut list = col().w_full().gap(8.0);
    let summary = if v.loading.du {
        format!(
            "Scanning {} … {} so far, {} files",
            v.current_path,
            format_bytes(total),
            files
        )
    } else if v.du_entries.is_empty() {
        "No cached sizes".to_owned()
    } else {
        format!(
            "{} in {} items, {} files",
            format_bytes(total),
            v.du_entries.len(),
            files
        )
    };
    list = list.child(para(summary, SMALL, p.muted).key(c.k("sizes-summary")));
    if v.du_error.is_some() {
        return list.child(sizes_denied(c, p));
    }
    if v.du_entries.is_empty() {
        return list;
    }
    if v.source == Some(Source::Local) && v.du_entries.iter().any(|d| d.stale) {
        list = list.child(para(PARTIAL_SIZES, SMALL, p.muted).key(c.k("note-partial-sizes")));
    }
    for item in &v.du_entries {
        let size = item.disk_bytes.max(item.bytes);
        let frac = (size as f32) / (max_bytes as f32);
        let suffix = if item.stale { " (partial)" } else { "" };
        let is_dir = item.dirs > 0;
        let path = item.path.clone();
        let mut r = col()
            .key(c.k(&format!("du-{}", item.path)))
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
                    .child(glyph(
                        if is_dir { &icons::FOLDER } else { &icons::FILE },
                        18.0,
                        if is_dir { p.accent_text } else { p.muted },
                    ))
                    .child(line(leaf(&item.path), CELL, p.fg).grow(1.0))
                    .child(
                        text(format!("{}{suffix}", format_bytes(size)))
                            .font(CELL)
                            .color(p.fg_soft),
                    ),
            )
            .child(bar(frac, p, 6.0));
        if is_dir {
            r = r
                .role("button")
                .label(&item.path)
                .on_press(act(c.tid, move |s: &mut AppState| s.open_dir(path.clone())));
        }
        list = list.child(r);
    }
    list
}

/// What the sizes say when Android refused the storage: a plain note, and the button for the
/// permission unless the banner above already has it.
fn sizes_denied(c: &Tcx, p: &Palette) -> El {
    if c.s.storage_access == StorageAccess::Granted {
        // the permission is on: Android itself closes this folder
        return col()
            .w_full()
            .child(para(PROTECTED_FOLDER, BODY, p.muted).key(c.k("note-protected-folder")));
    }
    let mut note = col()
        .w_full()
        .gap(8.0)
        .key(c.k("note-sizes-denied"))
        .child(para(SIZES_DENIED, BODY, p.fg));
    if !c.s.storage_banner() {
        note = note.child(
            button(
                &c.k("btn-grant-storage-access"),
                ALLOW_ALL_FILES,
                Kind::Primary,
                p,
            )
            .on_press(act(c.tid, |s: &mut AppState| s.grant_storage_access())),
        );
    }
    note
}

fn unaccounted_space(m: &MountInfo) -> Option<String> {
    let bytes = m.unaccounted_bytes?;
    let time = m.walked_at?;
    if bytes <= 1 << 30 || bytes <= m.used() / 20 {
        return None;
    }
    Some(format!(
        "Not accounted for by folders: {} (as of {} UTC)",
        format_bytes(bytes),
        fmt_date(time)
    ))
}

fn disk_history_table(history: &DiskHistory, p: &Palette) -> El {
    let mut list = col().w_full().gap(4.0);
    if let Some(delta) = history.delta {
        let sign = if delta < 0 {
            "−"
        } else if delta > 0 {
            "+"
        } else {
            ""
        };
        list = list.child(muted(
            format!("{sign}{} in 24 hours", format_bytes(delta.unsigned_abs())),
            p,
        ));
    }
    if history.points.is_empty() {
        return list.child(muted("No samples in the last 24 hours", p));
    }
    let cells = |time: &str, used: &str| {
        row()
            .w_full()
            .gap(16.0)
            .child(line(time, SMALL, p.fg).grow(1.0))
            .child(line(used, SMALL, p.fg))
    };
    list = list.child(cells("Time (UTC)", "Used"));
    for point in &history.points {
        let minutes = (point.time / 60_000) % (24 * 60);
        let time = format!("{:02}:{:02}", minutes / 60, minutes % 60);
        list = list.child(cells(&time, &format_bytes(point.used)));
    }
    list
}

/// Display label for a disk state from the server API (mo-v2d4w2).
/// Keeps existing API values, "No history" state, and server-configured thresholds.
pub(crate) fn disk_state_label(raw: Option<&str>) -> &'static str {
    match raw.map(str::trim) {
        Some(s) if s.eq_ignore_ascii_case("critical") => "Critical",
        Some(s)
            if s.eq_ignore_ascii_case("high")
                || s.eq_ignore_ascii_case("reserve")
                || s.eq_ignore_ascii_case("low")
                || s.eq_ignore_ascii_case("warn")
                || s.eq_ignore_ascii_case("warning") =>
        {
            "Low space"
        }
        Some(s)
            if s.eq_ignore_ascii_case("no_history")
                || s.eq_ignore_ascii_case("no history")
                || s.eq_ignore_ascii_case("unknown") =>
        {
            "No history"
        }
        _ => "OK",
    }
}

pub(crate) fn disk_state_color(raw: Option<&str>, p: &Palette) -> rune::Color {
    match disk_state_label(raw) {
        "Critical" | "Low space" => p.danger,
        "No history" => p.muted,
        _ => p.ok,
    }
}

fn pressure(c: &Tcx, p: &Palette) -> El {
    let v = c.v;
    let mut list = col().w_full().gap(8.0);
    let local = v.source == Some(Source::Local);
    if local && v.mounts.is_empty() {
        let note = if v.loading.pressure {
            "Loading…"
        } else if cfg!(windows) {
            "Disk usage is not available on this platform yet."
        } else {
            "No disks found"
        };
        return list.child(para(note, BODY, p.muted));
    }
    for m in &v.mounts {
        let used = m.used();
        let frac = used as f32 / m.total_bytes.max(1) as f32;
        let state_label = disk_state_label(m.alert.as_deref());
        let state_color = disk_state_color(m.alert.as_deref(), p);
        let heading = row()
            .w_full()
            .min_w(0.0)
            .gap(10.0)
            .items_center()
            .child(glyph(&icons::DISK, 18.0, p.accent_text))
            .child(line(&m.path, CELL_BOLD, p.fg).grow(1.0).shrink())
            .child(pill(state_label, state_color, p));
        let mut drive = col()
            .key(c.k(&format!("disk-{}", m.path)))
            .w_full()
            .px(12.0)
            .py(10.0)
            .radius(RADIUS_BTN)
            .fill(p.surface)
            .border(1.0, p.border)
            .gap(6.0)
            .child(
                heading.child(
                    text(format!("{:.0}% used", frac * 100.0))
                        .font(CELL)
                        .color(p.fg_soft),
                ),
            )
            .child(bar(frac, p, 6.0))
            .child(muted(
                format!(
                    "{} used of {} · {} free{}",
                    format_bytes(used),
                    format_bytes(m.total_bytes),
                    format_bytes(m.free_bytes),
                    m.fs_type
                        .as_deref()
                        .map(|t| format!(" · {t}"))
                        .unwrap_or_default()
                ),
                p,
            ));
        if let Some(note) = unaccounted_space(m) {
            drive = drive.child(muted(note, p)).child(muted(
                "This can include deleted but open files, space held by other mounts, or data not scanned yet.",
                p,
            ));
        }
        if !local {
            let mount = m.path.clone();
            drive = drive.child(
                button(
                    &c.k(&format!("disk-history-{mount}")),
                    "Used over time",
                    Kind::Secondary,
                    p,
                )
                .on_press(act(c.tid, move |s: &mut AppState| {
                    s.toggle_disk_history(&mount)
                })),
            );
            if v.disk_history_mount.as_deref() == Some(m.path.as_str()) {
                drive = drive.child(match &v.disk_history {
                    Some(Ok(history)) => disk_history_table(history, p),
                    Some(Err(_)) => muted("Disk history unavailable", p),
                    None => muted("Loading disk history…", p),
                });
            }
        }
        list = list.child(drive);
    }
    if local {
        return list;
    }
    let Some(snap) = &v.pressure else {
        let note = if v.loading.pressure {
            "Loading…"
        } else {
            "No disk pressure data"
        };
        return list.child(para(note, BODY, p.muted));
    };
    list = list.child(muted(
        format!(
            "Node {} | state: {}",
            snap.node,
            disk_state_label(Some(&snap.state))
        ),
        p,
    ));
    for disk in &snap.disks {
        let stats = [
            format!("Util {:.1}%", disk.util),
            format!("PSI10 {:.2}%", disk.psi_full_10),
            format!("Read {:.1} MiB/s", disk.read_mb_s),
            format!("Write {:.1} MiB/s", disk.write_mb_s),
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
                .key(c.k(&format!("disk-{}", disk.name)))
                .child(glyph(&icons::DISK, 20.0, p.accent_text))
                .child(body),
        );
    }
    list
}

fn cleanup(c: &Tcx, p: &Palette) -> El {
    let v = c.v;
    let local = v.source == Some(Source::Local);
    if c.s.is_source_view_as(&v.source) {
        let mut blocked = card(p)
            .key(c.k("cleanup-view-as-blocked"))
            .child(para("Cleanup is disabled in View-as mode", H2, p.fg))
            .child(muted(
                "View-as is visibility only. Exit View-as to inspect cleanup candidates or move \
                 files to trash.",
                p,
            ));
        if let Some(Source::Server(sid)) = &v.source {
            let sid = sid.clone();
            blocked = blocked.child(
                button(
                    &c.k("btn-cleanup-exit-view-as"),
                    "Exit View-as",
                    Kind::Secondary,
                    p,
                )
                .on_press(act(c.tid, move |s: &mut AppState| s.exit_view_as(&sid))),
            );
        }
        return blocked;
    }
    if let Some(Source::Server(sid)) = &v.source
        && c.s.server_needs_sign_in(sid)
    {
        let sid = sid.clone();
        return card(p)
            .key(c.k("cleanup-signin-required"))
            .child(para("Sign-in required", H2, p.fg))
            .child(muted(
                "Sign in to inspect server-side cleanup candidates and queue trash jobs.",
                p,
            ))
            .child(
                button(&c.k("btn-cleanup-signin"), "Sign in", Kind::Primary, p)
                    .on_press(act(c.tid, move |s: &mut AppState| s.open_sign_in(&sid))),
            );
    }
    let mut list = col().w_full().min_w(0.0).gap(8.0).child(muted(
        if local {
            "Nothing is deleted directly. Approved items move to the FileDeck trash on this \
             device, and they are deleted after 7 days. Empty the trash to free the space now."
        } else {
            "Nothing is deleted directly. Approved items move to FileDeck trash on the selected \
             node via a reversible server trash job."
        },
        p,
    ));
    if !local && !v.nodes.is_empty() {
        let mut nodes_row = row()
            .key(c.k("cleanup-nodes"))
            .w_full()
            .min_w(0.0)
            .gap(6.0)
            .items_center()
            .flex_wrap()
            .child(section_label("Node", p));
        for node in &v.nodes {
            let selected = v.selected_node.as_deref() == Some(node.name.as_str());
            let name = node.name.clone();
            nodes_row = nodes_row.child(
                row()
                    .key(c.k(&format!("cleanup-node-{}", node.name)))
                    .role("button")
                    .label(&node.name)
                    .min_w(0.0)
                    .shrink()
                    .min_h(34.0)
                    .px(12.0)
                    .py(6.0)
                    .gap(6.0)
                    .items_center()
                    .radius(RADIUS_BTN)
                    .fill(if selected { p.accent_tint } else { p.surface2 })
                    .border(1.0, if selected { p.accent_line } else { p.border })
                    .on_press(act(c.tid, move |s: &mut AppState| {
                        s.select_cleanup_node(name.clone())
                    }))
                    .child(dot(if node.online { p.ok } else { p.danger }))
                    .child(
                        para(
                            &node.name,
                            CELL_BOLD,
                            if selected { p.accent_text } else { p.fg },
                        )
                        .shrink(),
                    ),
            );
        }
        list = list.child(nodes_row);
    }
    if let Some(err) = &v.cleanup_error {
        list = list.child(card(p).key(c.k("cleanup-error")).child(para(
            err.as_str(),
            SMALL,
            p.danger,
        )));
    }
    if let Some(job) = &v.cleanup_job {
        let state_color = match job.state.as_str() {
            "completed" | "done" => p.ok,
            "failed" | "error" => p.danger,
            _ => p.accent_text,
        };
        let mut detail = format!("Job {} · {}", job.id, job.state);
        if job.counts.total > 0 {
            detail.push_str(&format!(
                " · {}/{} items",
                job.counts.done, job.counts.total
            ));
        }
        if job.progress.bytes > 0 {
            detail.push_str(&format!(" · {}", format_bytes(job.progress.bytes)));
        }
        if job.counts.failed > 0 {
            detail.push_str(&format!(" · {} failed", job.counts.failed));
        }
        let mut job_card = card(p).key(c.k("cleanup-job-status")).child(
            row()
                .w_full()
                .min_w(0.0)
                .gap(8.0)
                .items_center()
                .flex_wrap()
                .child(para(detail, SMALL, p.fg).grow(1.0).shrink())
                .child(pill(&job.state, state_color, p)),
        );
        if let Some(err) = &job.error {
            job_card = job_card.child(para(err.as_str(), SMALL, p.danger));
        }
        list = list.child(job_card);
    }
    let trash = v
        .cleanup
        .iter()
        .find(|g| g.id == crate::local_fs::TRASH_GROUP);
    let candidate_groups: Vec<_> = v
        .cleanup
        .iter()
        .filter(|g| g.id != crate::local_fs::TRASH_GROUP)
        .collect();
    let total_reclaimable: u64 = candidate_groups.iter().map(|g| g.total_bytes).sum();
    let selected_bytes: u64 = candidate_groups
        .iter()
        .flat_map(|g| g.items.iter())
        .filter(|i| v.selected_cleanup.contains(&i.path))
        .map(|i| i.bytes)
        .sum();
    let picked = v.selected_cleanup.len();
    if !candidate_groups.is_empty() {
        let mut summary = row()
            .key(c.k("cleanup-summary"))
            .w_full()
            .min_w(0.0)
            .gap(8.0)
            .items_center()
            .flex_wrap()
            .child(
                para(
                    format!(
                        "{} categories · {} reclaimable · {} selected ({})",
                        candidate_groups.len(),
                        format_bytes(total_reclaimable),
                        picked,
                        format_bytes(selected_bytes),
                    ),
                    SMALL,
                    p.muted,
                )
                .grow(1.0)
                .shrink(),
            );
        if picked > 0 {
            summary = summary.child(
                button(&c.k("btn-cleanup-clear"), "Clear", Kind::Secondary, p)
                    .on_press(act(c.tid, |s: &mut AppState| s.clear_cleanup_selection())),
            );
        }
        list = list.child(summary);
    }
    if candidate_groups.is_empty() {
        list = list.child(para(
            if v.loading.cleanup {
                "Loading…"
            } else {
                "Nothing to clean up"
            },
            BODY,
            p.muted,
        ));
    }
    for group in candidate_groups {
        let group_id = group.id.clone();
        let all_in_group = !group.items.is_empty()
            && group
                .items
                .iter()
                .all(|i| v.selected_cleanup.contains(&i.path));
        list = list.child(
            row()
                .w_full()
                .min_w(0.0)
                .gap(8.0)
                .items_center()
                .flex_wrap()
                .child(
                    para(
                        format!(
                            "{} ({}) - {}",
                            group.category,
                            format_bytes(group.total_bytes),
                            group.reason
                        ),
                        BODY,
                        p.fg,
                    )
                    .grow(1.0)
                    .shrink(),
                )
                .child(
                    button(
                        &c.k(&format!("cleanup-group-{}", group.id)),
                        if all_in_group {
                            "Clear group"
                        } else {
                            "Select all"
                        },
                        Kind::Secondary,
                        p,
                    )
                    .on_press(act(c.tid, move |s: &mut AppState| {
                        s.toggle_cleanup_group(&group_id)
                    })),
                ),
        );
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
                    .key(c.k(&format!("cleanup-{}", item.path)))
                    .role("checkbox")
                    .fill(if checked { p.accent_tint } else { p.surface })
                    .border(1.0, if checked { p.accent_line } else { p.border })
                    .on_press(act(c.tid, move |s: &mut AppState| {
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
    let mut move_btn = el()
        .key(c.k("btn-approve-trash"))
        .role("button")
        .label("Move selected to trash")
        .w_full()
        .h(TOUCH)
        .radius(RADIUS_BTN)
        .fill(if picked == 0 {
            p.surface3
        } else {
            p.accent_fill
        })
        .child(
            row()
                .w_full()
                .h_full()
                .items_center()
                .justify_center()
                .gap(8.0)
                .child(glyph(
                    &icons::TRASH,
                    18.0,
                    if picked == 0 { p.muted } else { p.on_accent },
                ))
                .child(
                    text(if picked == 0 {
                        "Select items to move to trash".to_owned()
                    } else {
                        format!("Move {picked} selected to trash")
                    })
                    .font(BODY)
                    .color(if picked == 0 { p.muted } else { p.on_accent }),
                ),
        );
    if picked > 0 {
        move_btn = move_btn.on_press(act(c.tid, |s: &mut AppState| s.request_cleanup_confirm()));
    }
    list = list.child(move_btn);
    if v.cleanup_confirm_open && picked > 0 {
        list = list.child(
            card(p)
                .key(c.k("cleanup-confirm-box"))
                .child(para(
                    format!(
                        "Move {picked} {} ({}) to FileDeck trash?",
                        if picked == 1 { "item" } else { "items" },
                        format_bytes(selected_bytes),
                    ),
                    BODY,
                    p.fg,
                ))
                .child(
                    row()
                        .w_full()
                        .min_w(0.0)
                        .gap(8.0)
                        .flex_wrap()
                        .child(
                            button(&c.k("btn-cancel-trash"), "Cancel", Kind::Secondary, p)
                                .on_press(act(c.tid, |s: &mut AppState| {
                                    s.cancel_cleanup_confirm()
                                })),
                        )
                        .child(
                            button(
                                &c.k("btn-confirm-trash"),
                                "Confirm move to trash",
                                Kind::Danger,
                                p,
                            )
                            .on_press(act(c.tid, |s: &mut AppState| s.confirm_cleanup_trash())),
                        ),
                ),
        );
    }
    if let Some(g) = trash.filter(|_| local) {
        let items: u64 = g.items.iter().map(|i| i.links).sum();
        list = list
            .child(el().w_full().h(1.0).fill(p.border))
            .child(para(
                format!(
                    "Trash: {items} {}, {}. Deleted after 7 days.",
                    if items == 1 { "item" } else { "items" },
                    format_bytes(g.total_bytes)
                ),
                BODY,
                p.fg,
            ))
            .child(
                icon_button(
                    &c.k("btn-empty-trash"),
                    &format!("Empty trash ({})", format_bytes(g.total_bytes)),
                    Some(&icons::TRASH),
                    Kind::Secondary,
                    p,
                )
                .on_press(act(c.tid, |s: &mut AppState| s.empty_local_trash())),
            );
    }
    list
}

// ---- Settings ------------------------------------------------------------------

fn settings(c: &Tcx, p: &Palette) -> El {
    let s = c.s;
    let dark = p.dark;
    let toggle = icon_button(
        "btn-theme-settings",
        if dark {
            "Switch to light"
        } else {
            "Switch to dark"
        },
        Some(if dark { &icons::SUN } else { &icons::MOON }),
        Kind::Secondary,
        p,
    )
    .on_press(act(c.tid, move |s: &mut AppState| s.set_dark(!dark)));
    let appearance = card(p)
        .key(c.k("card-appearance"))
        .child(para("Appearance", H2, p.fg))
        .child(toggle);
    let mut about = card(p)
        .key(c.k("card-about"))
        .child(para("About", H2, p.fg))
        .child(muted(format!("FileDeck {}", version()), p));
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    if !s.is_mobile() {
        about = crate::update_ui::about(c, p, about);
    }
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
    let show_licences = c.v.show_licences;
    about = about.child(
        button(
            &c.k("btn-third-party-licences"),
            if show_licences {
                "Hide third-party licences"
            } else {
                "Third-party licences"
            },
            Kind::Secondary,
            p,
        )
        .on_press(act(c.tid, AppState::toggle_licences)),
    );
    if show_licences {
        about = about.child(muted(include_str!("../../../THIRD_PARTY_NOTICES"), p));
    }
    if c.phone {
        let active = s.active_settings_section();
        let mut out = col().w_full().gap(12.0).child(
            button(
                &c.k("settings-section-picker"),
                &format!("Settings > {} ▾", active.label()),
                Kind::Secondary,
                p,
            )
            .w_full()
            .on_press(act(c.tid, |s: &mut AppState| {
                s.settings_menu_open = !s.settings_menu_open;
            })),
        );
        if s.settings_menu_open {
            let mut menu = card(p).key(c.k("settings-section-menu")).gap(6.0);
            for sec in s.settings_sections() {
                let kind = if sec == active {
                    Kind::Primary
                } else {
                    Kind::Secondary
                };
                menu = menu.child(
                    button(
                        &c.k(&format!("settings-section-{sec:?}")),
                        sec.label(),
                        kind,
                        p,
                    )
                    .w_full()
                    .on_press(act(c.tid, move |s: &mut AppState| {
                        s.set_settings_section(sec)
                    })),
                );
            }
            out = out.child(menu);
        }
        return match active {
            SettingsSection::Appearance => out.child(appearance),
            SettingsSection::ShareDevice if s.can_share() => out.child(sharing(c, p)),
            SettingsSection::ShareDevice | SettingsSection::About => out.child(about),
        };
    }
    let mut out = col().w_full().gap(12.0).child(appearance);
    if s.can_share() {
        out = out.child(sharing(c, p));
    }
    out.child(about)
}

/// Sharing is automatic: a service runs for each server that has sharing on. This card shows the
/// state and sets the folder. It has no Start or Stop button (desktop only, mo-ndwqed, mo-ikbf2c).
fn sharing(c: &Tcx, p: &Palette) -> El {
    let s = c.s;
    let shared = s.shared_with();
    let summary = if shared.is_empty() {
        "Private. Not shared with any server.".to_owned()
    } else {
        format!(
            "Sharing with {}",
            shared
                .iter()
                .map(|x| x.name.as_str())
                .collect::<Vec<_>>()
                .join(", ")
        )
    };
    let mut card = card(p)
        .key(c.k("card-sharing"))
        .child(para("Share this device", H2, p.fg))
        .child(muted(summary, p).key(c.k("sharing-summary")));
    for server in shared {
        card = card.child(
            row()
                .w_full()
                .gap(8.0)
                .items_center()
                .child(muted(&server.name, p).grow(1.0).shrink())
                .child(share_button(c, p, &server.id, Some(&s.device.name))),
        );
    }
    for (i, (name, e)) in s.share_errors().into_iter().enumerate() {
        card = card.child(
            para(format!("{name}: {e}"), SMALL, p.danger).key(c.k(&format!("sharing-error-{i}"))),
        );
    }
    card.child(muted("Shared folder", p).key(c.k("label-shared-path")))
        .child(
            field(
                &c.k("input-shared-path"),
                "Shared folder",
                "/path/to/share",
                &s.shared_path,
                p,
            )
            .on_edit(|s: &mut AppState| &mut s.shared_path),
        )
        .child(
            row().w_full().gap(8.0).child(
                button(&c.k("btn-save-path"), "Save folder", Kind::Secondary, p)
                    .on_press(act(c.tid, |s: &mut AppState| s.save_shared_path())),
            ),
        )
}

// ---- the status views of the web app ---------------------------------------------

/// Job status: the same words as the web panel, with Live events inside Jobs.
fn jobs_view(c: &Tcx, p: &Palette) -> El {
    let running = c.s.running_jobs();
    let note = if running > 0 {
        format!("{running} running: reading files and sizes…")
    } else {
        "No jobs running.".to_owned()
    };
    col()
        .key(c.k("view-jobs"))
        .w_full()
        .gap(12.0)
        .child(para(note, BODY, p.muted))
        .child(el().w_full().h(1.0).fill(p.border))
        .child(section_label("Live events", p))
        .child(events_view(c, p))
}

/// Node health: every node of every saved server, with its state.
fn nodes_view(c: &Tcx, p: &Palette) -> El {
    let mut list = col().key(c.k("view-nodes")).w_full().gap(8.0);
    let mut any = false;
    for server in &c.s.config.servers {
        let Some(live) = c.s.servers_live.get(&server.id) else {
            continue;
        };
        for n in &live.nodes {
            any = true;
            let state = if n.online { "online" } else { "offline" };
            let detail = [n.os.as_deref(), n.version.as_deref()]
                .into_iter()
                .flatten()
                .collect::<Vec<_>>()
                .join(" · ");
            list = list.child(
                card(p)
                    .child(
                        row()
                            .w_full()
                            .min_w(0.0)
                            .gap(10.0)
                            .items_center()
                            .child(dot(if n.online { p.ok } else { p.muted }))
                            .child(para(&n.name, CELL_BOLD, p.fg).grow(1.0).shrink())
                            .child(line(state, CELL, p.muted)),
                    )
                    .child(para(format!("{} · {detail}", server.name), SMALL, p.muted)),
            );
        }
    }
    if !any {
        list = list.child(para(
            "Your account may not open any node, so there is nothing to show.",
            BODY,
            p.muted,
        ));
    }
    list
}

/// Live events. The desktop client has no event stream yet.
fn events_view(c: &Tcx, p: &Palette) -> El {
    col().key(c.k("view-events")).w_full().child(para(
        "The live event stream is not connected in this app yet.",
        BODY,
        p.muted,
    ))
}
