//! The state of the in-app update of the desktop app.
//!
//! One check runs at start. The user can run another from Settings. When a newer release has
//! a package for this platform, "Update now" downloads it, checks its SHA-256 digest and
//! installs it ([`crate::updater`]). A phone never checks: the store updates it.

use std::sync::Arc;

use super::AppState;
use crate::updater::{NoUpdater, Stage, UpdateInfo, Updater};
use crate::worker::{Job, Payload};

/// Where the update stands.
#[derive(Debug, Clone, PartialEq)]
pub enum UpdateStatus {
    /// No check has finished yet.
    Unchecked,
    Checking,
    UpToDate,
    /// A newer release exists.
    Available(UpdateInfo),
    /// An install runs.
    Working(UpdateInfo, Stage),
    /// A check or an install failed. `info` is set after a failed install, so Retry installs again.
    Failed {
        message: String,
        info: Option<UpdateInfo>,
    },
}

pub struct UpdateModel {
    pub status: UpdateStatus,
    /// The version whose banner the user closed.
    pub dismissed: Option<String>,
    /// True when the user asked for the running check, so its answer always shows.
    pub manual: bool,
    /// True when an install finished and this app must quit so the new one can take over.
    pub quit: bool,
    pub(crate) updater: Arc<dyn Updater>,
}

impl Default for UpdateModel {
    fn default() -> Self {
        Self {
            status: UpdateStatus::Unchecked,
            dismissed: None,
            manual: false,
            quit: false,
            updater: Arc::new(NoUpdater),
        }
    }
}

/// What the banner shows.
#[derive(Debug, Clone, PartialEq)]
pub enum Banner {
    Available(UpdateInfo),
    Checking,
    Working(Stage),
    Failed { message: String, can_retry: bool },
}

impl AppState {
    pub fn set_updater(&mut self, updater: Arc<dyn Updater>) {
        self.update.updater = updater;
    }

    /// Gives this window its updater. Only the first window of a start makes the quiet check,
    /// so a torn-off window never repeats it. Every window can still check by hand.
    pub fn start_updates(&mut self, updater: Arc<dyn Updater>, first_window: bool) {
        self.set_updater(updater);
        if first_window {
            self.check_for_updates(false);
        }
    }

    /// True when this app updates itself: a desktop, never a phone.
    pub fn can_update(&self) -> bool {
        !self.is_mobile()
    }

    /// Asks the releases for a newer app. `manual` is true when the user pressed the button.
    pub fn check_for_updates(&mut self, manual: bool) {
        if !self.can_update() {
            return;
        }
        if matches!(
            self.update.status,
            UpdateStatus::Checking | UpdateStatus::Working(..)
        ) {
            if manual {
                self.update.manual = true;
            }
            return;
        }
        self.update.status = UpdateStatus::Checking;
        self.update.manual = manual;
        let job = Job::UpdateCheck {
            updater: self.update.updater.clone(),
            running: crate::ui::version().to_owned(),
        };
        self.send(0, job);
    }

    /// Downloads and installs the release that is on offer. Needs a package for this platform.
    pub fn start_update(&mut self) {
        let info = match &self.update.status {
            UpdateStatus::Available(info) => info.clone(),
            UpdateStatus::Failed {
                info: Some(info), ..
            } => info.clone(),
            _ => return,
        };
        if !self.can_update() {
            return;
        }
        if !info.can_install() {
            self.update.status = UpdateStatus::Failed {
                message: crate::updater::MANUAL_UPDATE_NOTE.to_owned(),
                info: Some(info),
            };
            return;
        }
        self.update.status = UpdateStatus::Working(info.clone(), Stage::Downloading);
        let job = Job::UpdateInstall {
            updater: self.update.updater.clone(),
            info,
        };
        self.send(0, job);
    }

    /// Hides the banner for this version. A failed check goes back to idle.
    pub fn dismiss_update(&mut self) {
        match std::mem::replace(&mut self.update.status, UpdateStatus::Unchecked) {
            UpdateStatus::Available(info) => {
                self.update.dismissed = Some(info.version.clone());
                self.update.status = UpdateStatus::Available(info);
            }
            UpdateStatus::Failed {
                info: Some(info), ..
            } => {
                self.update.dismissed = Some(info.version.clone());
                self.update.status = UpdateStatus::Available(info);
            }
            busy @ (UpdateStatus::Checking | UpdateStatus::Working(..)) => {
                self.update.status = busy;
            }
            _ => {}
        }
        self.update.manual = false;
    }

    /// Runs the step that failed again.
    pub fn retry_update(&mut self) {
        match &self.update.status {
            UpdateStatus::Failed { info: Some(_), .. } => self.start_update(),
            UpdateStatus::Failed { info: None, .. } => self.check_for_updates(true),
            _ => {}
        }
    }

    /// The banner on screen, if any. A background check that finds nothing or fails stays silent.
    pub fn update_banner(&self) -> Option<Banner> {
        if !self.can_update() {
            return None;
        }
        match &self.update.status {
            UpdateStatus::Available(info)
                if self.update.dismissed.as_deref() != Some(info.version.as_str()) =>
            {
                Some(Banner::Available(info.clone()))
            }
            UpdateStatus::Checking if self.update.manual => Some(Banner::Checking),
            UpdateStatus::Working(_, stage) => Some(Banner::Working(*stage)),
            UpdateStatus::Failed { message, info } if info.is_some() || self.update.manual => {
                Some(Banner::Failed {
                    message: message.clone(),
                    can_retry: info.as_ref().is_none_or(UpdateInfo::can_install),
                })
            }
            _ => None,
        }
    }

    /// The progress text of a stage.
    pub fn stage_text(stage: Stage) -> &'static str {
        match stage {
            Stage::Downloading => "Downloading...",
            Stage::Verifying => "Verifying SHA-256...",
            Stage::Installing => "Installing and restarting...",
        }
    }

    /// The status line of Settings, About.
    pub fn update_text(&self) -> String {
        match &self.update.status {
            UpdateStatus::Unchecked => "Not checked yet".to_owned(),
            UpdateStatus::Checking => "Checking...".to_owned(),
            UpdateStatus::UpToDate => "Up to date".to_owned(),
            UpdateStatus::Available(info) => format!("FileDeck {} is available", info.version),
            UpdateStatus::Working(_, stage) => Self::stage_text(*stage).to_owned(),
            UpdateStatus::Failed { message, .. } => message.clone(),
        }
    }

    /// Takes one answer of the update worker. False when the payload is not an update answer.
    pub(crate) fn apply_update(&mut self, payload: &Payload) -> bool {
        match payload {
            Payload::UpdateChecked(result) => {
                if !matches!(self.update.status, UpdateStatus::Checking) {
                    // an install runs: its state stays
                    return true;
                }
                self.update.status = match result {
                    Ok(Some(info)) => {
                        if self.update.manual
                            && self.update.dismissed.as_deref() == Some(info.version.as_str())
                        {
                            // the user asked again: show it again
                            self.update.dismissed = None;
                        }
                        UpdateStatus::Available(info.clone())
                    }
                    Ok(None) => UpdateStatus::UpToDate,
                    Err(message) => UpdateStatus::Failed {
                        message: message.clone(),
                        info: None,
                    },
                };
                true
            }
            Payload::UpdateStage(stage) => {
                if let UpdateStatus::Working(info, _) = &self.update.status {
                    self.update.status = UpdateStatus::Working(info.clone(), *stage);
                }
                true
            }
            Payload::UpdateDone(result) => {
                let info = match &self.update.status {
                    UpdateStatus::Working(info, _) => Some(info.clone()),
                    _ => None,
                };
                match result {
                    // the new app is ready: this one quits and the helper starts the new one
                    Ok(()) => self.update.quit = true,
                    Err(message) => {
                        self.update.status = UpdateStatus::Failed {
                            message: message.clone(),
                            info,
                        };
                    }
                }
                true
            }
            _ => false,
        }
    }
}
