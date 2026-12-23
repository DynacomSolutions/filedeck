use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use fd_client::share_link::{SHARE_INACTIVE, ShareLink};

use crate::share_qr::SharePanel;
use crate::worker::Job;
use crate::workspace::TabId;

use super::{AppState, Tab, TextEdit};

impl AppState {
    pub fn open_share_panel(&mut self, server_id: &str, node: Option<&str>) {
        let Some(server) = self.config.server(server_id) else {
            return;
        };
        let link = ShareLink::new(node.unwrap_or(&server.name), &server.address, node)
            .map_err(|error| error.to_string())
            .and_then(SharePanel::new);
        self.set_tab(Tab::Devices);
        self.vm().share_panel = Some(link);
    }

    pub(crate) fn close_share_panel(&mut self) {
        self.vm().share_panel = None;
    }

    pub(crate) fn copy_share_details(&mut self, details: String, tx: &mut rune::Tx) {
        #[cfg(target_os = "ios")]
        {
            let _ = tx;
            self.ios_share_copy = Some(details);
        }
        #[cfg(not(target_os = "ios"))]
        tx.copy(details);
    }

    pub(crate) fn imported_share_expiry(&self) -> Option<u64> {
        self.imported_link
            .as_ref()?
            .credential()
            .map(|credential| credential.expires_at)
    }

    pub(crate) fn has_active_qr_scan(&self) -> bool {
        self.qr_scan.is_some()
    }

    #[cfg(test)]
    pub(crate) fn qr_scan_serial(&self) -> Option<u64> {
        self.qr_scan.as_ref().map(|(_, serial, _)| *serial)
    }

    pub(crate) fn qr_scan_active(&self, tab: TabId) -> bool {
        self.qr_scan
            .as_ref()
            .is_some_and(|(target, _, _)| *target == tab)
    }

    pub(super) fn cancel_qr_scan(&mut self) {
        if let Some((_, _, cancel)) = self.qr_scan.take() {
            cancel.store(true, Ordering::Relaxed);
        }
    }

    pub(crate) fn open_qr_file_picker(&mut self, serial: u64, tx: &mut rune::Tx) {
        tx.pick_file(
            rune::FileDialogOptions::default().filter("Images", &["png", "jpg", "jpeg", "webp"]),
            move |s: &mut Self, result, _| {
                s.qr_file_selected(serial, result.map_err(|error| error.to_string()));
            },
        );
    }

    pub(crate) fn begin_qr_scan(&mut self, tx: &mut rune::Tx) {
        let tab = self.cur_id();
        if self.tab() != Tab::AddServer || self.qr_scan_active(tab) {
            return;
        }
        self.qr_serial = self.qr_serial.wrapping_add(1);
        let serial = self.qr_serial;
        self.cancel_qr_scan();
        self.qr_scan = Some((tab, serial, Arc::new(AtomicBool::new(false))));
        self.form_error = None;
        #[cfg(target_os = "ios")]
        {
            let _ = tx;
            self.ios_qr_picker = Some(serial);
        }
        #[cfg(target_os = "android")]
        {
            let launched = crate::config::config_dir(&crate::config::DirEnv::system())
                .is_some_and(|dir| crate::mobile::request_qr_scan(&dir, serial).is_ok());
            if !launched {
                self.open_qr_file_picker(serial, tx);
            }
        }
        #[cfg(not(any(target_os = "ios", target_os = "android")))]
        self.open_qr_file_picker(serial, tx);
    }

    pub(crate) fn apply_android_qr_reply(
        &mut self,
        reply: crate::mobile::QrScanReply,
        tx: &mut rune::Tx,
    ) {
        let Some((tab, current, _)) = self.qr_scan.as_ref().cloned() else {
            return;
        };
        if reply.serial() != current {
            return;
        }
        match reply {
            crate::mobile::QrScanReply::Code { serial, value } => {
                let decoded = ShareLink::decode(&value).map_err(|error| error.to_string());
                self.apply_qr_scan(tab, serial, decoded);
            }
            crate::mobile::QrScanReply::Photo { serial } => {
                self.open_qr_file_picker(serial, tx);
            }
            crate::mobile::QrScanReply::Cancelled { .. } => {
                self.qr_scan = None;
            }
            crate::mobile::QrScanReply::Error { serial, message } => {
                self.apply_qr_scan(tab, serial, Err(message));
            }
        }
    }

    pub(crate) fn qr_file_selected(
        &mut self,
        serial: u64,
        result: Result<Option<rune::FileHandle>, String>,
    ) {
        let Some((tab, current, cancel)) = self.qr_scan.clone() else {
            return;
        };
        if serial != current {
            return;
        }
        match result {
            Ok(Some(file)) => self.send(
                tab,
                Job::ScanQr {
                    serial,
                    file,
                    cancel,
                },
            ),
            Ok(None) => self.qr_scan = None,
            Err(error) => self.apply_qr_scan(tab, serial, Err(error)),
        }
    }

    pub(super) fn apply_qr_scan(
        &mut self,
        tab: TabId,
        serial: u64,
        result: Result<ShareLink, String>,
    ) {
        if !self
            .qr_scan
            .as_ref()
            .is_some_and(|(target, current, _)| (*target, *current) == (tab, serial))
        {
            return;
        }
        self.qr_scan = None;
        if !self
            .ws
            .tab(tab)
            .is_some_and(|entry| entry.kind == Tab::AddServer)
        {
            return;
        }
        match result {
            Ok(link) => {
                let current = self.server_address.text.trim();
                let previous = self
                    .imported_link
                    .as_ref()
                    .filter(|previous| previous.url() == current)
                    .map(|previous| previous.base_url().to_owned())
                    .or_else(|| {
                        let address = super::normalise_address(current).ok()?;
                        ShareLink::canonical_base_url(&address).ok()
                    });
                if previous.as_deref() != Some(link.base_url())
                    && (!self.server_token.text.is_empty()
                        || !self.server_agent_token.text.is_empty()
                        || self.server_share_local)
                {
                    self.server_token = TextEdit::new("");
                    self.server_agent_token = TextEdit::new("");
                    self.server_share_local = false;
                    self.qr_credentials_cleared = true;
                }
                self.server_name = TextEdit::new(link.name());
                self.server_address = TextEdit::new(link.url());
                if let Some(credential) = link.credential() {
                    self.server_token = TextEdit::new(&credential.token);
                    self.server_agent_token = TextEdit::new("");
                    self.server_share_local = false;
                }
                self.form_error = link
                    .credential()
                    .filter(|credential| credential.expired())
                    .map(|_| SHARE_INACTIVE.to_owned());
                self.imported_link = Some(link);
            }
            Err(error) => self.form_error = Some(error),
        }
    }

    #[cfg(target_os = "ios")]
    pub fn take_ios_qr_picker(&mut self) -> Option<u64> {
        self.ios_qr_picker.take()
    }

    #[cfg(target_os = "ios")]
    pub fn take_ios_share_copy(&mut self) -> Option<String> {
        self.ios_share_copy.take()
    }

    #[cfg(target_os = "ios")]
    pub fn ios_qr_image(&mut self, serial: u64, image: Option<Vec<u8>>, failed: bool) {
        let result = if failed {
            Err("Could not read the selected image.".to_owned())
        } else {
            Ok(image.map(|bytes| rune::FileHandle::from_bytes("photo.jpg", bytes)))
        };
        self.qr_file_selected(serial, result);
    }

    #[cfg(any(target_os = "ios", test))]
    pub fn ios_qr_code(&mut self, serial: u64, value: &str) -> bool {
        if let Some((tab, current, _)) = self.qr_scan.as_ref()
            && serial == *current
            && let Ok(link) = ShareLink::decode(value)
        {
            self.apply_qr_scan(*tab, serial, Ok(link));
            return true;
        }
        false
    }

    #[cfg(target_os = "ios")]
    pub fn ios_qr_image_too_large(&mut self, serial: u64) {
        self.qr_file_selected(
            serial,
            Err("Choose an image file of 16 MiB or less.".to_owned()),
        );
    }

    #[cfg(target_os = "ios")]
    pub fn ios_qr_image_unsupported(&mut self, serial: u64) {
        self.qr_file_selected(serial, Err(crate::share_qr::UNSUPPORTED_PHOTO.to_owned()));
    }

    #[cfg(target_os = "ios")]
    pub fn ios_qr_camera_unavailable(&mut self, serial: u64) {
        self.qr_file_selected(
            serial,
            Err("The camera is unavailable. Choose a photo or file to scan a QR code.".to_owned()),
        );
    }
}
