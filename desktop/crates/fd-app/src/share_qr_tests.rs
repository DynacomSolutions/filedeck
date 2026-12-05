use std::io::Cursor;
use std::path::Path;

use fd_client::share_link::ShareLink;
use qrcode::QrCode;
use rune::{Env, FileHandle, Runtime};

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
    for (hub, count) in [(HUB, 1), ("https://other.example", 2)] {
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
