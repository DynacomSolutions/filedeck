//! The update banner of the desktop shell and the update block of Settings, About.

use rune::{El, col, el, row, text};

use crate::icons::{self, glyph};
use crate::state::{AppState, Banner, UpdateStatus};
use crate::theme::{self, CELL, CELL_BOLD, Palette, RADIUS_BTN, TOOL_H, TOUCH};
use crate::ui::{Tcx, dot, muted, para, tool};
use crate::updater::MANUAL_UPDATE_NOTE;

/// A compact button with an accent fill, for the main step of the banner.
fn primary(key: &str, label: &str, p: &Palette) -> El {
    row()
        .key(key)
        .role("button")
        .label(label)
        .h(TOOL_H)
        .px(12.0)
        .radius(RADIUS_BTN)
        .fill(p.accent_fill)
        .border(1.0, p.accent_fill)
        .items_center()
        .justify_center()
        .child(text(label).font(CELL_BOLD).color(p.on_accent))
}

fn ghost(key: &str, label: &str, p: &Palette) -> El {
    tool(key, label, None, true, TOOL_H, false, p)
}

/// The strip under the header: a new version, the progress of an install, or its error.
/// `None` when there is nothing to say.
pub(crate) fn banner(s: &AppState, p: &Palette) -> Option<El> {
    let state = s.update_banner()?;
    let (failed, message, buttons) = match state {
        Banner::Available(info) => {
            let mut buttons = Vec::new();
            let message = if info.can_install() {
                buttons.push(
                    primary("btn-update-now", "Update now", p)
                        .on_press(|s: &mut AppState| s.start_update()),
                );
                format!("FileDeck {} is available", info.version)
            } else {
                format!(
                    "FileDeck {} is available. {MANUAL_UPDATE_NOTE}",
                    info.version
                )
            };
            buttons.push(
                ghost("btn-update-dismiss", "Dismiss", p)
                    .on_press(|s: &mut AppState| s.dismiss_update()),
            );
            (false, message, buttons)
        }
        Banner::Working(stage) => (false, AppState::stage_text(stage).to_owned(), Vec::new()),
        Banner::Failed { message, can_retry } => {
            let mut buttons = Vec::new();
            if can_retry {
                buttons.push(
                    primary("btn-update-retry", "Retry", p)
                        .on_press(|s: &mut AppState| s.retry_update()),
                );
            }
            buttons.push(
                ghost("btn-update-dismiss", "Dismiss", p)
                    .on_press(|s: &mut AppState| s.dismiss_update()),
            );
            (true, message, buttons)
        }
    };
    let (fill, edge, tint) = if failed {
        (p.surface2, p.danger, p.danger)
    } else {
        (p.accent_tint, p.accent_line, p.accent)
    };
    let mut strip = row()
        .key("update-banner")
        .w_full()
        .min_w(0.0)
        .min_h(TOOL_H + 12.0)
        .px(12.0)
        .py(6.0)
        .gap(10.0)
        .wrap()
        .items_center()
        .radius(RADIUS_BTN)
        .fill(fill)
        .border(1.0, edge)
        .child(if failed {
            dot(tint)
        } else {
            glyph(&icons::DOWNLOAD, 16.0, tint)
        })
        .child(para(message, CELL, p.fg).grow(1.0).shrink());
    if !buttons.is_empty() {
        let mut actions = row().gap(8.0).wrap().items_center();
        for b in buttons {
            actions = actions.child(b);
        }
        strip = strip.child(actions);
    }
    Some(
        col()
            .w_full()
            .px(theme::GUTTER)
            .pt(theme::GUTTER)
            .child(strip),
    )
}

/// The update block of Settings, About: the running version, the status and the button.
pub(crate) fn about(c: &Tcx, p: &Palette, mut card_body: El) -> El {
    let s = c.s;
    if !s.can_update() {
        return card_body;
    }
    let status = s.update_text();
    let failed = matches!(s.update.status, UpdateStatus::Failed { .. });
    card_body = card_body.child(
        row()
            .key(c.k("update-status"))
            .w_full()
            .gap(8.0)
            .items_center()
            .child(dot(if failed {
                p.danger
            } else if matches!(s.update.status, UpdateStatus::Available(_)) {
                p.accent
            } else {
                p.ok
            }))
            .child(
                para(status, CELL, if failed { p.danger } else { p.fg })
                    .grow(1.0)
                    .shrink(),
            ),
    );
    if let UpdateStatus::Available(info) = &s.update.status
        && !info.can_install()
    {
        card_body = card_body.child(muted(MANUAL_UPDATE_NOTE, p));
    }
    let button = match &s.update.status {
        UpdateStatus::Available(info) if info.can_install() => Some(
            crate::ui::button(
                &c.k("btn-update-now"),
                "Update now",
                crate::ui::Kind::Primary,
                p,
            )
            .on_press(crate::ui::act(c.tid, |s: &mut AppState| s.start_update())),
        ),
        UpdateStatus::Checking | UpdateStatus::Working(..) => None,
        UpdateStatus::Failed {
            info: Some(info), ..
        } if info.can_install() => Some(
            crate::ui::button(
                &c.k("btn-update-retry"),
                "Retry",
                crate::ui::Kind::Primary,
                p,
            )
            .on_press(crate::ui::act(c.tid, |s: &mut AppState| s.retry_update())),
        ),
        _ => Some(
            crate::ui::button(
                &c.k("btn-update-check"),
                "Check for updates",
                crate::ui::Kind::Secondary,
                p,
            )
            .on_press(crate::ui::act(c.tid, |s: &mut AppState| {
                s.check_for_updates(true);
            })),
        ),
    };
    match (button, &s.update.status) {
        (Some(b), _) => card_body.child(row().w_full().child(b)),
        (None, UpdateStatus::Checking) => card_body.child(el().h(TOUCH)),
        (None, _) => card_body.child(el().h(0.0)),
    }
}
