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

/// The releases of FileDeck. A page of 100 is enough that a burst of server releases cannot
/// push the newest desktop release off the first page.
pub const RELEASES_URL: &str =
    "https://api.github.com/repos/DynacomSolutions/filedeck/releases?per_page=100";
/// The host of the release list. A redirect of the list may only go to this host.
pub const API_HOST: &str = "api.github.com";
/// The path that holds every release package of FileDeck on `github.com`.
const ASSET_PATH_PREFIX: &str = "/DynacomSolutions/filedeck/releases/download/";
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
    /// The tag of the release that holds the package.
    pub tag: String,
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

/// The host of an `https://` address, with no user, port or odd characters.
fn https_host(url: &str) -> Option<&str> {
    let rest = url.strip_prefix("https://")?;
    let host = rest.split(['/', '?', '#']).next().unwrap_or("");
    if host.is_empty() || host.contains(['@', ':', '\\', ' ']) {
        return None;
    }
    if url.bytes().any(|b| b.is_ascii_control() || b == b' ') {
        return None;
    }
    Some(host)
}

/// True for an `https://` address on a trusted host, with no user, port or odd characters.
pub fn trusted_url(url: &str) -> bool {
    https_host(url).is_some_and(|host| TRUSTED_HOSTS.iter().any(|h| host.eq_ignore_ascii_case(h)))
}

/// True for an `https://` address on [`API_HOST`].
pub fn api_url(url: &str) -> bool {
    https_host(url).is_some_and(|host| host.eq_ignore_ascii_case(API_HOST))
}

/// True for the first address of a package: on `github.com`, under the release `tag` of
/// FileDeck. Later redirects only need a trusted host.
pub fn release_asset_url(url: &str, tag: &str) -> bool {
    if tag.is_empty() || tag.contains(['/', '%', '?', '#']) || !trusted_url(url) {
        return false;
    }
    let Some(rest) = url.strip_prefix("https://") else {
        return false;
    };
    let Some((host, path)) = rest.split_once('/') else {
        return false;
    };
    if !host.eq_ignore_ascii_case("github.com") {
        return false;
    }
    let path = format!("/{path}");
    let wanted = format!("{ASSET_PATH_PREFIX}{tag}/");
    let Some(file) = path.strip_prefix(&wanted) else {
        return false;
    };
    let file = file.split(['?', '#']).next().unwrap_or("");
    !file.is_empty() && !file.contains(['%', '/']) && file != ".." && file != "."
}

/// Which addresses a request may visit.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Policy {
    /// The release list: only `api.github.com`, also after a redirect.
    Api,
    /// A package or its checksum. `first` is the tag the first address must sit under.
    Download,
}

/// True when `url` may be fetched. `first` is true for the address the app asked for and
/// false for a redirect target. `tag` is the release tag of a download.
fn url_allowed(policy: Policy, url: &str, first: bool, tag: &str) -> bool {
    match policy {
        Policy::Api => api_url(url),
        Policy::Download if first => release_asset_url(url, tag),
        Policy::Download => trusted_url(url),
    }
}

fn package_for(release: &Release, version: &str, platform: Platform) -> Option<Package> {
    let name = platform.asset_name(version)?;
    let sha_name = format!("{name}.sha256");
    let find = |wanted: &str| {
        release.assets.iter().find(|a| {
            a.name == wanted && release_asset_url(&a.browser_download_url, &release.tag_name)
        })
    };
    let pack = find(&name)?;
    let sha = find(&sha_name)?;
    Some(Package {
        name,
        tag: release.tag_name.clone(),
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

/// GETs `url` and follows redirects only where `policy` allows. The body is read by the
/// caller. `tag` is the release tag that the first address of a download must sit under.
fn get(
    agent: &ureq::Agent,
    url: &str,
    accept: &str,
    running: &str,
    policy: Policy,
    tag: &str,
) -> Result<ureq::http::Response<ureq::Body>, String> {
    let mut url = url.to_owned();
    for hop in 0..=MAX_REDIRECTS {
        if !url_allowed(policy, &url, hop == 0, tag) {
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

/// Checks the size of the download against the size that the release lists. A size of zero
/// means the release does not list one. A file of another size is deleted at once.
pub fn enforce_size(path: &Path, expected: u64) -> Result<(), String> {
    if expected == 0 {
        return Ok(());
    }
    let actual = fs::metadata(path).map(|m| m.len()).unwrap_or(u64::MAX);
    if actual != expected {
        let _ = fs::remove_file(path);
        return Err(format!(
            "The download has {actual} bytes but the release lists {expected}. It was deleted."
        ));
    }
    Ok(())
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
            Policy::Download,
            &pack.tag,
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
        Policy::Download,
        &pack.tag,
    )?;
    download_to(resp, &path, MAX_ASSET_BYTES)?;
    enforce_size(&path, pack.size)?;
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

/// The bundle identifier of FileDeck. The update must carry the same one.
pub const BUNDLE_ID: &str = "solutions.dynacom.filedeck";

/// The helper that swaps the app after this process has quit. It gets every path as an
/// argument, so no path is ever part of the script text. It only waits for the old process,
/// swaps two folders and opens the app. The new app is already copied, checked and next to
/// the old one.
///
/// `$1` pid, `$2` target app, `$3` the new app, `$4` wait steps of 0.2 s (150 by default).
///
/// When the old process is still alive after the wait, the helper removes the new copy and
/// exits. It never opens a second copy of the old app.
const MACOS_HELPER: &str = r#"
pid="$1"; target="$2"; new="$3"; steps="${4:-150}"
parent=$(dirname "$target")
old="$parent/.FileDeck.app.old.$pid"
i=0
while kill -0 "$pid" 2>/dev/null && [ "$i" -lt "$steps" ]; do sleep 0.2; i=$((i+1)); done
if kill -0 "$pid" 2>/dev/null; then
  rm -rf -- "$new"
  exit 1
fi
if mv "$target" "$old"; then
  if mv "$new" "$target"; then
    rm -rf -- "$old"
  else
    mv "$old" "$target"
    rm -rf -- "$new"
  fi
else
  rm -rf -- "$new"
fi
open -n "$target"
"#;

/// True when `path` runs from an App Translocation folder. macOS puts a quarantined app there
/// and the app cannot replace itself from it.
pub fn is_translocated(path: &Path) -> bool {
    path.to_string_lossy().contains("/AppTranslocation/")
}

/// Refuses an app that runs from an App Translocation folder.
pub fn reject_translocated(path: &Path) -> Result<(), String> {
    if is_translocated(path) {
        return Err("Move FileDeck.app to Applications before updating.".to_owned());
    }
    Ok(())
}

/// Checks that this process can make files in `dir`. The check makes and removes one file.
pub fn ensure_writable(dir: &Path) -> Result<(), String> {
    let probe = dir.join(format!(".filedeck-write-check.{}", std::process::id()));
    match fs::File::create_new(&probe) {
        Ok(file) => {
            drop(file);
            let _ = fs::remove_file(&probe);
            Ok(())
        }
        Err(e) => Err(format!(
            "Cannot write to the folder of FileDeck.app ({e}). \
             Move FileDeck.app to Applications before updating."
        )),
    }
}

/// The text after `designated =>` in the output of `codesign -d -r- <app>`.
fn designated_line(output: &str) -> Option<&str> {
    output
        .lines()
        .map(str::trim)
        .find_map(|l| l.strip_prefix("designated =>"))
        .map(str::trim)
        .filter(|l| !l.is_empty())
}

/// The Team ID in a requirement, from `certificate leaf[subject.OU] = <id>` (quotes optional).
fn team_id(requirement: &str) -> Option<&str> {
    let (_, rest) = requirement.split_once("certificate leaf[subject.OU]")?;
    let value = rest.trim_start().strip_prefix('=')?.trim_start();
    let value = value.strip_prefix('"').unwrap_or(value);
    let id = value.split(['"', ' ', ')']).next().unwrap_or("");
    let valid = id.len() == 10 && id.bytes().all(|b| b.is_ascii_alphanumeric());
    valid.then_some(id)
}

/// The designated requirement of a release build from the output of `codesign -d -r-`.
///
/// The requirement must name [`BUNDLE_ID`], an Apple anchor and a Team ID. A build that is
/// unsigned, ad-hoc signed (a `cdhash` only), signed under another identifier or not readable
/// gives an error, so the update never trusts a signer that the running app does not have.
pub fn parse_designated_requirement(output: &str) -> Result<String, String> {
    const REFUSED: &str = "Cannot verify update signature because this copy of FileDeck is \
                           not signed with a release Developer ID.";
    let requirement = designated_line(output).ok_or(REFUSED)?;
    let identifier = format!("identifier \"{BUNDLE_ID}\"");
    let valid = requirement.starts_with(&identifier)
        && requirement.contains("anchor apple generic")
        && team_id(requirement).is_some()
        && !requirement.contains("cdhash")
        && !requirement.contains(" or ")
        && !requirement.contains(['\n', '\r']);
    if valid {
        Ok(requirement.to_owned())
    } else {
        Err(REFUSED.to_owned())
    }
}

/// Reads the designated requirement of the running app.
fn running_requirement(app: &Path) -> Result<String, String> {
    let out = Command::new("codesign")
        .args(["-d", "-r-"])
        .arg(app)
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("Cannot run the signature check: {e}"))?;
    // codesign writes the requirement to stdout. Older versions used stderr.
    let mut text = String::from_utf8_lossy(&out.stdout).into_owned();
    text.push('\n');
    text.push_str(&String::from_utf8_lossy(&out.stderr));
    parse_designated_requirement(&text)
}

/// What the macOS install needs from this app, checked before anything is downloaded.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MacTarget {
    /// The running `FileDeck.app`.
    pub app: PathBuf,
    /// The designated requirement that the update must meet.
    pub requirement: String,
}

fn macos_preflight() -> Result<MacTarget, String> {
    let exe = std::env::current_exe().map_err(|e| format!("Cannot find this app: {e}"))?;
    let app = app_bundle_of(&exe).ok_or("In-app install requires running from FileDeck.app")?;
    reject_translocated(&app)?;
    let parent = app
        .parent()
        .ok_or("Cannot find the folder of FileDeck.app.")?;
    ensure_writable(parent)?;
    let requirement = running_requirement(&app)?;
    Ok(MacTarget { app, requirement })
}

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

/// Unmounts the disk image. Tries a clean detach and then a forced one.
fn detach(mnt: &Path) -> bool {
    let run = |force: bool| {
        let mut cmd = Command::new("hdiutil");
        cmd.arg("detach").arg(mnt).arg("-quiet");
        if force {
            cmd.arg("-force");
        }
        cmd.stdin(Stdio::null())
            .output()
            .is_ok_and(|o| o.status.success())
    };
    run(false) || run(true)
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

/// Where the new copy waits next to the app until the swap.
pub fn new_app_path(target: &Path, pid: u32) -> PathBuf {
    target.with_file_name(format!(".FileDeck.app.new.{pid}"))
}

/// Mounts the disk image, checks the app inside against the signer of the running app and
/// copies it next to the running app. Detaches the image on every path.
fn stage_macos(dmg: &Path, dir: &Path, mac: &MacTarget, new: &Path) -> Result<(), String> {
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
    let staged = if app.is_dir() {
        run_ok(
            Command::new("codesign")
                .args(["--verify", "--deep", "--strict", "-R"])
                // a leading `=` makes codesign read the text as the requirement itself
                .arg(format!("={}", mac.requirement))
                .arg(&app),
            "The signature check",
        )
        .and_then(|()| {
            let _ = fs::remove_dir_all(new);
            run_ok(
                Command::new("ditto").arg(&app).arg(new),
                "Copying the new app",
            )
        })
    } else {
        Err("The disk image has no FileDeck.app.".to_owned())
    };
    if staged.is_err() {
        let _ = fs::remove_dir_all(new);
    }
    detach(&mnt);
    staged
}

/// Removes the disk image and the empty folders. Never removes a folder that still holds a
/// mount.
fn cleanup_macos_staging(dir: &Path, dmg_name: &str) {
    let _ = fs::remove_file(dir.join(dmg_name));
    let _ = fs::remove_dir(dir.join("mnt"));
    let _ = fs::remove_dir(dir);
}

fn install_macos(dmg: &Path, dir: &Path, mac: &MacTarget) -> Result<(), String> {
    let pid = std::process::id();
    let new = new_app_path(&mac.app, pid);
    stage_macos(dmg, dir, mac, &new)?;
    let started = spawn_detached(
        Command::new("sh")
            .arg("-c")
            .arg(MACOS_HELPER)
            .arg("--")
            .arg(pid.to_string())
            .arg(&mac.app)
            .arg(&new),
    );
    if let Err(e) = started {
        let _ = fs::remove_dir_all(&new);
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

/// Parsed Authenticode signature state for a Windows executable.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WindowsSignature {
    pub status: String,
    pub thumbprint: String,
}

/// Parses `STATUS|THUMBPRINT` output from PowerShell `Get-AuthenticodeSignature`.
pub fn parse_authenticode_output(output: &str) -> Result<WindowsSignature, String> {
    let line = output
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .ok_or_else(|| "Windows signature check produced no output.".to_owned())?;
    let (status, thumbprint) = line.split_once('|').unwrap_or((line, ""));
    Ok(WindowsSignature {
        status: status.trim().to_owned(),
        thumbprint: thumbprint.trim().to_ascii_uppercase(),
    })
}

/// Verifies that a downloaded Windows update carries a valid Authenticode signature and,
/// when the running executable is itself signed, matches the same publisher certificate.
pub fn check_windows_signature(
    running: Option<&WindowsSignature>,
    candidate: &WindowsSignature,
    allow_unsigned: bool,
) -> Result<(), String> {
    if candidate.status.eq_ignore_ascii_case("Valid") && !candidate.thumbprint.is_empty() {
        if let Some(cur) = running
            && cur.status.eq_ignore_ascii_case("Valid")
            && !cur.thumbprint.is_empty()
            && cur.thumbprint != candidate.thumbprint
        {
            return Err(
                "The update is signed by a different publisher than the running app.".to_owned(),
            );
        }
        return Ok(());
    }
    if allow_unsigned {
        return Ok(());
    }
    Err(format!(
        "Update publisher signature check failed (status: {}). Install manually or set FILEDECK_ALLOW_UNSIGNED_UPDATE=1 for unsigned builds.",
        if candidate.status.is_empty() {
            "NotSigned"
        } else {
            &candidate.status
        }
    ))
}

fn read_windows_signature(path: &Path) -> Result<WindowsSignature, String> {
    let out = Command::new("powershell.exe")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "$s = Get-AuthenticodeSignature -LiteralPath $env:FILEDECK_VERIFY_PATH; \
             $t = if ($s.SignerCertificate) { $s.SignerCertificate.Thumbprint } else { '' }; \
             Write-Output \"$($s.Status)|$t\"",
        ])
        .env("FILEDECK_VERIFY_PATH", path)
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("Cannot run Windows signature check: {e}"))?;
    if !out.status.success() {
        return Err("Windows signature check failed to run.".to_owned());
    }
    parse_authenticode_output(&String::from_utf8_lossy(&out.stdout))
}

fn allow_unsigned_windows_update() -> bool {
    cfg!(debug_assertions)
        || std::env::var("FILEDECK_ALLOW_UNSIGNED_UPDATE")
            .ok()
            .as_deref()
            == Some("1")
}

fn install_windows(new: &Path) -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| format!("Cannot find this app: {e}"))?;
    let allow_unsigned = allow_unsigned_windows_update();
    let candidate = read_windows_signature(new)?;
    let running = read_windows_signature(&exe).ok();
    check_windows_signature(running.as_ref(), &candidate, allow_unsigned)?;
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
            Policy::Api,
            "",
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
        // refuse before any download when this app cannot replace itself
        let mac = if platform == Platform::MacosArm64 {
            Some(macos_preflight()?)
        } else {
            None
        };
        let dir = staging_dir()?;
        let running = crate::ui::version();
        let result = fetch_verified(pack, &dir, running, stage).and_then(|file| {
            stage(Stage::Installing);
            match (platform, &mac) {
                (Platform::MacosArm64, Some(mac)) => install_macos(&file, &dir, mac),
                (Platform::WindowsX64, _) => install_windows(&file),
                _ => Err(MANUAL_UPDATE_NOTE.to_owned()),
            }
        });
        if mac.is_some() {
            // the image is detached and the new app is copied: only empty folders remain
            cleanup_macos_staging(&dir, &pack.name);
        } else {
            remove_staging(&dir);
        }
        result
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    fn asset_in(tag: &str, name: &str) -> Asset {
        Asset {
            name: name.to_owned(),
            browser_download_url: format!(
                "https://github.com/DynacomSolutions/filedeck/releases/download/{tag}/{name}"
            ),
            size: 10,
        }
    }

    fn asset(name: &str) -> Asset {
        asset_in("desktop-v0.10.8", name)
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
                asset_in(tag, &mac),
                asset_in(tag, &format!("{mac}.sha256")),
                asset_in(tag, &win),
                asset_in(tag, &format!("{win}.sha256")),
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
        // the script text holds no path: it reads $1 to $4
        assert!(MACOS_HELPER.contains(r#"pid="$1"; target="$2"; new="$3"; steps="${4:-150}""#));
        assert!(!MACOS_HELPER.contains("/Users"));
        assert!(!MACOS_HELPER.contains("/Applications"));
        for step in [
            ".FileDeck.app.old.",
            r#"mv "$target" "$old""#,
            r#"mv "$new" "$target""#,
            r#"mv "$old" "$target""#,
            "open -n",
        ] {
            assert!(MACOS_HELPER.contains(step), "{step}");
        }
        // the slow work is done in Rust before the app quits
        for step in ["ditto", "hdiutil", "codesign", "dmg"] {
            assert!(!MACOS_HELPER.contains(step), "{step}");
        }
    }

    #[test]
    fn the_helper_never_opens_the_app_when_the_old_process_stays() {
        let exit = MACOS_HELPER.find("exit 1").unwrap();
        let open = MACOS_HELPER.find("open -n").unwrap();
        assert!(exit < open);
        assert_eq!(MACOS_HELPER.matches("open -n").count(), 1);
    }

    /// Runs the helper with a fake `open` that writes `opened` in `dir`. Gives the target
    /// app, the `opened` marker, the new app and whether the helper succeeded.
    #[cfg(unix)]
    fn run_helper(dir: &Path, pid: u32, steps: u32) -> (PathBuf, PathBuf, PathBuf, bool) {
        use std::os::unix::fs::PermissionsExt;
        let bin = dir.join("bin");
        fs::create_dir(&bin).unwrap();
        let opened = dir.join("opened");
        let open = bin.join("open");
        fs::write(
            &open,
            format!("#!/bin/sh\necho \"$@\" > '{}'\n", opened.display()),
        )
        .unwrap();
        fs::set_permissions(&open, fs::Permissions::from_mode(0o755)).unwrap();
        let target = dir.join("FileDeck.app");
        let new = new_app_path(&target, pid);
        fs::create_dir(&target).unwrap();
        fs::write(target.join("v"), b"old").unwrap();
        fs::create_dir(&new).unwrap();
        fs::write(new.join("v"), b"new").unwrap();
        let status = Command::new("sh")
            .arg("-c")
            .arg(MACOS_HELPER)
            .arg("--")
            .arg(pid.to_string())
            .arg(&target)
            .arg(&new)
            .arg(steps.to_string())
            .env("PATH", format!("{}:/usr/bin:/bin", bin.display()))
            .status()
            .unwrap();
        (target, opened, new, status.success())
    }

    #[cfg(unix)]
    #[test]
    fn the_helper_swaps_the_app_and_opens_it_once_the_old_process_has_quit() {
        let dir = scratch("helper-ok");
        let mut child = Command::new("true").spawn().unwrap();
        let pid = child.id();
        child.wait().unwrap();
        let (target, opened, new, ok) = run_helper(&dir, pid, 5);
        assert!(ok);
        assert_eq!(fs::read(target.join("v")).unwrap(), b"new");
        assert!(opened.exists());
        assert!(!new.exists());
        assert!(!dir.join(format!(".FileDeck.app.old.{pid}")).exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn the_helper_keeps_the_old_app_and_opens_nothing_when_the_old_process_stays() {
        let dir = scratch("helper-alive");
        let mut child = Command::new("sleep").arg("20").spawn().unwrap();
        let (target, opened, new, ok) = run_helper(&dir, child.id(), 2);
        let _ = child.kill();
        let _ = child.wait();
        // the helper gives up with a failure status, removes the new copy and opens nothing
        assert!(!ok);
        assert!(!new.exists());
        assert_eq!(fs::read(target.join("v")).unwrap(), b"old");
        assert!(!opened.exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_new_app_waits_next_to_the_old_one() {
        assert_eq!(
            new_app_path(Path::new("/Applications/FileDeck.app"), 42),
            PathBuf::from("/Applications/.FileDeck.app.new.42")
        );
    }

    #[test]
    fn an_app_translocation_path_is_refused() {
        let moved =
            Path::new("/private/var/folders/ab/xyz/AppTranslocation/1234-ABCD/d/FileDeck.app");
        let err = reject_translocated(moved).unwrap_err();
        assert!(err.starts_with("Move FileDeck.app to Applications before updating"));
        assert!(reject_translocated(Path::new("/Applications/FileDeck.app")).is_ok());
        assert!(reject_translocated(Path::new("/Users/t/Downloads/FileDeck.app")).is_ok());
    }

    #[test]
    fn a_folder_that_cannot_be_written_is_refused() {
        let dir = scratch("writable");
        assert!(ensure_writable(&dir).is_ok());
        // the probe leaves nothing behind
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 0);
        let err = ensure_writable(&dir.join("missing")).unwrap_err();
        assert!(err.contains("Move FileDeck.app to Applications before updating"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&dir, fs::Permissions::from_mode(0o555)).unwrap();
            // a user that is root can write anyway: only check when the folder refuses
            let can_write = fs::File::create(dir.join("probe")).is_ok();
            if !can_write {
                assert!(ensure_writable(&dir).is_err());
            }
            fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).unwrap();
        }
        let _ = fs::remove_dir_all(&dir);
    }

    const DEVELOPER_ID: &str = r#"designated => identifier "solutions.dynacom.filedeck" and anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] /* exists */ and certificate leaf[field.1.2.840.113635.100.6.1.13] /* exists */ and certificate leaf[subject.OU] = ABCDE12345"#;

    #[test]
    fn a_developer_id_requirement_is_taken_as_it_is() {
        let want = DEVELOPER_ID.strip_prefix("designated => ").unwrap();
        assert_eq!(parse_designated_requirement(DEVELOPER_ID).unwrap(), want);
        // codesign prints the path on another line and may quote the team
        let noisy = format!(
            "Executable=/Applications/FileDeck.app/Contents/MacOS/filedeck\n{}\n",
            DEVELOPER_ID.replace("= ABCDE12345", "= \"ABCDE12345\"")
        );
        assert!(parse_designated_requirement(&noisy).is_ok());
    }

    #[test]
    fn an_ad_hoc_or_unsigned_app_is_refused() {
        for bad in [
            "",
            "\n\n",
            "designated =>",
            "designated => ",
            "designated => cdhash H\"0123456789abcdef0123456789abcdef01234567\"",
            "Executable=/x\n",
            "not a requirement",
            "code object is not signed at all",
        ] {
            let err = parse_designated_requirement(bad).unwrap_err();
            assert!(
                err.starts_with("Cannot verify update signature because this copy of FileDeck"),
                "{bad:?}"
            );
        }
    }

    #[test]
    fn a_requirement_for_another_identifier_or_signer_is_refused() {
        for bad in [
            DEVELOPER_ID.replace("solutions.dynacom.filedeck", "com.evil.app"),
            DEVELOPER_ID.replace("solutions.dynacom.filedeck", "solutions.dynacom.filedeck2"),
            DEVELOPER_ID.replace("anchor apple generic", "anchor trusted"),
            DEVELOPER_ID.replace(
                "certificate leaf[subject.OU]",
                "certificate leaf[subject.CN]",
            ),
            DEVELOPER_ID.replace("ABCDE12345", ""),
            DEVELOPER_ID.replace("ABCDE12345", "SHORT"),
            format!("{DEVELOPER_ID} or cdhash H\"01\""),
            format!(
                "designated => identifier \"com.evil.app\" or {}",
                DEVELOPER_ID.strip_prefix("designated => ").unwrap()
            ),
            // an ad-hoc requirement that only mentions the identifier
            "designated => identifier \"solutions.dynacom.filedeck\" and cdhash H\"01\"".to_owned(),
        ] {
            assert!(parse_designated_requirement(&bad).is_err(), "{bad}");
        }
    }

    // ---- fetch rules ----

    const TAG: &str = "desktop-v0.10.8";

    #[test]
    fn the_release_list_may_only_redirect_to_the_api_host() {
        let api = "https://api.github.com/repos/DynacomSolutions/filedeck/releases?per_page=100";
        assert!(url_allowed(Policy::Api, api, true, ""));
        assert!(url_allowed(
            Policy::Api,
            "https://API.github.com/x",
            false,
            ""
        ));
        for bad in [
            "https://github.com/DynacomSolutions/filedeck",
            "https://objects.githubusercontent.com/x",
            "https://evil.example.com/x",
            "https://api.github.com.evil.example.com/x",
            "https://api.github.com:8443/x",
            "https://user@api.github.com/x",
            "http://api.github.com/x",
            "",
        ] {
            assert!(!url_allowed(Policy::Api, bad, true, ""), "{bad}");
            assert!(!url_allowed(Policy::Api, bad, false, ""), "{bad}");
        }
        assert!(RELEASES_URL.starts_with("https://api.github.com/"));
        assert!(RELEASES_URL.ends_with("per_page=100"));
    }

    #[test]
    fn the_first_download_address_must_sit_under_the_release_tag() {
        let base = format!("https://github.com/DynacomSolutions/filedeck/releases/download/{TAG}");
        let good = format!("{base}/filedeck-0.10.8-macos-arm64.dmg");
        assert!(url_allowed(Policy::Download, &good, true, TAG));
        for bad in [
            "https://github.com/DynacomSolutions/filedeck/releases/download/desktop-v0.10.9/a.dmg",
            "https://github.com/DynacomSolutions/filedeck/releases/download/desktop-v0.10.8/",
            "https://github.com/DynacomSolutions/filedeck/releases/download/desktop-v0.10.8",
            "https://github.com/DynacomSolutions/filedeck/releases/download/desktop-v0.10.8/../../x",
            "https://github.com/DynacomSolutions/filedeck/releases/download/desktop-v0.10.8/a%2f.dmg",
            "https://github.com/DynacomSolutions/other/releases/download/desktop-v0.10.8/a.dmg",
            "https://github.com/evil/filedeck/releases/download/desktop-v0.10.8/a.dmg",
            "https://github.com/DynacomSolutions/filedeck/archive/main.zip",
            "https://objects.githubusercontent.com/x/a.dmg",
            "https://evil.example.com/DynacomSolutions/filedeck/releases/download/desktop-v0.10.8/a.dmg",
        ] {
            assert!(!url_allowed(Policy::Download, bad, true, TAG), "{bad}");
        }
        assert!(!url_allowed(Policy::Download, &good, true, ""));
        assert!(!release_asset_url(&good, "desktop-v0.10.8/../x"));
    }

    #[test]
    fn a_download_redirect_may_go_to_any_trusted_host() {
        for ok in [
            "https://objects.githubusercontent.com/x?y=1",
            "https://release-assets.githubusercontent.com/github-production/a",
            "https://github.com/anything/else",
        ] {
            assert!(url_allowed(Policy::Download, ok, false, TAG), "{ok}");
        }
        for bad in [
            "https://evil.example.com/a",
            "https://api.github.com/a",
            "http://objects.githubusercontent.com/a",
        ] {
            assert!(!url_allowed(Policy::Download, bad, false, TAG), "{bad}");
        }
    }

    #[test]
    fn a_package_on_another_release_path_never_matches() {
        let mut rel = release("desktop-v0.10.8", "0.10.8");
        for a in &mut rel.assets {
            a.browser_download_url = format!(
                "https://github.com/DynacomSolutions/filedeck/releases/download/desktop-v0.10.7/{}",
                a.name
            );
        }
        assert_eq!(
            select_update(&[rel], "0.10.7", Platform::MacosArm64).unwrap(),
            None
        );
        let ok = select_update(
            &[release("desktop-v0.10.8", "0.10.8")],
            "0.10.7",
            Platform::MacosArm64,
        )
        .unwrap()
        .unwrap();
        assert_eq!(ok.package.unwrap().tag, "desktop-v0.10.8");
    }

    #[test]
    fn a_download_of_the_wrong_size_is_deleted() {
        let dir = scratch("size");
        let file = dir.join("a.bin");
        fs::write(&file, b"hello").unwrap();
        // no size listed: nothing to compare
        assert!(enforce_size(&file, 0).is_ok());
        assert!(enforce_size(&file, 5).is_ok());
        assert!(file.exists());
        for wrong in [4, 6, 1024] {
            fs::write(&file, b"hello").unwrap();
            let err = enforce_size(&file, wrong).unwrap_err();
            assert!(err.contains("5 bytes"), "{err}");
            assert!(!file.exists());
        }
        // a missing file is a failure too
        assert!(enforce_size(&file, 5).is_err());
        let _ = fs::remove_dir_all(&dir);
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
