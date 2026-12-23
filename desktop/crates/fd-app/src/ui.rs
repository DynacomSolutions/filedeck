//! The Rune view. Colours and sizes come from [`crate::theme`].
//!
//! The look follows the web app: a 240 point sidebar with the live tree of this device and
//! its servers, a 52 point header, and bordered file panels with a two-row header (tabs and
//! address, then actions) over a ledger table. A phone gets a top bar with a drawer and the same
//! panel in one column. Safe areas and the keyboard inset move the content,
//! never hide it. A macOS window keeps its top 28 points free for the system buttons.

use std::collections::BTreeMap;

use rune::tok::motion;
use rune::{Align, Color, Cx, El, Icon, Key, col, el, row, text, text_input};

use crate::icons::{self, glyph};
use crate::panelbar;
use crate::sidebar;
use crate::state::{AppState, AuthStatus, Pane, Source, Tab, ViewData};
use crate::theme::{
    self, BODY, CELL, CELL_BOLD, H2, HEADER_BTN_H, HEADER_H, Palette, RADIUS, RADIUS_BTN, SECTION,
    SMALL, TABLET_SHORT_SIDE, TOUCH, WIDE_BREAKPOINT,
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
        (p.accent_tint, Color::TRANSPARENT)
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
        .hover_fill(if on { p.accent_tint } else { p.surface3 })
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
        Tab::Storage => &icons::DISK,
        Tab::Pressure => &icons::DISK,
        Tab::Cleanup => &icons::TRASH,
        Tab::Jobs | Tab::Events => &icons::ACTIVITY,
        Tab::Nodes => &icons::SERVER,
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
    // A phone turned sideways is wide but short: it keeps the one-column layout. Only a screen
    // whose short side reaches a tablet gets the sidebar.
    let (wide, window_width) = cx
        .window_layout_with("app-root", move |r| (wide_enough(r[2], r[3], phone), r[2]))
        .unwrap_or((!phone, 0.0));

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

    if wide {
        // the file panels take what the sidebar and the Jobs panel leave
        let jobs_w = if s.jobs_open {
            theme::JOBS_PANEL_WIDTH + 1.0
        } else {
            0.0
        };
        let files_w = (window_width - sidebar::width(s, window_width) - jobs_w).max(0.0);
        let avail_w = (window_width - sidebar::width(s, window_width)).max(0.0);
        let work = col()
            .grow(1.0)
            .min_w(0.0)
            .h_full()
            .pb(bottom.max(keyboard))
            .child(header(s, &p, top, avail_w));
        let work = with_update_banner(work, s, &p);
        let work = with_view_as_banner(work, s, &p).child(
            row()
                .grow(1.0)
                .min_h(0.0)
                .w_full()
                .child(
                    if window_width > 0.0 {
                        col().w(files_w).max_w(files_w).shrink()
                    } else {
                        col().grow(1.0)
                    }
                    .min_w(0.0)
                    .h_full()
                    .padding(theme::GUTTER)
                    .child(workspace(s, &p, &s.ws.root, &suffix, false)),
                )
                .child(jobs_panel(s, &p, true)),
        );
        let mut root = row()
            .key("app-root")
            .w_full()
            .h_full()
            .fill(p.bg)
            .child(cutout_strip("cutout-left", left, p.surface))
            .child(sidebar::sidebar(s, &p, top, bottom, window_width))
            .child(work)
            .child(cutout_strip("cutout-right", right, p.bg));
        root = with_menu(root, s, cx, &p, false);
        if let Some(g) = drag_ghost(s, &p) {
            root = root.child(g);
        }
        with_modals(root, s, &p)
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
        let page = with_update_banner(page, s, &p);
        let page = with_view_as_banner(page, s, &p).child(panel_strip(s, &p));
        let mut page = page.child(col().grow(1.0).min_h(0.0).w_full().padding(6.0).child(body));
        if let Some(note) = phone_note(s, &p) {
            page = page.child(note);
        }
        page = page
            .child(jobs_panel(s, &p, false))
            .pb(bottom.max(keyboard));
        let mut root = row()
            .key("app-root")
            .w_full()
            .h_full()
            .fill(p.bg)
            .child(cutout_strip("cutout-left", left, p.surface))
            .child(page)
            .child(cutout_strip("cutout-right", right, p.surface));
        root = with_menu(root, s, cx, &p, true);
        if s.drawer_open {
            root = root.child(sidebar::drawer(s, &p, top, bottom));
        }
        with_modals(root, s, &p)
    }
}

/// Whether a window of this size gets the sidebar layout. A phone also needs a short side of
/// a tablet, so a phone turned sideways keeps the one-column layout.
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

/// Active visibility-only View-as banner shown across desktop and mobile (W03).
fn with_view_as_banner(parent: El, s: &AppState, p: &Palette) -> El {
    let Some((server_id, server_name, target)) = s.active_view_as() else {
        return parent;
    };
    let banner = row()
        .key("view-as-banner")
        .role("status")
        .w_full()
        .min_w(0.0)
        .px(14.0)
        .py(8.0)
        .gap(10.0)
        .items_center()
        .flex_wrap()
        .fill(p.accent_tint)
        .border(1.0, p.accent_line)
        .child(glyph(&icons::EYE, 16.0, p.accent_text))
        .child(
            para(
                format!(
                    "Viewing {server_name} as {} · Visibility only (file contents, edits, and cleanup disabled)",
                    target.label()
                ),
                SMALL,
                p.fg,
            )
            .grow(1.0)
            .shrink(),
        )
        .child(
            button("btn-exit-view-as", "Exit View-as", Kind::Secondary, p)
                .on_press(move |s: &mut AppState| s.exit_view_as(&server_id)),
        );
    parent.child(banner)
}

/// Overlays account sign-in (D05) and non-localhost HTTP confirmation (D14) dialogs over `root`.
fn with_modals(mut root: El, s: &AppState, p: &Palette) -> El {
    if let Some(modal) = sign_in_modal(s, p) {
        root = root.child(modal);
    }
    if let Some(modal) = http_warning_modal(s, p) {
        root = root.child(modal);
    }
    root
}

fn sign_in_modal(s: &AppState, p: &Palette) -> Option<El> {
    let server_id = s.sign_in_server.as_deref()?;
    let server = s.config.server(server_id)?;
    let mut box_el = card(p)
        .key("signin-modal")
        .role("dialog")
        .label("Sign in")
        .w_full()
        .max_w(400.0)
        .child(para(format!("Sign in to {}", server.name), H2, p.fg))
        .child(muted(&server.address, p))
        .child(muted("Username", p))
        .child(
            field(
                "input-signin-username",
                "Username",
                "Account username",
                &s.sign_in_user,
                p,
            )
            .on_edit(|s: &mut AppState| &mut s.sign_in_user),
        )
        .child(muted("Password", p))
        .child(
            field(
                "input-signin-password",
                "Password",
                "Account password",
                &s.sign_in_pass,
                p,
            )
            .secure()
            .on_edit(|s: &mut AppState| &mut s.sign_in_pass)
            .on_submit(|s: &mut AppState, _| s.submit_sign_in()),
        );
    if let Some(err) = &s.sign_in_error {
        box_el = box_el.child(para(err.as_str(), SMALL, p.danger).key("signin-error"));
    }
    let mut actions = row().w_full().min_w(0.0).gap(8.0).flex_wrap().child(
        button("btn-cancel-signin", "Cancel", Kind::Secondary, p)
            .on_press(|s: &mut AppState| s.cancel_sign_in()),
    );
    let submit_label = if s.sign_in_busy {
        "Signing in…"
    } else {
        "Sign in"
    };
    let mut submit_btn = button("btn-submit-signin", submit_label, Kind::Primary, p);
    if !s.sign_in_busy {
        submit_btn = submit_btn.on_press(|s: &mut AppState| s.submit_sign_in());
    }
    actions = actions.child(submit_btn);
    box_el = box_el.child(actions);
    Some(
        col()
            .key("signin-modal-backdrop")
            .pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0))
            .fill(theme::rgba(0, 0, 0, 0.55))
            .items_center()
            .justify_center()
            .padding(16.0)
            .child(box_el),
    )
}

fn http_warning_modal(s: &AppState, p: &Palette) -> Option<El> {
    let action = s.pending_http_confirm.as_ref()?;
    let box_el = card(p)
        .key("http-warning-modal")
        .role("alertdialog")
        .label("Insecure HTTP connection")
        .w_full()
        .max_w(440.0)
        .child(para("Insecure HTTP connection", H2, p.danger))
        .child(para(
            format!(
                "You are about to {} {} over unencrypted HTTP. Credentials sent over non-localhost \
                 HTTP can be intercepted on the network. Use HTTPS whenever possible.",
                action.summary(),
                action.address()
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
                    button("btn-http-warn-cancel", "Cancel", Kind::Secondary, p)
                        .on_press(|s: &mut AppState| s.cancel_http_warning()),
                )
                .child(
                    button("btn-http-warn-confirm", "Continue anyway", Kind::Danger, p)
                        .on_press(|s: &mut AppState| s.confirm_http_warning()),
                ),
        );
    Some(
        col()
            .key("http-warning-backdrop")
            .pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0))
            .fill(theme::rgba(0, 0, 0, 0.65))
            .items_center()
            .justify_center()
            .padding(16.0)
            .child(box_el),
    )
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

// ---- the header --------------------------------------------------------------

/// A raised `--surface-2` pill of the header: an icon and a bold label.
/// At narrower desktop widths (`compact`, mo-ek2sys), hides the label so every command stays in reach.
fn pill_btn(
    key: &str,
    label: &str,
    mark: &'static Icon,
    on: bool,
    compact: bool,
    p: &Palette,
) -> El {
    let mut b = row()
        .key(key)
        .role("button")
        .label(label)
        .h(HEADER_BTN_H)
        .px(if compact { 10.0 } else { 12.0 })
        .gap(8.0)
        .items_center()
        .justify_center()
        .radius(RADIUS_BTN)
        .fill(if on { p.accent_tint } else { p.surface2 })
        .hover_fill(if on { p.accent_tint } else { p.surface3 })
        .motion(motion::SNAPPY)
        .child(glyph(mark, 16.0, if on { p.accent_text } else { p.fg }));
    if !compact {
        b = b.child(text(label).font(CELL_BOLD).color(p.fg));
    }
    b
}

/// The selection part of the header: "No selection", or the selected name with a way to clear.
fn selection(s: &AppState, p: &Palette) -> El {
    let v = s.cur();
    let name = v
        .selected_entry
        .as_deref()
        .filter(|_| s.tab() == Tab::Browse)
        .map(|path| {
            v.entries
                .iter()
                .find(|e| e.path == path)
                .map_or_else(|| path.to_owned(), |e| e.name.clone())
        });
    match name {
        None => row()
            .key("selbar")
            .grow(1.0)
            .min_w(0.0)
            .items_center()
            .child(line("No selection", CELL, p.muted)),
        Some(name) => row()
            .key("selbar")
            .grow(1.0)
            .min_w(0.0)
            .gap(10.0)
            .items_center()
            .child(text("1 selected").font(CELL_BOLD).color(p.fg))
            .child(line(name, CELL, p.muted).shrink())
            .child(
                tool(
                    "btn-clear-selection",
                    "Clear selection",
                    Some(&icons::CLOSE),
                    false,
                    28.0,
                    false,
                    p,
                )
                .on_press(|s: &mut AppState| s.clear_selection()),
            ),
    }
}

fn header(s: &AppState, p: &Palette, top: f32, avail_w: f32) -> El {
    let kind = s.tab();
    let compact = avail_w > 0.0 && avail_w < 680.0;
    let mut bar = row()
        .w_full()
        .h(HEADER_H - 1.0)
        .px(16.0)
        .pl(44.0)
        .gap(8.0)
        .items_center()
        .child(selection(s, p));
    if s.folder_panels() > 1 {
        bar = bar.child(
            pill_btn(
                "hdr-compare",
                "Compare panels",
                &icons::COMPARE,
                s.compare,
                compact,
                p,
            )
            .on_press(|s: &mut AppState| s.toggle_compare()),
        );
    }
    if let Some(Source::Server(id)) = &s.cur().source
        && let Some(auth) = s.server_auth(id)
    {
        match &auth.status {
            AuthStatus::SignedIn(me) => {
                let label = me.display_name().unwrap_or_else(|| "Signed in".to_owned());
                bar = bar.child(
                    pill_btn("hdr-account", &label, &icons::DEVICES, false, compact, p)
                        .on_press(|s: &mut AppState| s.set_tab(Tab::Devices)),
                );
            }
            AuthStatus::SignedOut => {
                let sid = id.clone();
                bar = bar.child(
                    pill_btn("hdr-signin", "Sign in", &icons::DEVICES, true, compact, p)
                        .on_press(move |s: &mut AppState| s.open_sign_in(&sid)),
                );
            }
            _ => {}
        }
    }
    bar = bar
        .child(
            pill_btn(
                "hdr-servers",
                "Servers",
                &icons::SERVER,
                matches!(kind, Tab::Devices | Tab::AddServer),
                compact,
                p,
            )
            .on_press(|s: &mut AppState| s.set_tab(Tab::Devices)),
        )
        .child(jobs_btn(s, p, compact));
    col().w_full().fill(p.surface).pt(top).child(
        col()
            .key("header")
            .w_full()
            .child(bar)
            .child(el().w_full().h(1.0).fill(p.border)),
    )
}

/// The Jobs button. It shows the activity of the fetches that run.
fn jobs_btn(s: &AppState, p: &Palette, compact: bool) -> El {
    let running = s.running_jobs();
    let label = if running > 0 {
        format!("Jobs {running}")
    } else {
        "Jobs".to_owned()
    };
    pill_btn(
        "hdr-jobs",
        &label,
        &icons::ACTIVITY,
        s.jobs_open,
        compact,
        p,
    )
    .on_press(|s: &mut AppState| s.jobs_open = !s.jobs_open)
}

/// The panel that the Jobs button opens: the web `aside.jobs-panel`, 20 rem wide on the right
/// beside the file panels, under the header. On a phone it fills the width under the top bar.
fn jobs_panel(s: &AppState, p: &Palette, wide: bool) -> El {
    if !s.jobs_open {
        return el();
    }
    let running = s.running_jobs();
    let count = if running > 0 {
        format!("{running} running")
    } else {
        "idle".to_owned()
    };
    let body = if running > 0 {
        "Reading files and sizes…"
    } else {
        "No jobs running."
    };
    let mut panel = col().key("jobs-card").fill(p.surface);
    if wide {
        panel = panel.h_full().min_h(0.0);
    }
    let panel = panel
        .child(
            row()
                .w_full()
                .px(16.0)
                .py(10.0)
                .gap(10.0)
                .items_center()
                .fill(p.surface2)
                .child(section_label("Jobs", p))
                .child(el().grow(1.0))
                .child(text(count.to_uppercase()).font(CELL_BOLD).color(p.fg)),
        )
        .child(
            col()
                .w_full()
                .px(16.0)
                .py(10.0)
                .gap(8.0)
                .child(
                    button(
                        "btn-jobs-status",
                        "Open jobs and status",
                        Kind::Secondary,
                        p,
                    )
                    .on_press(move |s: &mut AppState| {
                        // a drawer on a phone: it closes first, as the web does
                        if !wide {
                            s.jobs_open = false;
                        }
                        s.open_view(Tab::Jobs);
                    }),
                )
                .child(para(body, CELL, p.muted))
                .child(el().w_full().h(1.0).fill(p.border))
                .child(section_label("Live events", p))
                .child(
                    button("btn-jobs-events", "Open live events", Kind::Secondary, p).on_press(
                        move |s: &mut AppState| {
                            if !wide {
                                s.jobs_open = false;
                            }
                            s.open_view(Tab::Events);
                        },
                    ),
                )
                .child(para(
                    "The live event stream is not connected in this app yet.",
                    SMALL,
                    p.muted,
                )),
        );
    if !wide {
        panel.w_full()
    } else {
        row()
            .h_full()
            .min_h(0.0)
            .child(el().w(1.0).h_full().fill(p.border))
            .child(panel.w(theme::JOBS_PANEL_WIDTH))
    }
}

// ---- the phone chrome --------------------------------------------------------

fn top_bar(s: &AppState, p: &Palette, top: f32) -> El {
    let kind = s.tab();
    let mut right = row().gap(2.0).items_center();
    if s.folder_panels() > 1 {
        right = right.child(
            tool(
                "hdr-compare",
                "Compare panels",
                Some(&icons::COMPARE),
                false,
                TOUCH,
                s.compare,
                p,
            )
            .on_press(|s: &mut AppState| s.toggle_compare()),
        );
    }
    right = right
        .child(
            tool(
                "hdr-servers",
                "Servers",
                Some(&icons::SERVER),
                false,
                TOUCH,
                matches!(kind, Tab::Devices | Tab::AddServer),
                p,
            )
            .on_press(|s: &mut AppState| s.set_tab(Tab::Devices)),
        )
        .child(
            tool(
                "hdr-jobs",
                "Jobs",
                Some(&icons::ACTIVITY),
                false,
                TOUCH,
                s.jobs_open || s.any_busy(),
                p,
            )
            .on_press(|s: &mut AppState| s.jobs_open = !s.jobs_open),
        );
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
                        "Menu",
                        Some(&icons::MENU),
                        false,
                        TOUCH,
                        s.drawer_open,
                        p,
                    )
                    .on_press(|s: &mut AppState| s.toggle_drawer()),
                )
                .child(el().grow(1.0))
                .child(glyph(&icons::MARK, 22.0, p.fg).key("brand-mark"))
                .child(el().grow(1.0))
                .child(right),
        )
        .child(el().w_full().h(1.0).fill(p.border))
}

/// The label of a panel in the strip of a phone: its number and what it shows.
fn panel_label(s: &AppState, n: usize, tab: &TabEntry) -> String {
    let name = match tab.kind {
        Tab::Pressure => "Live disks".to_owned(),
        Tab::Browse | Tab::Cleanup => tab_title(s, tab.id, Tab::Browse),
        other => other.label().to_owned(),
    };
    format!("{n}. {name}")
}

/// The tabs of the open panels, when a phone has more than one. A press shows that panel.
fn panel_strip(s: &AppState, p: &Palette) -> El {
    if s.ws.panels.len() < 2 {
        return el();
    }
    let mut strip = row()
        .key("panel-strip")
        .w_full()
        .h(48.0)
        .px(8.0)
        .gap(6.0)
        .items_center()
        .scroll_x();
    for (i, id) in s.ws.panel_order().into_iter().enumerate() {
        let Some(tab) = s.ws.panel(id).and_then(Panel::active_tab) else {
            continue;
        };
        let on = s.ws.focus == id;
        strip = strip.child(
            row()
                .key(format!("pstrip-{id}"))
                .role("tab")
                .label(panel_label(s, i + 1, tab))
                .h(38.0)
                .px(14.0)
                .items_center()
                .radius(RADIUS_BTN)
                .fill(if on { p.accent_tint } else { p.surface })
                .border(1.0, if on { p.accent_line } else { p.border })
                .motion(motion::SNAPPY)
                .on_press(move |s: &mut AppState| s.focus_panel(id))
                .child(text(panel_label(s, i + 1, tab)).font(CELL_BOLD).color(p.fg)),
        );
    }
    strip
}

/// An error or a drag hint on a phone, which has no status line in view.
fn phone_note(s: &AppState, p: &Palette) -> Option<El> {
    let msg = s.last_error.as_ref().or(s.config_error.as_ref())?;
    Some(
        row()
            .key("phone-note")
            .w_full()
            .px(16.0)
            .py(6.0)
            .child(para(msg.as_str(), SMALL, p.danger).grow(1.0).shrink()),
    )
}

// ---- the panel tree --------------------------------------------------------

fn workspace(
    s: &AppState,
    p: &Palette,
    node: &Node,
    suffix: &BTreeMap<TabId, String>,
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
            let a = workspace(s, p, first, suffix, phone)
                .grow(*ratio)
                .min_w(0.0)
                .min_h(0.0);
            let b = workspace(s, p, second, suffix, phone)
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

/// `root` with the open toolbar menu over the whole window, and a backdrop under the card that
/// closes the menu on any press outside it.
fn with_menu(root: El, s: &AppState, cx: &Cx<AppState>, p: &Palette, phone: bool) -> El {
    let root = match panelbar::menu_backdrop(s) {
        Some(back) => root.child(back),
        None => root,
    };
    match panelbar::menu_overlay(s, cx, p, phone) {
        Some(menu) => root.child(menu),
        None => root,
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
    let active = s.ws.focus == id;
    let mut out = col()
        .key(format!("panel-{id}"))
        .w_full()
        .min_w(0.0)
        .min_h(0.0)
        .h_full()
        .fill(p.surface)
        .radius(RADIUS)
        // the active panel has a crisp 2 point accent outline; the others a quiet hairline
        .border(1.0, p.border)
        .clip_rounded(RADIUS)
        .on_press(move |s: &mut AppState| s.focus_panel(id));
    if tab.kind != Tab::Browse || !crate::side_panel::replaces_list(&c) {
        out = out.child(panelbar::panel_bar(&c, panel, tab.kind, p));
    }
    let out = out.child(body);
    let out = if active {
        // the active outline is an overlay: nothing inside the panel can paint over it
        out.child(
            el().key(format!("outline-{id}"))
                .pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0))
                .radius(RADIUS)
                .border(2.0, p.accent),
        )
    } else {
        out
    };
    let tid = tab.id;
    let out = if tab.kind == Tab::Browse {
        out.on_key_preview(move |s: &mut AppState, key, _| {
            if key.key == Key::Enter && key.mods.alt && !key.mods.ctrl && !key.mods.cmd {
                s.focus_tab(tid);
                s.toggle_pane(Pane::Properties);
                return true;
            }
            false
        })
    } else {
        out
    };
    if phone { out.grow(1.0) } else { out }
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
