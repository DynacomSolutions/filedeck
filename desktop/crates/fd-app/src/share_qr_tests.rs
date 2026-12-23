use std::io::Cursor;
use std::path::Path;
use std::sync::{Arc, Mutex};

use fd_client::MockBackend;
use fd_client::share_link::ShareLink;
use qrcode::QrCode;
use rune::{Env, FileHandle, Runtime, TextEdit};

use crate::config::ConfigStore;
use crate::local::DeviceInfo;
use crate::state::Endpoint;
use crate::worker::Jobs;
use crate::{AppState, Tab, view};

const HUB: &str = "https://files.office.example.com:8080";

fn runtime() -> Runtime<AppState> {
    let s = crate::shots_tests::state(Path::new("/"), false, false);
    let mut rt = Runtime::new(s, view, (1440.0, 900.0), Env::new(false, 1.0));
    rt.frame(0.0);
    rt
}

fn tap(rt: &mut Runtime<AppState>, key: &str) {
    let (x, y) = rt.find(key).unwrap_or_else(|| panic!("{key} missing"));
    rt.pointer_down(x, y);
    rt.pointer_up(x, y);
    rt.frame(1.0 / 60.0);
    rt.frame(1.0 / 60.0);
}

fn qr_file(node: &str, hub: &str) -> Result<FileHandle, Box<dyn std::error::Error>> {
    let link = ShareLink::new(node, hub, Some(node))?;
    let code = QrCode::new(link.encode().as_bytes())?;
    let mut png = Cursor::new(Vec::new());
    crate::share_qr::render(&code, 6, 0, 255).write_to(&mut png, image::ImageFormat::Png)?;
    Ok(FileHandle::from_bytes("qr.png", png.into_inner()))
}

#[test]
fn shares_from_the_sidebar_and_copies_only_the_public_details() {
    let mut rt = runtime();
    let clipboard = rune::clipboard::memory();
    rt.use_clipboard(&clipboard);
    tap(&mut rt, "side-share-server-1-");
    assert!(rt.find("share-qr").is_some());
    tap(&mut rt, "btn-copy-share");
    assert_eq!(
        clipboard.text().as_ref().map(|text| text.as_str()),
        Some("Office server\nhttps://files.office.example.com:8080/"),
    );
    tap(&mut rt, "btn-close-share");
    assert!(rt.find("share-qr").is_none());
    tap(&mut rt, "side-share-server-1-node-b");
    tap(&mut rt, "btn-copy-share");
    assert_eq!(
        clipboard.text().as_ref().map(|text| text.as_str()),
        Some("node-b\nhttps://files.office.example.com:8080/devices/~node-b"),
    );
}

#[test]
fn confirms_new_device_shares_and_reuses_a_saved_hub() -> Result<(), Box<dyn std::error::Error>> {
    let mut rt = runtime();
    for (hub, count) in [(HUB, 1), ("https://other.example/filedeck", 2)] {
        tap(&mut rt, "btn-add-server-side");
        tap(&mut rt, "btn-add-by-qr");
        rt.resolve_file_dialog_handle(Some(qr_file("node-b", hub)?))?;
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.state.tab(), Tab::AddServer);
        assert_eq!(rt.state.server_name.text, "node-b");
        assert_eq!(
            rt.state.server_address.text,
            format!("{hub}/devices/~node-b")
        );
        assert!(rt.state.server_token.text.is_empty());
        tap(&mut rt, "btn-save-server");
        assert_eq!(rt.state.config.servers.len(), count);
        assert_eq!(rt.state.config.servers[count - 1].address, hub);
        assert_eq!(rt.state.tab(), Tab::Browse);
        assert_eq!(rt.state.cur().selected_node.as_deref(), Some("node-b"));
    }
    Ok(())
}

#[test]
fn scan_clears_old_credentials_and_waits_for_confirmation() -> Result<(), Box<dyn std::error::Error>>
{
    let dir = std::env::temp_dir().join(format!("fd-qr-confirm-{}", std::process::id()));
    let store = ConfigStore::at(&dir);
    let path = store.path().ok_or("missing config path")?.to_owned();
    let endpoints = Arc::new(Mutex::new(Vec::<Endpoint>::new()));
    let recorded = endpoints.clone();
    let state = AppState::new(
        Arc::new(move |endpoint| {
            recorded
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .push(endpoint.clone());
            Arc::new(MockBackend::sample())
        }),
        store,
        Jobs::inline(),
        Arc::new(crate::sharing::fake::FakeHost::default()),
        DeviceInfo {
            name: "test-device".to_owned(),
            platform: "Linux".to_owned(),
        },
    );
    let mut rt = Runtime::new(state, view, (1440.0, 900.0), Env::new(false, 1.0));
    rt.frame(0.0);
    tap(&mut rt, "btn-add-server-side");
    rt.state.server_address = TextEdit::new("https://old.example");
    rt.state.server_token = TextEdit::new("old-access-token");
    rt.state.server_agent_token = TextEdit::new("old-agent-token");
    rt.state.server_share_local = true;
    tap(&mut rt, "btn-add-by-qr");
    let hub = "https://new.example/filedeck";
    rt.resolve_file_dialog_handle(Some(qr_file("node-b", hub)?))?;
    rt.frame(1.0 / 60.0);
    assert!(rt.find("qr-credentials-cleared").is_some());
    assert!(rt.state.server_token.text.is_empty());
    assert!(rt.state.server_agent_token.text.is_empty());
    assert!(!rt.state.server_share_local);
    assert!(
        endpoints
            .lock()
            .map_err(|_| "connector lock poisoned")?
            .is_empty()
    );
    assert!(!dir.exists(), "scan wrote settings before confirmation");

    tap(&mut rt, "btn-save-server");
    let endpoints = endpoints.lock().map_err(|_| "connector lock poisoned")?;
    assert!(!endpoints.is_empty());
    assert!(
        endpoints
            .iter()
            .all(|endpoint| endpoint.address == hub && endpoint.token.is_none())
    );
    assert!(path.is_file());
    let config = ConfigStore::at(&dir).load();
    assert_eq!(config.servers.len(), 1);
    assert_eq!(config.servers[0].address, hub);
    assert!(config.servers[0].token.is_empty());
    assert!(config.servers[0].agent_token.is_none());
    assert!(!config.servers[0].share_local);
    std::fs::remove_dir_all(dir)?;
    Ok(())
}

#[test]
fn camera_keeps_the_scan_active_until_rust_accepts_a_link() {
    let mut rt = runtime();
    tap(&mut rt, "btn-add-server-side");
    tap(&mut rt, "btn-add-by-qr");
    let serial = 1;
    assert!(!rt.state.ios_qr_code(serial, "unrelated text"));
    assert!(!rt.state.ios_qr_code(serial, "https://user@hub.example"));
    assert!(rt.state.qr_scan_active(rt.state.cur_id()));
    assert!(rt.state.ios_qr_code(serial, "https://hub.example/filedeck"));
    assert!(!rt.state.qr_scan_active(rt.state.cur_id()));
    assert_eq!(
        rt.state.server_address.text,
        "https://hub.example/filedeck/"
    );
}

#[test]
fn scan_preserves_credentials_for_the_same_canonical_hub_and_path()
-> Result<(), Box<dyn std::error::Error>> {
    let mut rt = runtime();
    tap(&mut rt, "btn-add-server-side");
    rt.state.server_address = TextEdit::new("HTTPS://Hub.Example:443/filedeck/");
    rt.state.server_token = TextEdit::new("existing-access");
    rt.state.server_agent_token = TextEdit::new("existing-agent");
    rt.state.server_share_local = true;
    for (base, saved) in [
        ("https://hub.example/filedeck", true),
        ("https://hub.example/other", false),
    ] {
        tap(&mut rt, "btn-add-by-qr");
        rt.resolve_file_dialog_handle(Some(qr_file("node-b", base)?))?;
        rt.frame(1.0 / 60.0);
        assert_eq!(rt.state.server_share_local, saved);
        assert_eq!(
            rt.state.server_token.text,
            if saved { "existing-access" } else { "" }
        );
        assert_eq!(
            rt.state.server_agent_token.text,
            if saved { "existing-agent" } else { "" }
        );
        assert_eq!(rt.find("qr-credentials-cleared").is_none(), saved);
    }
    Ok(())
}

#[test]
fn reports_a_bad_image_and_drops_a_late_picker_response() -> Result<(), Box<dyn std::error::Error>>
{
    let mut rt = runtime();
    tap(&mut rt, "btn-add-server-side");
    tap(&mut rt, "btn-add-by-qr");
    rt.resolve_file_dialog_handle(Some(FileHandle::from_bytes("bad.png", b"bad")))?;
    rt.frame(1.0 / 60.0);
    assert!(rt.state.form_error.is_some());
    assert!(rt.state.server_address.text.is_empty());

    tap(&mut rt, "btn-add-by-qr");
    rt.state.cancel_add_server();
    rt.state.open_add_server();
    rt.resolve_file_dialog_handle(Some(qr_file("node-a", HUB)?))?;
    rt.frame(1.0 / 60.0);
    assert!(rt.state.server_address.text.is_empty());
    Ok(())
}

#[test]
fn scans_a_token_and_saves_it_for_the_confirmed_server() -> Result<(), Box<dyn std::error::Error>> {
    let token = format!("fds_{}", "A".repeat(43));
    let payload = format!(
        "filedeck://add?v=2&name=Office&url=https%3A%2F%2Fnew.example%2F&token={token}&expires=8640000000000000"
    );
    let link = ShareLink::decode(&payload)?;
    assert_eq!(link.encode(), payload);
    assert!(!format!("{link:?}").contains(&token));
    assert!(ShareLink::decode(&payload.replace("https", "http")).is_err());
    let mut rt = runtime();
    tap(&mut rt, "btn-add-server-side");
    tap(&mut rt, "btn-add-by-qr");
    let serial = 1;
    assert!(rt.state.ios_qr_code(serial, &payload));
    assert_eq!(
        rt.state.imported_share_expiry(),
        Some(8_640_000_000_000_000)
    );
    assert_eq!(rt.state.config.servers.len(), 1);
    rt.state.server_address = TextEdit::new("https://wrong.example/");
    rt.state.submit_server();
    assert_eq!(rt.state.config.servers.len(), 1);
    assert!(rt.state.form_error.is_some());
    rt.state.server_address = TextEdit::new(link.url());
    rt.state.submit_server();
    let saved = rt.state.config.servers.last().ok_or("missing server")?;
    assert_eq!(saved.address, "https://new.example");
    assert_eq!(saved.token, token);

    let dir = std::env::temp_dir().join(format!("fd-qr-secret-{}", std::process::id()));
    let store = ConfigStore::at(&dir);
    store.save(&rt.state.config)?;
    let raw = std::fs::read_to_string(store.path().ok_or("missing path")?)?;
    assert!(!raw.contains(&token));
    assert!(!raw.contains("sealed-share-v1:"));
    let secrets_blob = std::fs::read(dir.join(fd_keystore::SECRETS_FILE_NAME))?;
    assert!(
        !secrets_blob
            .windows(token.len())
            .any(|w| w == token.as_bytes())
    );
    assert_eq!(store.load(), rt.state.config);
    std::fs::remove_dir_all(dir)?;

    let mut rt = runtime();
    tap(&mut rt, "btn-add-server-side");
    tap(&mut rt, "btn-add-by-qr");
    let serial = 1;
    assert!(
        rt.state
            .ios_qr_code(serial, &payload.replace("8640000000000000", "1"))
    );
    rt.state.submit_server();
    assert_eq!(
        rt.state.form_error.as_deref(),
        Some(fd_client::share_link::SHARE_INACTIVE)
    );
    Ok(())
}
