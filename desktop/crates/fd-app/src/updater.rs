//! The in-app updater of the desktop app.
//!
//! The app asks the GitHub releases of FileDeck for a newer `desktop-vX.Y.Z` release. When one
//! exists for this platform, the app downloads the package and its `.sha256` file, checks the
//! SHA-256 digest in Rust, and only then installs the package and restarts. Every step fails
//! closed: a missing checksum, a bad checksum or an untrusted download address stops the update
//! and deletes the download.
//!
//! This module holds no UI. The worker thread calls it ([`crate::worker`]) and the state keeps
//! the result ([`crate::state`]). Phones never use it.

use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;

use serde::Deserialize;
use sha2::{Digest, Sha256};

/// The releases of FileDeck. The newest ten are enough to find the newest desktop release.
pub const RELEASES_URL: &str =
    "https://api.github.com/repos/DynacomSolutions/filedeck/releases?per_page=10";
/// The biggest `.sha256` file the updater reads.
pub const MAX_SHA_BYTES: u64 = 4 * 1024;
/// The biggest package the updater downloads.
pub const MAX_ASSET_BYTES: u64 = 256 * 1024 * 1024;
/// The hosts that may serve a release package. Every other host is refused.
pub const TRUSTED_HOSTS: [&str; 3] = [
    "github.com",
    "objects.githubusercontent.com",
    "release-assets.githubusercontent.com",
];
const TAG_PREFIX: &str = "desktop-v";
const CHECK_TIMEOUT: Duration = Duration::from_secs(20);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(20 * 60);
const MAX_REDIRECTS: usize = 5;

/// The platform that runs the app, as far as the updater can install for it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Platform {
    /// An Apple silicon Mac. The package is a `.dmg`.
    MacosArm64,
    /// A 64-bit Windows PC. The package is an `.exe`.
    WindowsX64,
    /// Any other desktop. The user updates by hand.
    Other,
}

impl Platform {
    pub fn current() -> Self {
        if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
            Self::MacosArm64
        } else if cfg!(all(target_os = "windows", target_arch = "x86_64")) {
            Self::WindowsX64
        } else {
            Self::Other
        }
    }

    /// The file name of the package of version `version`, or `None` when the platform has none.
    pub fn asset_name(self, version: &str) -> Option<String> {
        match self {
            Self::MacosArm64 => Some(format!("filedeck-{version}-macos-arm64.dmg")),
            Self::WindowsX64 => Some(format!("filedeck-{version}-windows-x86_64.exe")),
            Self::Other => None,
        }
    }
}

/// The message for a desktop that has no package.
pub const MANUAL_UPDATE_NOTE: &str = "No automatic package for this platform. Update by hand.";

#[derive(Debug, Clone, Deserialize)]
pub struct Asset {
    pub name: String,
    pub browser_download_url: String,
    #[serde(default)]
    pub size: u64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Release {
    pub tag_name: String,
    #[serde(default)]
    pub draft: bool,
    #[serde(default)]
    pub prerelease: bool,
    #[serde(default)]
    pub html_url: Option<String>,
    #[serde(default)]
    pub assets: Vec<Asset>,
}

/// The package and its checksum, both on a trusted host.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Package {
    pub name: String,
    pub url: String,
    pub size: u64,
    pub sha_url: String,
}

/// A release that is newer than the running app.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UpdateInfo {
    /// `X.Y.Z`, without the tag prefix.
    pub version: String,
    pub tag: String,
    pub page_url: Option<String>,
    /// `None` when this platform cannot install the release by itself.
    pub package: Option<Package>,
}

impl UpdateInfo {
    pub fn can_install(&self) -> bool {
        self.package.is_some()
    }
}

/// The steps of an install, for the progress text.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stage {
    Downloading,
    Verifying,
    Installing,
}

/// What the worker calls. Tests give a fake, the app gives [`ReleaseUpdater`].
pub trait Updater: Send + Sync {
    /// The newest release that is newer than `running`, or `None`.
    fn check(&self, running: &str) -> Result<Option<UpdateInfo>, String>;
    /// Downloads, verifies and installs `info`. `Ok` means the new app is ready and this app
    /// must quit now.
    fn install(&self, info: &UpdateInfo, stage: &mut dyn FnMut(Stage)) -> Result<(), String>;
}

/// An updater that never finds anything. The demo and the tests use it.
pub struct NoUpdater;

impl Updater for NoUpdater {
    fn check(&self, _running: &str) -> Result<Option<UpdateInfo>, String> {
        Ok(None)
    }

    fn install(&self, _info: &UpdateInfo, _stage: &mut dyn FnMut(Stage)) -> Result<(), String> {
        Err("This build does not update itself.".to_owned())
    }
}

// ---- versions -----------------------------------------------------------------------

/// `X.Y.Z` with decimal digits only.
pub fn parse_version(text: &str) -> Option<(u64, u64, u64)> {
    let mut parts = text.split('.');
    let mut next = || {
        let part = parts.next()?;
        if part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        part.parse::<u64>().ok()
    };
    let version = (next()?, next()?, next()?);
    parts.next().is_none().then_some(version)
}

/// The version of a tag `desktop-vX.Y.Z`. Server and agent tags, and bad tags, give `None`.
pub fn parse_desktop_tag(tag: &str) -> Option<(u64, u64, u64)> {
    parse_version(tag.strip_prefix(TAG_PREFIX)?)
}

/// The version of the running app. The build may name it as a tag or add a suffix.
pub fn parse_running_version(text: &str) -> Option<(u64, u64, u64)> {
    let text = text.trim();
    let text = text
        .strip_prefix(TAG_PREFIX)
        .or_else(|| text.strip_prefix('v'))
        .unwrap_or(text);
    let core = text.split(['-', '+']).next().unwrap_or(text);
    parse_version(core)
}

fn show_version((major, minor, patch): (u64, u64, u64)) -> String {
    format!("{major}.{minor}.{patch}")
}

pub fn parse_releases(json: &str) -> Result<Vec<Release>, String> {
    serde_json::from_str(json).map_err(|e| format!("The release list is not valid: {e}"))
}

/// True for an `https://` address on a trusted host, with no user, port or odd characters.
pub fn trusted_url(url: &str) -> bool {
    let Some(rest) = url.strip_prefix("https://") else {
        return false;
    };
    let host = rest.split(['/', '?', '#']).next().unwrap_or("");
    if host.is_empty() || host.contains(['@', ':', '\\', ' ']) {
        return false;
    }
    if url.bytes().any(|b| b.is_ascii_control() || b == b' ') {
        return false;
    }
    TRUSTED_HOSTS.iter().any(|h| host.eq_ignore_ascii_case(h))
}

fn package_for(release: &Release, version: &str, platform: Platform) -> Option<Package> {
    let name = platform.asset_name(version)?;
    let sha_name = format!("{name}.sha256");
    let find = |wanted: &str| {
        release
            .assets
            .iter()
            .find(|a| a.name == wanted && trusted_url(&a.browser_download_url))
    };
    let pack = find(&name)?;
    let sha = find(&sha_name)?;
    Some(Package {
        name,
        url: pack.browser_download_url.clone(),
        size: pack.size,
        sha_url: sha.browser_download_url.clone(),
    })
}

/// The newest desktop release that is strictly newer than `running` and fit for `platform`.
///
/// Drafts, prereleases and tags that are not `desktop-vX.Y.Z` never count. On a platform with a
/// package, a release without the package and its checksum is skipped: it may still be
/// uploading. On any other platform the release is reported without a package.
pub fn select_update(
    releases: &[Release],
    running: &str,
    platform: Platform,
) -> Result<Option<UpdateInfo>, String> {
    let current = parse_running_version(running)
        .ok_or_else(|| format!("The running version \"{running}\" is not X.Y.Z."))?;
    let mut best: Option<((u64, u64, u64), UpdateInfo)> = None;
    for release in releases {
        if release.draft || release.prerelease {
            continue;
        }
        let Some(found) = parse_desktop_tag(&release.tag_name) else {
            continue;
        };
        if found <= current {
            continue;
        }
        if best.as_ref().is_some_and(|(b, _)| *b >= found) {
            continue;
        }
        let version = show_version(found);
        let package = package_for(release, &version, platform);
        if platform != Platform::Other && package.is_none() {
            continue;
        }
        best = Some((
            found,
            UpdateInfo {
                version,
                tag: release.tag_name.clone(),
                page_url: release.html_url.clone(),
                package,
            },
        ));
    }
    Ok(best.map(|(_, info)| info))
}

// ---- checksums ------------------------------------------------------------------------

/// The expected digest from a `.sha256` file: `<hex>  <name>` or a bare `<hex>`.
pub fn parse_sha256(text: &str, file_name: &str) -> Result<[u8; 32], String> {
    let line = text
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .ok_or("The checksum file is empty.")?;
    let mut words = line.split_whitespace();
    let hex = words.next().ok_or("The checksum file is empty.")?;
    if let Some(name) = words.next() {
        let name = name.trim_start_matches('*');
        let leaf = name.rsplit(['/', '\\']).next().unwrap_or(name);
        if leaf != file_name || words.next().is_some() {
            return Err("The checksum file names another file.".to_owned());
        }
    }
    decode_hex32(hex)
}

fn decode_hex32(hex: &str) -> Result<[u8; 32], String> {
    if hex.len() != 64 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("The checksum is not 64 hex characters.".to_owned());
    }
    let mut out = [0u8; 32];
    for (i, byte) in out.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&hex[i * 2..i * 2 + 2], 16)
            .map_err(|_| "The checksum is not hex.".to_owned())?;
    }
    Ok(out)
}

pub fn hash_file(path: &Path) -> std::io::Result<[u8; 32]> {
    let mut file = fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hasher.finalize().into())
}

/// Checks the file against the digest. A file that does not match is deleted at once.
pub fn verify_file(path: &Path, expected: &[u8; 32]) -> Result<(), String> {
    let actual = match hash_file(path) {
        Ok(a) => a,
        Err(e) => {
            let _ = fs::remove_file(path);
            return Err(format!("Cannot read the download: {e}"));
        }
    };
    if &actual != expected {
        let _ = fs::remove_file(path);
        return Err("The download does not match its SHA-256 checksum. It was deleted.".to_owned());
    }
    Ok(())
}

// ---- download -----------------------------------------------------------------------

fn agent(timeout: Duration) -> ureq::Agent {
    ureq::Agent::config_builder()
        .timeout_global(Some(timeout))
        .timeout_connect(Some(Duration::from_secs(15)))
        // every redirect is checked by hand against the trusted hosts
        .max_redirects(0)
        .http_status_as_error(false)
        .build()
        .into()
}

fn user_agent(running: &str) -> String {
    format!("filedeck-desktop/{running}")
}

/// GETs `url` and follows redirects only to trusted hosts. The body is read by the caller.
fn get(
    agent: &ureq::Agent,
    url: &str,
    accept: &str,
    running: &str,
    check_host: bool,
) -> Result<ureq::http::Response<ureq::Body>, String> {
    let mut url = url.to_owned();
    for _ in 0..=MAX_REDIRECTS {
        if !url.starts_with("https://") || (check_host && !trusted_url(&url)) {
            return Err("The download address is not on a trusted host.".to_owned());
        }
        let resp = agent
            .get(&url)
            .header("User-Agent", user_agent(running))
            .header("Accept", accept)
            .call()
            .map_err(|e| format!("Network error: {e}"))?;
        let status = resp.status().as_u16();
        if (300..400).contains(&status) {
            let next = resp
                .headers()
                .get("location")
                .and_then(|v| v.to_str().ok())
                .ok_or("A redirect had no address.")?;
            url = next.to_owned();
            continue;
        }
        if status != 200 {
            return Err(format!("The server answered with status {status}."));
        }
        return Ok(resp);
    }
    Err("Too many redirects.".to_owned())
}

/// Reads at most `cap` bytes into memory. A longer body is an error.
fn read_capped(resp: ureq::http::Response<ureq::Body>, cap: u64) -> Result<Vec<u8>, String> {
    let mut data = Vec::new();
    resp.into_body()
        .into_reader()
        .take(cap + 1)
        .read_to_end(&mut data)
        .map_err(|e| format!("Network error: {e}"))?;
    if data.len() as u64 > cap {
        return Err("The answer is too large.".to_owned());
    }
    Ok(data)
}

/// Streams the body to a new file. A body over `cap` bytes is an error and the file goes.
fn download_to(
    resp: ureq::http::Response<ureq::Body>,
    dest: &Path,
    cap: u64,
) -> Result<u64, String> {
    let mut file =
        fs::File::create_new(dest).map_err(|e| format!("Cannot create the download: {e}"))?;
    let mut reader = resp.into_body().into_reader().take(cap + 1);
    let mut buf = vec![0u8; 64 * 1024];
    let mut total = 0u64;
    let outcome = loop {
        match reader.read(&mut buf) {
            Ok(0) => break Ok(total),
            Ok(n) => {
                total += n as u64;
                if total > cap {
                    break Err("The download is larger than the limit.".to_owned());
                }
                if let Err(e) = file.write_all(&buf[..n]) {
                    break Err(format!("Cannot write the download: {e}"));
                }
            }
            Err(e) => break Err(format!("Network error: {e}")),
        }
    };
    drop(file);
    if outcome.is_err() {
        let _ = fs::remove_file(dest);
    }
    outcome
}

/// A new private folder for one update. The app removes it when the update ends.
pub fn staging_dir() -> Result<PathBuf, String> {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos());
    let dir = std::env::temp_dir().join(format!("filedeck-update-{}-{stamp}", std::process::id()));
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder
        .create(&dir)
        .map_err(|e| format!("Cannot create the update folder: {e}"))?;
    Ok(dir)
}

fn remove_staging(dir: &Path) {
    let name = dir.file_name().and_then(|n| n.to_str()).unwrap_or("");
    if name.starts_with("filedeck-update-") {
        let _ = fs::remove_dir_all(dir);
    }
}

/// Downloads the package and its checksum into `dir` and checks the digest. The file name in
/// `dir` is the package name. On any failure the package is gone.
pub fn fetch_verified(
    pack: &Package,
    dir: &Path,
    running: &str,
    stage: &mut dyn FnMut(Stage),
) -> Result<PathBuf, String> {
    stage(Stage::Downloading);
    let sha_text = {
        let resp = get(
            &agent(CHECK_TIMEOUT),
            &pack.sha_url,
            "application/octet-stream",
            running,
            true,
        )?;
        let bytes = read_capped(resp, MAX_SHA_BYTES)?;
        String::from_utf8(bytes).map_err(|_| "The checksum file is not text.".to_owned())?
    };
    let expected = parse_sha256(&sha_text, &pack.name)?;
    let path = dir.join(&pack.name);
    let resp = get(
        &agent(DOWNLOAD_TIMEOUT),
        &pack.url,
        "application/octet-stream",
        running,
        true,
    )?;
    download_to(resp, &path, MAX_ASSET_BYTES)?;
    stage(Stage::Verifying);
    verify_file(&path, &expected)?;
    Ok(path)
}

// ---- macOS ----------------------------------------------------------------------------

/// The `X.app` folder that holds `exe`, when `exe` is `X.app/Contents/MacOS/<name>`.
pub fn app_bundle_of(exe: &Path) -> Option<PathBuf> {
    let macos = exe.parent()?;
    let contents = macos.parent()?;
    let bundle = contents.parent()?;
    let is_app = bundle.extension().is_some_and(|e| e == "app")
        && contents.file_name().is_some_and(|n| n == "Contents")
        && macos.file_name().is_some_and(|n| n == "MacOS");
    is_app.then(|| bundle.to_path_buf())
}

/// The helper that swaps the app after this process has quit. It gets every path as an
/// argument, so no path is ever part of the script text.
///
/// `$1` pid, `$2` mount point, `$3` target app, `$4` update folder, `$5` package.
const MACOS_HELPER: &str = r#"
pid="$1"; mnt="$2"; target="$3"; stage="$4"; dmg="$5"
parent=$(dirname "$target")
new="$parent/.FileDeck.app.new.$pid"
old="$parent/.FileDeck.app.old.$pid"
i=0
while kill -0 "$pid" 2>/dev/null && [ "$i" -lt 150 ]; do sleep 0.2; i=$((i+1)); done
ok=0
if ! kill -0 "$pid" 2>/dev/null; then
  if ditto "$mnt/FileDeck.app" "$new" && mv "$target" "$old"; then
    if mv "$new" "$target"; then ok=1; else mv "$old" "$target"; fi
  fi
fi
rm -rf -- "$new"
if [ "$ok" = 1 ]; then rm -rf -- "$old"; fi
if hdiutil detach "$mnt" -quiet || hdiutil detach "$mnt" -force -quiet; then
  rm -f -- "$dmg"
  rmdir "$mnt"
  case "$(basename "$stage")" in filedeck-update-*) rm -rf -- "$stage" ;; esac
fi
open -n "$target"
"#;

fn run_ok(cmd: &mut Command, what: &str) -> Result<(), String> {
    let out = cmd
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("Cannot run {what}: {e}"))?;
    if out.status.success() {
        Ok(())
    } else {
        Err(format!("{what} failed."))
    }
}

fn detach(mnt: &Path) {
    let _ = Command::new("hdiutil")
        .arg("detach")
        .arg(mnt)
        .arg("-force")
        .arg("-quiet")
        .stdin(Stdio::null())
        .output();
}

#[cfg(unix)]
fn spawn_detached(cmd: &mut Command) -> std::io::Result<()> {
    use std::os::unix::process::CommandExt;
    cmd.process_group(0);
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map(|_| ())
}

#[cfg(not(unix))]
fn spawn_detached(cmd: &mut Command) -> std::io::Result<()> {
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map(|_| ())
}

fn install_macos(dmg: &Path, dir: &Path) -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| format!("Cannot find this app: {e}"))?;
    let target = app_bundle_of(&exe).ok_or("In-app install requires running from FileDeck.app")?;
    let mnt = dir.join("mnt");
    fs::create_dir(&mnt).map_err(|e| format!("Cannot create the mount folder: {e}"))?;
    run_ok(
        Command::new("hdiutil")
            .args(["attach", "-nobrowse", "-readonly", "-mountpoint"])
            .arg(&mnt)
            .arg(dmg),
        "Mounting the disk image",
    )?;
    let app = mnt.join("FileDeck.app");
    let checked = if app.is_dir() {
        run_ok(
            Command::new("codesign")
                .args(["--verify", "--deep", "--strict"])
                .arg(&app),
            "The signature check",
        )
    } else {
        Err("The disk image has no FileDeck.app.".to_owned())
    };
    if let Err(e) = checked {
        detach(&mnt);
        return Err(e);
    }
    let started = spawn_detached(
        Command::new("sh")
            .arg("-c")
            .arg(MACOS_HELPER)
            .arg("--")
            .arg(std::process::id().to_string())
            .arg(&mnt)
            .arg(&target)
            .arg(dir)
            .arg(dmg),
    );
    if let Err(e) = started {
        detach(&mnt);
        return Err(format!("Cannot start the installer: {e}"));
    }
    Ok(())
}

// ---- Windows --------------------------------------------------------------------------

/// Where the running `.exe` goes while the new one takes its place: `<exe>.old`.
pub fn old_exe_path(exe: &Path) -> PathBuf {
    let mut name = exe.as_os_str().to_owned();
    name.push(".old");
    PathBuf::from(name)
}

/// Puts `new` in the place of `exe`. The old file stays as `<exe>.old` and comes back when the
/// copy fails.
pub fn swap_exe(exe: &Path, new: &Path) -> Result<PathBuf, String> {
    let old = old_exe_path(exe);
    let _ = fs::remove_file(&old);
    fs::rename(exe, &old).map_err(|e| format!("Cannot move the running app aside: {e}"))?;
    if let Err(e) = fs::copy(new, exe) {
        let _ = fs::remove_file(exe);
        let _ = fs::rename(&old, exe);
        return Err(format!("Cannot place the new app: {e}"));
    }
    Ok(old)
}

fn install_windows(new: &Path) -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| format!("Cannot find this app: {e}"))?;
    let old = swap_exe(&exe, new)?;
    if let Err(e) = Command::new(&exe)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    {
        let _ = fs::remove_file(&exe);
        let _ = fs::rename(&old, &exe);
        return Err(format!("Cannot start the new app: {e}"));
    }
    Ok(())
}

/// Removes the `<exe>.old` of a past update. True when nothing is left.
pub fn cleanup_old(exe: &Path) -> bool {
    let old = old_exe_path(exe);
    match fs::remove_file(&old) {
        Ok(()) => true,
        Err(e) => e.kind() == std::io::ErrorKind::NotFound,
    }
}

/// Windows only: removes the old `.exe` of a past update. The old process may still hold the
/// file for a moment, so a background thread tries again for a few seconds. Best effort.
pub fn cleanup_leftovers() {
    if !cfg!(windows) {
        return;
    }
    let Ok(exe) = std::env::current_exe() else {
        return;
    };
    let _ = std::thread::Builder::new()
        .name("filedeck-update-cleanup".to_owned())
        .spawn(move || {
            for _ in 0..20 {
                if cleanup_old(&exe) {
                    break;
                }
                std::thread::sleep(Duration::from_millis(500));
            }
        });
}

// ---- the live updater -----------------------------------------------------------------

/// Asks GitHub and installs for real.
pub struct ReleaseUpdater;

impl Updater for ReleaseUpdater {
    fn check(&self, running: &str) -> Result<Option<UpdateInfo>, String> {
        let resp = get(
            &agent(CHECK_TIMEOUT),
            RELEASES_URL,
            "application/vnd.github+json",
            running,
            false,
        )?;
        let body = read_capped(resp, 4 * 1024 * 1024)?;
        let json = String::from_utf8(body).map_err(|_| "The release list is not text.")?;
        select_update(&parse_releases(&json)?, running, Platform::current())
    }

    fn install(&self, info: &UpdateInfo, stage: &mut dyn FnMut(Stage)) -> Result<(), String> {
        let platform = Platform::current();
        let Some(pack) = info
            .package
            .as_ref()
            .filter(|_| platform != Platform::Other)
        else {
            return Err(MANUAL_UPDATE_NOTE.to_owned());
        };
        if platform == Platform::MacosArm64 {
            // refuse before any download when the app is not a bundle (`cargo run`)
            let exe = std::env::current_exe().map_err(|e| format!("Cannot find this app: {e}"))?;
            if app_bundle_of(&exe).is_none() {
                return Err("In-app install requires running from FileDeck.app".to_owned());
            }
        }
        let dir = staging_dir()?;
        let running = crate::ui::version();
        let result = fetch_verified(pack, &dir, running, stage).and_then(|file| {
            stage(Stage::Installing);
            match platform {
                Platform::MacosArm64 => install_macos(&file, &dir),
                Platform::WindowsX64 => install_windows(&file),
                Platform::Other => Err(MANUAL_UPDATE_NOTE.to_owned()),
            }
        });
        match (&result, platform) {
            // the macOS helper owns the folder now: it deletes it after the swap
            (Ok(()), Platform::MacosArm64) => {}
            _ => remove_staging(&dir),
        }
        result
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    fn asset(name: &str) -> Asset {
        Asset {
            name: name.to_owned(),
            browser_download_url: format!(
                "https://github.com/DynacomSolutions/filedeck/releases/download/x/{name}"
            ),
            size: 10,
        }
    }

    fn release(tag: &str, version: &str) -> Release {
        let mac = Platform::MacosArm64.asset_name(version).unwrap();
        let win = Platform::WindowsX64.asset_name(version).unwrap();
        Release {
            tag_name: tag.to_owned(),
            draft: false,
            prerelease: false,
            html_url: Some(format!(
                "https://github.com/DynacomSolutions/filedeck/releases/tag/{tag}"
            )),
            assets: vec![
                asset(&mac),
                asset(&format!("{mac}.sha256")),
                asset(&win),
                asset(&format!("{win}.sha256")),
            ],
        }
    }

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "fdtest-updater-{name}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    // ---- tags and versions ----

    #[test]
    fn desktop_tags_parse_and_other_tags_do_not() {
        assert_eq!(parse_desktop_tag("desktop-v0.10.8"), Some((0, 10, 8)));
        assert_eq!(parse_desktop_tag("desktop-v1.2.3"), Some((1, 2, 3)));
        for bad in [
            "v0.10.8",
            "server-v0.10.8",
            "agent-v1.0.0",
            "desktop-v0.10",
            "desktop-v0.10.8.1",
            "desktop-v0.10.x",
            "desktop-v0.10.8-rc1",
            "desktop-v",
            "desktop-v-1.0.0",
            "desktop-v1..2",
            "desktop-0.10.8",
            "",
        ] {
            assert_eq!(parse_desktop_tag(bad), None, "{bad}");
        }
    }

    #[test]
    fn the_running_version_may_carry_a_prefix_or_a_suffix() {
        assert_eq!(parse_running_version("0.10.7"), Some((0, 10, 7)));
        assert_eq!(parse_running_version("desktop-v0.10.7"), Some((0, 10, 7)));
        assert_eq!(parse_running_version("v0.10.7"), Some((0, 10, 7)));
        assert_eq!(parse_running_version("0.10.7-dev+abc"), Some((0, 10, 7)));
        assert_eq!(parse_running_version("nightly"), None);
    }

    #[test]
    fn versions_compare_by_number_not_by_text() {
        assert!((0, 10, 8) > (0, 9, 99));
        assert!((0, 10, 10) > (0, 10, 9));
        let releases = [release("desktop-v0.10.10", "0.10.10")];
        let got = select_update(&releases, "0.10.9", Platform::MacosArm64).unwrap();
        assert_eq!(got.unwrap().version, "0.10.10");
    }

    // ---- choosing a release ----

    #[test]
    fn a_newer_release_is_found_and_an_equal_or_older_one_is_not() {
        let releases = [release("desktop-v0.10.8", "0.10.8")];
        let newer = select_update(&releases, "0.10.7", Platform::WindowsX64).unwrap();
        let info = newer.unwrap();
        assert_eq!(info.version, "0.10.8");
        assert_eq!(info.tag, "desktop-v0.10.8");
        assert!(info.can_install());
        assert_eq!(
            select_update(&releases, "0.10.8", Platform::WindowsX64).unwrap(),
            None
        );
        assert_eq!(
            select_update(&releases, "0.11.0", Platform::WindowsX64).unwrap(),
            None
        );
    }

    #[test]
    fn drafts_prereleases_and_other_tags_are_ignored() {
        let mut draft = release("desktop-v0.10.9", "0.10.9");
        draft.draft = true;
        let mut pre = release("desktop-v0.10.9", "0.10.9");
        pre.prerelease = true;
        let server = release("server-v0.10.9", "0.10.9");
        let bad = release("desktop-v0.10.9-rc1", "0.10.9");
        let ok = release("desktop-v0.10.8", "0.10.8");
        let got = select_update(
            &[draft, pre, server, bad, ok],
            "0.10.7",
            Platform::MacosArm64,
        )
        .unwrap();
        assert_eq!(got.unwrap().version, "0.10.8");
    }

    #[test]
    fn the_highest_version_wins_whatever_the_list_order() {
        let releases = [
            release("desktop-v0.10.8", "0.10.8"),
            release("desktop-v0.11.0", "0.11.0"),
            release("desktop-v0.10.9", "0.10.9"),
        ];
        let got = select_update(&releases, "0.10.7", Platform::MacosArm64).unwrap();
        assert_eq!(got.unwrap().version, "0.11.0");
    }

    #[test]
    fn the_package_and_its_checksum_must_both_exist() {
        let mut rel = release("desktop-v0.10.8", "0.10.8");
        let info = select_update(&[rel.clone()], "0.10.7", Platform::MacosArm64)
            .unwrap()
            .unwrap();
        let pack = info.package.unwrap();
        assert_eq!(pack.name, "filedeck-0.10.8-macos-arm64.dmg");
        assert!(pack.url.ends_with("filedeck-0.10.8-macos-arm64.dmg"));
        assert!(
            pack.sha_url
                .ends_with("filedeck-0.10.8-macos-arm64.dmg.sha256")
        );
        let win = select_update(&[rel.clone()], "0.10.7", Platform::WindowsX64)
            .unwrap()
            .unwrap();
        assert_eq!(
            win.package.unwrap().name,
            "filedeck-0.10.8-windows-x86_64.exe"
        );
        // no checksum asset: the release is skipped
        rel.assets.retain(|a| !a.name.ends_with(".sha256"));
        assert_eq!(
            select_update(&[rel.clone()], "0.10.7", Platform::MacosArm64).unwrap(),
            None
        );
        // an older complete release does not stand in for it
        let old = release("desktop-v0.10.6", "0.10.6");
        assert_eq!(
            select_update(&[rel, old], "0.10.7", Platform::MacosArm64).unwrap(),
            None
        );
    }

    #[test]
    fn an_asset_of_another_version_or_platform_does_not_match() {
        let mut rel = release("desktop-v0.10.8", "0.10.8");
        rel.assets = vec![
            asset("filedeck-0.10.7-macos-arm64.dmg"),
            asset("filedeck-0.10.7-macos-arm64.dmg.sha256"),
            asset("filedeck-0.10.8-macos-x86_64.dmg"),
        ];
        assert_eq!(
            select_update(&[rel], "0.10.7", Platform::MacosArm64).unwrap(),
            None
        );
    }

    #[test]
    fn another_platform_gets_a_manual_update_report() {
        let mut rel = release("desktop-v0.10.8", "0.10.8");
        rel.assets.clear();
        let info = select_update(&[rel], "0.10.7", Platform::Other)
            .unwrap()
            .unwrap();
        assert_eq!(info.version, "0.10.8");
        assert!(!info.can_install());
        assert!(info.page_url.is_some());
        assert!(MANUAL_UPDATE_NOTE.starts_with("No automatic package for this platform"));
    }

    #[test]
    fn an_unreadable_running_version_is_an_error() {
        assert!(select_update(&[], "nightly", Platform::Other).is_err());
    }

    #[test]
    fn the_release_json_of_github_parses() {
        let json = r#"[{"tag_name":"desktop-v0.10.8","draft":false,"prerelease":false,
            "html_url":"https://github.com/x","other":1,
            "assets":[{"name":"a","browser_download_url":"https://github.com/a","size":5}]},
            {"tag_name":"server-v1.0.0"}]"#;
        let list = parse_releases(json).unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].assets[0].size, 5);
        assert!(list[1].assets.is_empty());
        assert!(parse_releases("{}").is_err());
    }

    // ---- download hosts ----

    #[test]
    fn only_https_on_a_trusted_host_is_allowed() {
        for ok in [
            "https://github.com/DynacomSolutions/filedeck/releases/download/t/a.dmg",
            "https://objects.githubusercontent.com/x?y=1",
            "https://release-assets.githubusercontent.com/github-production/a",
            "https://GitHub.com/a",
        ] {
            assert!(trusted_url(ok), "{ok}");
        }
        for bad in [
            "http://github.com/a",
            "ftp://github.com/a",
            "https://evil.example.com/a",
            "https://github.com.evil.example.com/a",
            "https://evilgithub.com/a",
            "https://user@github.com/a",
            "https://github.com@evil.example.com/a",
            "https://github.com:8443/a",
            "https://github.com\\@evil.example.com/a",
            "https://api.github.com/a",
            "https:///github.com/a",
            "https://",
            "//github.com/a",
            "github.com/a",
            "https://github.com/a b",
            "",
        ] {
            assert!(!trusted_url(bad), "{bad}");
        }
    }

    #[test]
    fn an_asset_on_an_untrusted_host_never_matches() {
        let mut rel = release("desktop-v0.10.8", "0.10.8");
        for a in &mut rel.assets {
            a.browser_download_url = format!("https://evil.example.com/{}", a.name);
        }
        assert_eq!(
            select_update(&[rel.clone()], "0.10.7", Platform::MacosArm64).unwrap(),
            None
        );
        // the other platform still reports the release, with no package
        let info = select_update(&[rel], "0.10.7", Platform::Other)
            .unwrap()
            .unwrap();
        assert!(info.package.is_none());
    }

    // ---- checksums ----

    const HELLO: &str = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";

    #[test]
    fn a_checksum_file_in_either_form_parses() {
        let want = decode_hex32(HELLO).unwrap();
        assert_eq!(parse_sha256(HELLO, "a.dmg").unwrap(), want);
        assert_eq!(parse_sha256(&format!("{HELLO}\n"), "a.dmg").unwrap(), want);
        assert_eq!(
            parse_sha256(&format!("{HELLO}  a.dmg\n"), "a.dmg").unwrap(),
            want
        );
        assert_eq!(
            parse_sha256(&format!("{HELLO} *a.dmg"), "a.dmg").unwrap(),
            want
        );
        assert_eq!(
            parse_sha256(&format!("{}  dist/a.dmg", HELLO.to_uppercase()), "a.dmg").unwrap(),
            want
        );
    }

    #[test]
    fn a_bad_checksum_file_is_refused() {
        for bad in [
            "",
            "\n\n",
            "abc",
            &HELLO[..63],
            &format!("{HELLO}0"),
            &format!("{}g", &HELLO[..63]),
            &format!("{HELLO}  other.dmg"),
            &format!("{HELLO}  a.dmg extra"),
            "not a checksum at all",
        ] {
            assert!(parse_sha256(bad, "a.dmg").is_err(), "{bad:?}");
        }
    }

    #[test]
    fn a_matching_file_verifies_and_stays() {
        let dir = scratch("ok");
        let file = dir.join("a.bin");
        fs::write(&file, b"hello").unwrap();
        let want = decode_hex32(HELLO).unwrap();
        assert_eq!(hash_file(&file).unwrap(), want);
        assert!(verify_file(&file, &want).is_ok());
        assert!(file.exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_file_that_does_not_match_is_deleted() {
        let dir = scratch("bad");
        let file = dir.join("a.bin");
        fs::write(&file, b"hellp").unwrap();
        let want = decode_hex32(HELLO).unwrap();
        let err = verify_file(&file, &want).unwrap_err();
        assert!(err.contains("does not match"));
        assert!(!file.exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_missing_file_fails_closed() {
        let dir = scratch("none");
        let want = decode_hex32(HELLO).unwrap();
        assert!(verify_file(&dir.join("nope.bin"), &want).is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_size_caps_are_the_agreed_ones() {
        assert_eq!(MAX_SHA_BYTES, 4096);
        assert_eq!(MAX_ASSET_BYTES, 256 * 1024 * 1024);
    }

    // ---- macOS bundle ----

    #[test]
    fn the_app_bundle_is_found_from_the_executable() {
        let exe = Path::new("/Applications/FileDeck.app/Contents/MacOS/filedeck-desktop");
        assert_eq!(
            app_bundle_of(exe),
            Some(PathBuf::from("/Applications/FileDeck.app"))
        );
        let nested = Path::new("/Users/t/Apps/My FileDeck.app/Contents/MacOS/fd");
        assert_eq!(
            app_bundle_of(nested),
            Some(PathBuf::from("/Users/t/Apps/My FileDeck.app"))
        );
    }

    #[test]
    fn a_plain_binary_is_not_in_a_bundle() {
        for path in [
            "/home/t/filedeck/target/debug/filedeck-desktop",
            "/usr/local/bin/filedeck-desktop",
            "/Applications/FileDeck.app/Contents/Resources/fd",
            "/Applications/FileDeck/Contents/MacOS/fd",
            "/Applications/FileDeck.app/Other/MacOS/fd",
            "fd",
            "/",
        ] {
            assert_eq!(app_bundle_of(Path::new(path)), None, "{path}");
        }
    }

    #[test]
    fn the_macos_helper_takes_paths_as_arguments_only() {
        // the script text holds no path: it reads $1 to $5
        assert!(MACOS_HELPER.contains(r#"pid="$1"; mnt="$2"; target="$3"; stage="$4"; dmg="$5""#));
        assert!(!MACOS_HELPER.contains("/Users"));
        assert!(!MACOS_HELPER.contains("/Applications"));
        for step in [
            "ditto",
            ".FileDeck.app.new.",
            ".FileDeck.app.old.",
            r#"mv "$old" "$target""#,
            "hdiutil detach",
            "open -n",
        ] {
            assert!(MACOS_HELPER.contains(step), "{step}");
        }
    }

    // ---- Windows ----

    #[test]
    fn the_old_exe_path_adds_old_to_the_file_name() {
        assert_eq!(
            old_exe_path(Path::new(r"C:\Apps\FileDeck\filedeck.exe")),
            PathBuf::from(r"C:\Apps\FileDeck\filedeck.exe.old")
        );
        assert_eq!(
            old_exe_path(Path::new("/opt/filedeck.exe")),
            PathBuf::from("/opt/filedeck.exe.old")
        );
    }

    #[test]
    fn swapping_the_exe_keeps_the_old_one_aside() {
        let dir = scratch("swap");
        let exe = dir.join("filedeck.exe");
        let new = dir.join("new.exe");
        fs::write(&exe, b"old").unwrap();
        fs::write(&new, b"new").unwrap();
        let old = swap_exe(&exe, &new).unwrap();
        assert_eq!(old, dir.join("filedeck.exe.old"));
        assert_eq!(fs::read(&exe).unwrap(), b"new");
        assert_eq!(fs::read(&old).unwrap(), b"old");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_failed_swap_restores_the_running_exe() {
        let dir = scratch("swapfail");
        let exe = dir.join("filedeck.exe");
        fs::write(&exe, b"old").unwrap();
        let err = swap_exe(&exe, &dir.join("missing.exe")).unwrap_err();
        assert!(err.contains("Cannot place"));
        assert_eq!(fs::read(&exe).unwrap(), b"old");
        assert!(!dir.join("filedeck.exe.old").exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn startup_cleanup_removes_a_leftover_old_exe() {
        let dir = scratch("clean");
        let exe = dir.join("filedeck.exe");
        fs::write(&exe, b"cur").unwrap();
        // nothing to remove is fine
        assert!(cleanup_old(&exe));
        fs::write(dir.join("filedeck.exe.old"), b"old").unwrap();
        assert!(cleanup_old(&exe));
        assert!(!dir.join("filedeck.exe.old").exists());
        assert!(exe.exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_staging_folder_is_private_and_unique() {
        let a = staging_dir().unwrap();
        let b = staging_dir().unwrap();
        assert_ne!(a, b);
        assert!(a.is_dir());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&a).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o700);
        }
        remove_staging(&a);
        remove_staging(&b);
        assert!(!a.exists());
    }

    #[test]
    fn staging_removal_ignores_folders_it_did_not_make() {
        let dir = scratch("keep");
        remove_staging(&dir);
        assert!(dir.exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn this_platform_has_the_expected_package_name() {
        let name = Platform::current().asset_name("1.2.3");
        if cfg!(all(target_os = "macos", target_arch = "aarch64")) {
            assert_eq!(name.as_deref(), Some("filedeck-1.2.3-macos-arm64.dmg"));
        } else if cfg!(all(target_os = "windows", target_arch = "x86_64")) {
            assert_eq!(name.as_deref(), Some("filedeck-1.2.3-windows-x86_64.exe"));
        } else {
            assert_eq!(name, None);
        }
    }
}
