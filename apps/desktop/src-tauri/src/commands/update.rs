//! GitHub release updater for the desktop app.
//!
//! Three commands cover the whole flow:
//!
//! * [`update_check`] — fetch the latest GitHub release for the public
//!   `NekoYume517/z-notes` repository, compare its tag against this build's
//!   version and pick the best asset (Windows installer first, then the
//!   portable executable);
//! * [`update_download`] — download that asset into the per-user temp updates
//!   folder while streaming `update:progress` events to the UI;
//! * [`update_install`] — launch an installer, or (for the portable build)
//!   spawn a hidden PowerShell script that waits for this process to exit,
//!   replaces the running executable and restarts it, then quit.
//!
//! Network access is done here in Rust with `ureq` (rustls + bundled webpki
//! roots), so the webview CSP and CORS rules never come into play and no
//! GitHub token is needed for the public release API. Pure helpers (version
//! comparison, asset selection, URL/file-name validation, response parsing,
//! script generation) are kept separate so they can be unit-tested without a
//! network or a desktop window.

use std::fs::{self, File};
use std::io::{self, BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use specta::Type;
use tauri::{AppHandle, Emitter};

use super::{AppError, ErrorCode};

/// Public GitHub repository whose releases drive updates.
pub const UPDATE_REPO: &str = "NekoYume517/z-notes";
/// Default GitHub "latest release" API endpoint.
pub const DEFAULT_UPDATE_API_URL: &str =
    "https://api.github.com/repos/NekoYume517/z-notes/releases/latest";
/// Public releases page opened by the "打开发布页" button.
pub const UPDATE_RELEASES_URL: &str = "https://github.com/NekoYume517/z-notes/releases";
/// User-Agent required by the GitHub REST API.
pub const UPDATE_USER_AGENT: &str = "Z-Notes-Updater";
/// Event emitted while an update asset downloads.
pub const UPDATE_PROGRESS_EVENT: &str = "update:progress";
/// Environment override for the release API (tests / mirrors).
const UPDATE_API_ENV: &str = "ZNOTES_UPDATE_API_URL";
/// Timeout for the small release metadata request.
const CHECK_TIMEOUT_SECS: u64 = 20;
/// Overall timeout for downloading a release asset.
const DOWNLOAD_TIMEOUT_SECS: u64 = 300;
/// Folder (under the OS temp directory) that holds downloaded update files.
const UPDATES_DIR_NAME: &str = "znotes-updates";
/// Progress events are emitted at most this often (bytes between events).
const PROGRESS_EMIT_BYTES: u64 = 128 * 1024;
/// Progress events are emitted at most this often (wall clock).
const PROGRESS_EMIT_INTERVAL: Duration = Duration::from_millis(100);

/* -------------------------------------------------------------------------- */
/* IPC DTOs                                                                    */
/* -------------------------------------------------------------------------- */

/// The release asset selected for this platform.
#[derive(Debug, Clone, PartialEq, Serialize, Type)]
pub struct UpdateAssetDto {
    /// Original asset file name from the release.
    pub name: String,
    /// Direct download URL.
    pub url: String,
    /// Asset size in bytes (0 when GitHub did not report one).
    pub size: f64,
    /// `installer`, `portable` or `other`.
    pub kind: String,
}

/// Result of [`update_check`].
#[derive(Debug, Clone, PartialEq, Serialize, Type)]
pub struct UpdateInfoDto {
    /// Version of the running build (without a leading `v`).
    pub current_version: String,
    /// Latest release version (without a leading `v`).
    pub latest_version: String,
    /// True when the latest release is newer than the running build.
    pub has_update: bool,
    /// Release page URL.
    pub release_url: String,
    /// Human release title.
    pub release_name: String,
    /// Release notes (Markdown body from GitHub).
    pub notes: String,
    /// Release publish timestamp (ISO-8601) when GitHub reported one.
    pub published_at: Option<String>,
    /// Best matching downloadable asset, when the release has one.
    pub asset: Option<UpdateAssetDto>,
    /// Unix seconds when this check ran.
    pub checked_at: f64,
}

/// Result of [`update_download`].
#[derive(Debug, Clone, PartialEq, Serialize, Type)]
pub struct DownloadedUpdateDto {
    /// Absolute path of the downloaded file.
    pub path: String,
    /// Downloaded size in bytes.
    pub size: f64,
    /// Sanitised file name.
    pub name: String,
}

/* -------------------------------------------------------------------------- */
/* Version comparison                                                          */
/* -------------------------------------------------------------------------- */

/// Parsed semantic version: `major.minor.patch` with an optional pre-release tag.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Semver {
    pub major: u64,
    pub minor: u64,
    pub patch: u64,
    pub pre: Option<String>,
}

/// Strip one leading `v`/`V` from a tag name.
pub fn normalize_version_tag(raw: &str) -> String {
    let trimmed = raw.trim();
    trimmed
        .strip_prefix('v')
        .or_else(|| trimmed.strip_prefix('V'))
        .unwrap_or(trimmed)
        .trim()
        .to_string()
}

/// Parse `x.y.z` (also accepting `x.y`, `x`, a leading `v`, and a `-pre`
/// suffix). Returns `None` when the core contains non-numeric parts.
pub fn parse_semver(raw: &str) -> Option<Semver> {
    let trimmed = normalize_version_tag(raw);
    if trimmed.is_empty() {
        return None;
    }
    // Drop build metadata (`+…`) first, then split off the pre-release (`-…`).
    let without_build = trimmed.split('+').next().unwrap_or("");
    let (core, pre) = match without_build.split_once('-') {
        Some((core, pre)) => (core, Some(pre.trim().to_string()).filter(|s| !s.is_empty())),
        None => (without_build, None),
    };
    if core.is_empty() {
        return None;
    }
    let parts: Vec<&str> = core.split('.').collect();
    if parts.is_empty() || parts.len() > 4 {
        return None;
    }
    let mut numbers = [0u64; 3];
    for (index, part) in parts.iter().take(3).enumerate() {
        if part.is_empty() || !part.chars().all(|ch| ch.is_ascii_digit()) {
            return None;
        }
        numbers[index] = part.parse::<u64>().ok()?;
    }
    Some(Semver {
        major: numbers[0],
        minor: numbers[1],
        patch: numbers[2],
        pre,
    })
}

/// Ordering for two parsed versions: numeric core first, then a release is
/// newer than its own pre-release, and two pre-releases compare as text.
pub fn compare_semver(a: &Semver, b: &Semver) -> std::cmp::Ordering {
    use std::cmp::Ordering;
    match (a.major, a.minor, a.patch).cmp(&(b.major, b.minor, b.patch)) {
        Ordering::Equal => match (&a.pre, &b.pre) {
            (None, None) => Ordering::Equal,
            (None, Some(_)) => Ordering::Greater,
            (Some(_), None) => Ordering::Less,
            (Some(left), Some(right)) => left.cmp(right),
        },
        other => other,
    }
}

/// Whether `latest` is strictly newer than `current`. Unparsable latest
/// versions are never treated as an update; unparsable current versions fall
/// back to a plain inequality check.
pub fn is_newer_version(latest: &str, current: &str) -> bool {
    match (parse_semver(latest), parse_semver(current)) {
        (Some(newer), Some(older)) => compare_semver(&newer, &older) == std::cmp::Ordering::Greater,
        (None, _) => false,
        (Some(_), None) => {
            let latest = normalize_version_tag(latest);
            let current = normalize_version_tag(current);
            !latest.is_empty() && latest != current
        }
    }
}

/* -------------------------------------------------------------------------- */
/* GitHub release parsing                                                      */
/* -------------------------------------------------------------------------- */

#[derive(Debug, Clone, Deserialize)]
struct GithubAsset {
    #[serde(default)]
    name: String,
    #[serde(default)]
    browser_download_url: String,
    #[serde(default)]
    size: u64,
}

#[derive(Debug, Clone, Deserialize)]
struct GithubRelease {
    #[serde(default)]
    tag_name: String,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    html_url: Option<String>,
    #[serde(default)]
    published_at: Option<String>,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    assets: Vec<GithubAsset>,
}

/// Classify an asset file name for a platform (`windows`, `macos`, `linux`).
/// Returns the kind (`installer`, `portable`, `other`) and a priority where a
/// lower number wins.
fn classify_asset(name: &str, os: &str) -> Option<(&'static str, u8)> {
    let lower = name.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return None;
    }
    match os {
        "windows" => {
            if lower.ends_with(".exe") && lower.contains("setup") {
                Some(("installer", 0))
            } else if lower.ends_with(".msi") {
                Some(("installer", 1))
            } else if lower.ends_with(".exe") {
                Some(("portable", 2))
            } else {
                None
            }
        }
        "macos" => {
            if lower.ends_with(".dmg") {
                Some(("installer", 0))
            } else if lower.ends_with(".app.tar.gz") {
                Some(("portable", 1))
            } else {
                None
            }
        }
        _ => {
            if lower.ends_with(".appimage") {
                Some(("portable", 0))
            } else if lower.ends_with(".deb") || lower.ends_with(".rpm") {
                Some(("installer", 1))
            } else {
                None
            }
        }
    }
}

/// Choose the best release asset for `os`: installer first, portable second.
fn choose_asset(assets: &[GithubAsset], os: &str) -> Option<UpdateAssetDto> {
    let mut best: Option<(u8, &GithubAsset, &'static str)> = None;
    for asset in assets {
        if asset.browser_download_url.trim().is_empty() {
            continue;
        }
        let Some((kind, rank)) = classify_asset(&asset.name, os) else {
            continue;
        };
        if best.map_or(true, |(best_rank, _, _)| rank < best_rank) {
            best = Some((rank, asset, kind));
        }
    }
    best.map(|(_, asset, kind)| UpdateAssetDto {
        name: asset.name.trim().to_string(),
        url: asset.browser_download_url.trim().to_string(),
        size: asset.size as f64,
        kind: kind.to_string(),
    })
}

fn no_update(current: &str, now: f64) -> UpdateInfoDto {
    UpdateInfoDto {
        current_version: normalize_version_tag(current),
        latest_version: normalize_version_tag(current),
        has_update: false,
        release_url: UPDATE_RELEASES_URL.to_string(),
        release_name: String::new(),
        notes: String::new(),
        published_at: None,
        asset: None,
        checked_at: now,
    }
}

/// Turn a GitHub API response into [`UpdateInfoDto`]. A 404 (repository has no
/// release yet) is reported as "already up to date" rather than an error.
pub fn parse_release_response(
    status: u16,
    body: &str,
    current: &str,
    now: f64,
    os: &str,
) -> Result<UpdateInfoDto, AppError> {
    if status == 404 {
        return Ok(no_update(current, now));
    }
    if status == 403 || status == 429 {
        return Err(AppError::new(
            ErrorCode::Io,
            "检查更新失败：GitHub 请求过于频繁，请稍后再试",
        ));
    }
    if status >= 500 {
        return Err(AppError::new(
            ErrorCode::Io,
            format!("检查更新失败：GitHub 服务暂时不可用（HTTP {status}）"),
        ));
    }
    if !(200..300).contains(&status) {
        return Err(AppError::new(
            ErrorCode::Io,
            format!("检查更新失败：GitHub 返回错误（HTTP {status}）"),
        ));
    }
    let release: GithubRelease = serde_json::from_str(body).map_err(|error| {
        AppError::with_detail(
            ErrorCode::Internal,
            "检查更新失败：无法解析 GitHub 返回的数据",
            error.to_string(),
        )
    })?;
    if release.draft || release.tag_name.trim().is_empty() {
        return Ok(no_update(current, now));
    }
    let latest = normalize_version_tag(&release.tag_name);
    let current_version = normalize_version_tag(current);
    let has_update = is_newer_version(&latest, &current_version);
    let release_url = release
        .html_url
        .as_deref()
        .map(str::trim)
        .filter(|url| url.starts_with("https://github.com/"))
        .map(str::to_string)
        .unwrap_or_else(|| {
            format!(
                "https://github.com/{UPDATE_REPO}/releases/tag/{}",
                release.tag_name.trim()
            )
        });
    let release_name = release
        .name
        .as_deref()
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| release.tag_name.trim().to_string());
    Ok(UpdateInfoDto {
        current_version,
        latest_version: latest,
        has_update,
        release_url,
        release_name,
        notes: release.body.unwrap_or_default(),
        published_at: release
            .published_at
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string),
        asset: choose_asset(&release.assets, os),
        checked_at: now,
    })
}

/* -------------------------------------------------------------------------- */
/* Download validation                                                         */
/* -------------------------------------------------------------------------- */

fn split_https_authority(url: &str) -> Option<(&str, &str)> {
    let rest = url.strip_prefix("https://")?;
    if rest.is_empty() || rest.chars().any(|ch| ch.is_whitespace() || ch.is_control()) {
        return None;
    }
    let (authority, path) = match rest.find('/') {
        Some(index) => (&rest[..index], &rest[index..]),
        None => (rest, ""),
    };
    if authority.is_empty() || authority.contains('@') || authority.contains(':') {
        // Reject embedded credentials and non-default ports.
        return None;
    }
    Some((authority, path))
}

/// Only GitHub release hosts are valid download origins. The initial URL must
/// be an `https://github.com/NekoYume517/z-notes/releases/...` link (or one of
/// GitHub's release-asset CDN hosts); ureq follows GitHub's redirects itself.
pub fn validate_download_url(raw: &str) -> Result<(), String> {
    let url = raw.trim();
    let Some((authority, path)) = split_https_authority(url) else {
        return Err("下载地址必须是 GitHub 的 https 链接".to_string());
    };
    let host = authority.to_ascii_lowercase();
    let lower_path = path.to_ascii_lowercase();
    match host.as_str() {
        "github.com" | "www.github.com" => {
            if lower_path.starts_with("/nekoyume517/z-notes/releases/") {
                Ok(())
            } else {
                Err("下载地址必须指向 Z-Notes 的 GitHub 发布资源".to_string())
            }
        }
        "objects.githubusercontent.com"
        | "release-assets.githubusercontent.com"
        | "github-releases.githubusercontent.com" => {
            if path.len() > 1 {
                Ok(())
            } else {
                Err("下载地址缺少资源路径".to_string())
            }
        }
        _ => Err("下载地址必须来自 GitHub".to_string()),
    }
}

/// Sanitise a release asset name into a safe basename: strips any directory
/// component, replaces reserved characters, blocks `..`, keeps the extension
/// and caps the length.
pub fn sanitize_asset_name(raw: &str) -> String {
    let base = raw.rsplit(['/', '\\']).next().unwrap_or("").trim();
    let mut cleaned = String::with_capacity(base.len());
    for ch in base.chars() {
        if ch.is_control() || matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') {
            cleaned.push('_');
        } else {
            cleaned.push(ch);
        }
    }
    while cleaned.contains("..") {
        cleaned = cleaned.replace("..", "_");
    }
    let cleaned = cleaned.trim().trim_end_matches(['.', ' ']).to_string();
    if cleaned.is_empty() || cleaned == "." || cleaned == "_" {
        return "update.bin".to_string();
    }
    // Cap the length while keeping the extension.
    const MAX_NAME_CHARS: usize = 120;
    let char_count = cleaned.chars().count();
    if char_count <= MAX_NAME_CHARS {
        return cleaned;
    }
    let extension = Path::new(&cleaned)
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| format!(".{ext}"))
        .filter(|ext| ext.len() <= 16)
        .unwrap_or_default();
    let keep = MAX_NAME_CHARS.saturating_sub(extension.chars().count());
    let stem: String = cleaned.chars().take(keep).collect();
    format!("{stem}{extension}")
}

/// Root folder for downloaded update files (`<temp>/znotes-updates`).
pub fn updates_root() -> PathBuf {
    std::env::temp_dir().join(UPDATES_DIR_NAME)
}

/// Verify that `path` is an existing file inside `root` (after resolving
/// symlinks/`..`). Used before launching or copying anything.
pub fn ensure_inside_root(path: &Path, root: &Path) -> Result<PathBuf, String> {
    let canonical_root =
        fs::canonicalize(root).map_err(|_| "更新文件不存在，请重新下载".to_string())?;
    let canonical_path =
        fs::canonicalize(path).map_err(|_| "更新文件不存在，请重新下载".to_string())?;
    if !canonical_path.starts_with(&canonical_root) {
        return Err("更新文件不在下载目录中".to_string());
    }
    if !canonical_path.is_file() {
        return Err("更新文件不存在，请重新下载".to_string());
    }
    Ok(canonical_path)
}

/* -------------------------------------------------------------------------- */
/* HTTP                                                                        */
/* -------------------------------------------------------------------------- */

fn http_agent(timeout: Duration) -> ureq::Agent {
    #[allow(deprecated)]
    let provider = std::sync::Arc::new(rustls::crypto::ring::default_provider());
    let tls = ureq::tls::TlsConfig::builder()
        .provider(ureq::tls::TlsProvider::Rustls)
        .root_certs(ureq::tls::RootCerts::WebPki)
        .unversioned_rustls_crypto_provider(provider)
        .build();
    let config = ureq::Agent::config_builder()
        .timeout_global(Some(timeout))
        .timeout_connect(Some(timeout.min(Duration::from_secs(CHECK_TIMEOUT_SECS))))
        .http_status_as_error(false)
        .tls_config(tls)
        .user_agent(UPDATE_USER_AGENT)
        .build();
    ureq::Agent::new_with_config(config)
}

fn map_net_error(prefix: &str, error: ureq::Error) -> AppError {
    let reason = match error {
        ureq::Error::Timeout(_) => "请求超时，请检查网络后重试".to_string(),
        ureq::Error::HostNotFound => "无法连接 GitHub，请检查网络".to_string(),
        other => format!("无法连接 GitHub（{other}）"),
    };
    AppError::new(ErrorCode::Io, format!("{prefix}：{reason}"))
}

fn unix_now_secs() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs_f64())
        .unwrap_or(0.0)
}

/// Fetch and evaluate the latest release from `api_url`.
pub(crate) fn check_for_update(
    api_url: &str,
    current: &str,
    now: f64,
    agent: &ureq::Agent,
) -> Result<UpdateInfoDto, AppError> {
    let mut response = agent
        .get(api_url)
        .header("accept", "application/vnd.github+json")
        .header("x-github-api-version", "2022-11-28")
        .call()
        .map_err(|error| map_net_error("检查更新失败", error))?;
    let status = response.status().as_u16();
    let body = response.body_mut().read_to_string().map_err(|error| {
        AppError::new(
            ErrorCode::Io,
            format!("检查更新失败：读取 GitHub 响应失败（{error}）"),
        )
    })?;
    parse_release_response(status, &body, current, now, std::env::consts::OS)
}

/// Check GitHub for a newer release of the desktop app.
#[tauri::command]
pub fn update_check() -> Result<UpdateInfoDto, AppError> {
    let api_url = std::env::var(UPDATE_API_ENV)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| DEFAULT_UPDATE_API_URL.to_string());
    let agent = http_agent(Duration::from_secs(CHECK_TIMEOUT_SECS));
    check_for_update(&api_url, env!("CARGO_PKG_VERSION"), unix_now_secs(), &agent)
}

/// Copy `reader` into `writer` while reporting progress. Returns total bytes.
pub fn copy_stream_with_progress<R: Read, W: Write, F: FnMut(u64, Option<u64>)>(
    mut reader: R,
    total: Option<u64>,
    mut writer: W,
    mut on_progress: F,
) -> io::Result<u64> {
    let mut buffer = vec![0u8; 64 * 1024];
    let mut downloaded: u64 = 0;
    on_progress(0, total);
    loop {
        let read = reader.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        writer.write_all(&buffer[..read])?;
        downloaded += read as u64;
        on_progress(downloaded, total);
    }
    writer.flush()?;
    Ok(downloaded)
}

/// JSON payload of the `update:progress` event: `{ downloaded, total, percent }`.
/// Sent as a plain JSON value (like the AI event stream) rather than a typed
/// DTO — the frontend reads the three numeric fields directly.
fn progress_payload(downloaded: u64, total: Option<u64>) -> serde_json::Value {
    let percent = total
        .filter(|value| *value > 0)
        .map(|value| ((downloaded as f64 / value as f64) * 100.0).clamp(0.0, 100.0));
    serde_json::json!({
        "downloaded": downloaded as f64,
        "total": total.map(|value| value as f64),
        "percent": percent,
    })
}

/// Download a release asset into `<temp>/znotes-updates/<timestamp>/<name>`.
#[tauri::command]
pub fn update_download(
    app: AppHandle,
    url: String,
    asset_name: String,
) -> Result<DownloadedUpdateDto, AppError> {
    validate_download_url(&url)
        .map_err(|message| AppError::new(ErrorCode::InvalidQuery, message))?;
    let name = sanitize_asset_name(&asset_name);
    let agent = http_agent(Duration::from_secs(DOWNLOAD_TIMEOUT_SECS));
    let mut response = agent
        .get(url.trim())
        .header("accept", "application/octet-stream")
        .call()
        .map_err(|error| map_net_error("下载更新失败", error))?;
    let status = response.status().as_u16();
    if !(200..300).contains(&status) {
        return Err(AppError::new(
            ErrorCode::Io,
            format!("下载更新失败：GitHub 返回错误（HTTP {status}）"),
        ));
    }
    let total = response
        .headers()
        .get("content-length")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.trim().parse::<u64>().ok());

    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or(0);
    let dir = updates_root().join(stamp.to_string());
    fs::create_dir_all(&dir).map_err(|error| {
        AppError::with_detail(ErrorCode::Io, "无法创建更新下载目录", error.to_string())
    })?;
    let final_path = dir.join(&name);
    let part_path = dir.join(format!("{name}.part"));
    let file = File::create(&part_path).map_err(|error| {
        AppError::with_detail(ErrorCode::Io, "无法创建更新文件", error.to_string())
    })?;
    let mut writer = BufWriter::new(file);

    let mut last_emit_bytes: u64 = 0;
    let mut last_emit_at = std::time::Instant::now();
    let mut last_downloaded: u64 = 0;
    let result = copy_stream_with_progress(
        response.body_mut().as_reader(),
        total,
        &mut writer,
        |downloaded, total| {
            last_downloaded = downloaded;
            let now = std::time::Instant::now();
            if downloaded == 0
                || downloaded.saturating_sub(last_emit_bytes) >= PROGRESS_EMIT_BYTES
                || now.duration_since(last_emit_at) >= PROGRESS_EMIT_INTERVAL
            {
                last_emit_bytes = downloaded;
                last_emit_at = now;
                let _ = app.emit(UPDATE_PROGRESS_EVENT, progress_payload(downloaded, total));
            }
        },
    );
    let downloaded = match result {
        Ok(bytes) => bytes,
        Err(error) => {
            let _ = fs::remove_file(&part_path);
            return Err(AppError::with_detail(
                ErrorCode::Io,
                "下载更新失败：写入文件时出错",
                error.to_string(),
            ));
        }
    };
    drop(writer);
    if let Some(expected) = total {
        if downloaded != expected {
            let _ = fs::remove_file(&part_path);
            return Err(AppError::new(
                ErrorCode::Io,
                "下载更新失败：文件不完整，请重试",
            ));
        }
    }
    if downloaded == 0 {
        let _ = fs::remove_file(&part_path);
        return Err(AppError::new(ErrorCode::Io, "下载更新失败：文件为空"));
    }
    fs::rename(&part_path, &final_path).map_err(|error| {
        let _ = fs::remove_file(&part_path);
        AppError::with_detail(
            ErrorCode::Io,
            "下载更新失败：无法保存文件",
            error.to_string(),
        )
    })?;
    let _ = app.emit(
        UPDATE_PROGRESS_EVENT,
        progress_payload(last_downloaded.max(downloaded), total.or(Some(downloaded))),
    );
    Ok(DownloadedUpdateDto {
        path: final_path.to_string_lossy().to_string(),
        size: downloaded as f64,
        name,
    })
}

/* -------------------------------------------------------------------------- */
/* Installation                                                                */
/* -------------------------------------------------------------------------- */

/// Argument flag that turns this executable (when copied to the updates
/// folder) into the portable-update helper.
pub const UPDATE_APPLY_FLAG: &str = "--apply-update";

/// Arguments of the portable-update helper process.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PortableUpdatePlan {
    pub target_exe: PathBuf,
    pub new_exe: PathBuf,
}

/// Parse `--apply-update <target_exe> <new_exe>` from process arguments.
pub fn parse_update_helper_args(args: &[String]) -> Option<PortableUpdatePlan> {
    let position = args.iter().position(|arg| arg == UPDATE_APPLY_FLAG)?;
    let target = args.get(position + 1)?.trim().to_string();
    let new = args.get(position + 2)?.trim().to_string();
    if target.is_empty() || new.is_empty() {
        return None;
    }
    Some(PortableUpdatePlan {
        target_exe: PathBuf::from(target),
        new_exe: PathBuf::from(new),
    })
}

/// Copy `new_exe` over `target_exe`, retrying while the old process still
/// holds the target file open. Stops after `attempts` tries.
pub fn replace_executable_with(
    new_exe: &Path,
    target_exe: &Path,
    attempts: u32,
    mut copy: impl FnMut(&Path, &Path) -> io::Result<()>,
    mut sleep: impl FnMut(Duration),
) -> Result<(), String> {
    let tries = attempts.max(1);
    let mut last_error: Option<io::Error> = None;
    for attempt in 0..tries {
        match copy(new_exe, target_exe) {
            Ok(()) => return Ok(()),
            Err(error) => {
                last_error = Some(error);
                if attempt + 1 < tries {
                    sleep(Duration::from_millis(500));
                }
            }
        }
    }
    Err(match last_error {
        Some(error) => format!("无法替换程序文件：{error}"),
        None => "无法替换程序文件".to_string(),
    })
}

/// Called at the very start of `run()`: when launched with `--apply-update`,
/// wait for the target executable to be released, copy the downloaded build
/// over it, restart it and exit with the helper's status.
pub fn run_update_helper_from_args() -> Option<i32> {
    let args: Vec<String> = std::env::args().collect();
    if !args.iter().any(|arg| arg == UPDATE_APPLY_FLAG) {
        return None;
    }
    let Some(plan) = parse_update_helper_args(&args) else {
        return Some(1);
    };
    let replaced = replace_executable_with(
        &plan.new_exe,
        &plan.target_exe,
        120,
        |new_exe, target_exe| fs::copy(new_exe, target_exe).map(|_| ()),
        std::thread::sleep,
    );
    if replaced.is_err() {
        return Some(1);
    }
    let spawned = std::process::Command::new(&plan.target_exe).spawn();
    let _ = fs::remove_file(&plan.new_exe);
    Some(if spawned.is_ok() { 0 } else { 1 })
}

/// Validate `kind` + file extension and make sure the file lives in the
/// updates download folder.
fn validate_install_target(raw_path: &str, kind: &str, root: &Path) -> Result<PathBuf, AppError> {
    let path = ensure_inside_root(Path::new(raw_path), root)
        .map_err(|message| AppError::new(ErrorCode::InvalidQuery, message))?;
    let extension = path
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.to_ascii_lowercase())
        .unwrap_or_default();
    match kind {
        "installer" => {
            if extension == "exe" || extension == "msi" {
                Ok(path)
            } else {
                Err(AppError::new(
                    ErrorCode::InvalidQuery,
                    "更新文件不是可执行的安装程序",
                ))
            }
        }
        "portable" => {
            if extension == "exe" {
                Ok(path)
            } else {
                Err(AppError::new(
                    ErrorCode::InvalidQuery,
                    "更新文件不是可执行的程序",
                ))
            }
        }
        _ => Err(AppError::new(
            ErrorCode::InvalidQuery,
            "当前更新文件类型不支持自动安装",
        )),
    }
}

/// Launch the downloaded installer, or replace the portable executable and
/// restart. Returns once the installer/script has been started.
#[tauri::command]
pub fn update_install(app: AppHandle, path: String, kind: String) -> Result<(), AppError> {
    let root = updates_root();
    let target = validate_install_target(&path, kind.trim(), &root)?;
    let extension = target
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.to_ascii_lowercase())
        .unwrap_or_default();

    if kind.trim() == "installer" {
        let mut command = if extension == "msi" {
            let mut cmd = std::process::Command::new("msiexec");
            cmd.arg("/i").arg(&target);
            cmd
        } else {
            std::process::Command::new(&target)
        };
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x0800_0000);
        }
        command.spawn().map_err(|error| {
            AppError::with_detail(ErrorCode::Io, "无法启动安装程序", error.to_string())
        })?;
        return Ok(());
    }

    #[cfg(not(windows))]
    {
        let _ = app;
        let _ = target;
        Err(AppError::new(
            ErrorCode::InvalidQuery,
            "当前平台暂不支持自动安装，请手动打开下载的更新文件",
        ))
    }

    #[cfg(windows)]
    {
        let current_exe = std::env::current_exe().map_err(|error| {
            AppError::with_detail(ErrorCode::Io, "无法定位当前程序路径", error.to_string())
        })?;
        let dir = target
            .parent()
            .ok_or_else(|| AppError::new(ErrorCode::Io, "无法创建更新程序"))?;
        let helper_path = dir.join("znotes-update-helper.exe");
        // A copy of this executable is the helper: it waits for this process
        // to exit, copies the new build over the running exe and restarts it.
        fs::copy(&current_exe, &helper_path).map_err(|error| {
            AppError::with_detail(ErrorCode::Io, "无法创建更新程序", error.to_string())
        })?;
        let mut command = std::process::Command::new(&helper_path);
        command
            .arg(UPDATE_APPLY_FLAG)
            .arg(&current_exe)
            .arg(&target);
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x0800_0000);
        }
        command.spawn().map_err(|error| {
            let _ = fs::remove_file(&helper_path);
            AppError::with_detail(ErrorCode::Io, "无法启动更新程序", error.to_string())
        })?;
        app.exit(0);
        Ok(())
    }
}

/* -------------------------------------------------------------------------- */
/* Tests                                                                       */
/* -------------------------------------------------------------------------- */

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;
    use std::net::TcpListener;

    fn asset(name: &str, url: &str, size: u64) -> GithubAsset {
        GithubAsset {
            name: name.to_string(),
            browser_download_url: url.to_string(),
            size,
        }
    }

    #[test]
    fn semver_comparison_handles_prefixes_and_non_numeric_tags() {
        assert!(is_newer_version("v0.2.0", "0.1.0"));
        assert!(is_newer_version("0.2.0", "v0.1.0"));
        assert!(!is_newer_version("v0.1.0", "0.1.0"));
        assert!(!is_newer_version("0.1.0", "v0.1.0"));
        assert!(!is_newer_version("0.1.0", "0.1.0"));
        assert!(is_newer_version("0.1.10", "0.1.9"));
        assert!(is_newer_version("1.0", "0.9.9"));
        assert!(!is_newer_version("0.1", "0.1.0"));
        assert!(is_newer_version("0.2.0-beta.1", "0.1.0"));
        assert!(!is_newer_version("0.2.0-beta.1", "0.2.0"));
        assert!(is_newer_version("0.2.0", "0.2.0-rc.1"));
        assert!(!is_newer_version("abc", "0.1.0"));
        assert!(!is_newer_version("", "0.1.0"));
        assert_eq!(
            parse_semver("v1.2.3+build.5").map(|v| (v.major, v.minor, v.patch)),
            Some((1, 2, 3))
        );
        assert!(parse_semver("1.x.3").is_none());
        assert_eq!(normalize_version_tag("v0.2.0"), "0.2.0");
    }

    #[test]
    fn asset_selection_prefers_setup_then_msi_then_portable() {
        let assets = vec![
            asset(
                "Z-Notes_0.2.0_x64-portable.exe",
                "https://github.com/a/b/releases/download/v0.2.0/portable.exe",
                10,
            ),
            asset(
                "Z-Notes_0.2.0_x64-setup.exe.sig",
                "https://github.com/a/b/releases/download/v0.2.0/setup.exe.sig",
                1,
            ),
            asset(
                "Z-Notes_0.2.0_x64_en-US.msi",
                "https://github.com/a/b/releases/download/v0.2.0/app.msi",
                20,
            ),
            asset(
                "Z-Notes_0.2.0_x64-setup.exe",
                "https://github.com/a/b/releases/download/v0.2.0/setup.exe",
                30,
            ),
        ];
        let chosen = choose_asset(&assets, "windows").expect("asset");
        assert_eq!(chosen.name, "Z-Notes_0.2.0_x64-setup.exe");
        assert_eq!(chosen.kind, "installer");
        assert_eq!(chosen.size, 30.0);

        let msi_only = vec![
            asset(
                "Z-Notes_0.2.0_x64-portable.exe",
                "https://example.com/portable.exe",
                10,
            ),
            asset(
                "Z-Notes_0.2.0_x64_en-US.msi",
                "https://example.com/app.msi",
                20,
            ),
        ];
        let chosen = choose_asset(&msi_only, "windows").expect("msi");
        assert_eq!(chosen.kind, "installer");
        assert_eq!(chosen.name, "Z-Notes_0.2.0_x64_en-US.msi");

        let portable_only = vec![asset("znotes-desktop.exe", "https://example.com/p.exe", 10)];
        let chosen = choose_asset(&portable_only, "windows").expect("portable");
        assert_eq!(chosen.kind, "portable");

        let none = vec![asset("notes.zip", "https://example.com/notes.zip", 1)];
        assert!(choose_asset(&none, "windows").is_none());
        assert!(choose_asset(&[], "windows").is_none());

        // Assets without a download URL are ignored.
        let broken = vec![asset("Z-Notes-setup.exe", "", 10)];
        assert!(choose_asset(&broken, "windows").is_none());
    }

    #[test]
    fn other_platforms_choose_dmg_and_appimage() {
        let mac = vec![asset(
            "Z-Notes_0.2.0_aarch64.dmg",
            "https://example.com/a.dmg",
            1,
        )];
        assert_eq!(
            choose_asset(&mac, "macos").map(|a| a.kind),
            Some("installer".to_string())
        );
        let linux = vec![asset(
            "Z-Notes_0.2.0_amd64.AppImage",
            "https://example.com/a.AppImage",
            1,
        )];
        assert_eq!(
            choose_asset(&linux, "linux").map(|a| a.kind),
            Some("portable".to_string())
        );
    }

    #[test]
    fn release_json_parses_update_details_and_notes() {
        let body = r###"{
            "tag_name": "v0.2.0",
            "name": "Z-Notes 0.2.0",
            "body": "## 更新内容\n\n- 新增自动更新",
            "html_url": "https://github.com/NekoYume517/z-notes/releases/tag/v0.2.0",
            "published_at": "2026-12-20T10:00:00Z",
            "draft": false,
            "prerelease": false,
            "assets": [
                { "name": "Z-Notes_0.2.0_x64-setup.exe", "browser_download_url": "https://github.com/NekoYume517/z-notes/releases/download/v0.2.0/Z-Notes_0.2.0_x64-setup.exe", "size": 1234 }
            ]
        }"###;
        let info =
            parse_release_response(200, body, "0.1.0", 1_700_000_000.0, "windows").expect("parse");
        assert_eq!(info.current_version, "0.1.0");
        assert_eq!(info.latest_version, "0.2.0");
        assert!(info.has_update);
        assert_eq!(info.release_name, "Z-Notes 0.2.0");
        assert_eq!(info.notes, "## 更新内容\n\n- 新增自动更新");
        assert_eq!(info.published_at.as_deref(), Some("2026-12-20T10:00:00Z"));
        assert_eq!(info.checked_at, 1_700_000_000.0);
        let asset = info.asset.expect("asset");
        assert_eq!(asset.kind, "installer");
        assert_eq!(asset.size, 1234.0);
    }

    #[test]
    fn same_or_older_release_reports_no_update() {
        let body = r#"{"tag_name":"v0.1.0","draft":false,"assets":[]}"#;
        let info = parse_release_response(200, body, "0.1.0", 42.0, "windows").expect("parse");
        assert!(!info.has_update);
        assert_eq!(info.latest_version, "0.1.0");
        assert!(info.asset.is_none());

        let draft = r#"{"tag_name":"v9.9.9","draft":true,"assets":[]}"#;
        let info = parse_release_response(200, draft, "0.1.0", 42.0, "windows").expect("parse");
        assert!(!info.has_update);
        assert_eq!(info.latest_version, "0.1.0");
    }

    #[test]
    fn missing_release_404_is_not_an_error() {
        let info =
            parse_release_response(404, r#"{"message":"Not Found"}"#, "0.1.0", 7.0, "windows")
                .expect("404 is latest");
        assert!(!info.has_update);
        assert_eq!(info.latest_version, "0.1.0");
        assert_eq!(info.checked_at, 7.0);
        assert!(parse_release_response(500, "{}", "0.1.0", 7.0, "windows").is_err());
        assert!(parse_release_response(403, "{}", "0.1.0", 7.0, "windows").is_err());
        assert!(parse_release_response(200, "not json", "0.1.0", 7.0, "windows").is_err());
    }

    #[test]
    fn download_urls_are_limited_to_github_release_hosts() {
        assert!(validate_download_url(
            "https://github.com/NekoYume517/z-notes/releases/download/v0.2.0/Z-Notes_setup.exe"
        )
        .is_ok());
        assert!(validate_download_url(
            "https://objects.githubusercontent.com/github-production-release-asset/123/abc"
        )
        .is_ok());
        assert!(validate_download_url(
            "https://release-assets.githubusercontent.com/github-production-release-asset/123"
        )
        .is_ok());
        assert!(validate_download_url(
            "http://github.com/NekoYume517/z-notes/releases/download/v0.2.0/a.exe"
        )
        .is_err());
        assert!(validate_download_url(
            "https://example.com/NekoYume517/z-notes/releases/download/a.exe"
        )
        .is_err());
        assert!(
            validate_download_url("https://github.com/other/repo/releases/download/v1/a.exe")
                .is_err()
        );
        assert!(validate_download_url(
            "https://github.com.evil.example/NekoYume517/z-notes/releases/x"
        )
        .is_err());
        assert!(validate_download_url(
            "https://user@github.com/NekoYume517/z-notes/releases/download/v1/a.exe"
        )
        .is_err());
        assert!(validate_download_url(
            "https://github.com:8443/NekoYume517/z-notes/releases/download/v1/a.exe"
        )
        .is_err());
        assert!(validate_download_url("file:///C:/Windows/System32/cmd.exe").is_err());
        assert!(validate_download_url("https://objects.githubusercontent.com/").is_err());
        assert!(validate_download_url("not a url").is_err());
    }

    #[test]
    fn asset_names_are_sanitized_to_safe_basenames() {
        assert_eq!(
            sanitize_asset_name("Z-Notes_0.2.0_x64-setup.exe"),
            "Z-Notes_0.2.0_x64-setup.exe"
        );
        assert_eq!(sanitize_asset_name("../../evil.exe"), "evil.exe");
        assert_eq!(
            sanitize_asset_name("C:\\Temp\\Z-Notes setup.exe"),
            "Z-Notes setup.exe"
        );
        assert_eq!(sanitize_asset_name("a<b>c:d?.exe"), "a_b_c_d_.exe");
        assert_eq!(sanitize_asset_name("  ..  "), "update.bin");
        assert_eq!(sanitize_asset_name(""), "update.bin");
        assert_eq!(sanitize_asset_name("更新程序.exe"), "更新程序.exe");
        let long = format!("{}.exe", "a".repeat(300));
        let cleaned = sanitize_asset_name(&long);
        assert!(cleaned.chars().count() <= 120);
        assert!(cleaned.ends_with(".exe"));
    }

    #[test]
    fn download_paths_must_stay_inside_the_updates_folder() {
        let root = tempfile::tempdir().expect("tempdir");
        let inside = root.path().join("asset.exe");
        fs::write(&inside, b"x").expect("write");
        assert!(ensure_inside_root(&inside, root.path()).is_ok());

        let outside = tempfile::tempdir().expect("outside");
        let outside_file = outside.path().join("other.exe");
        fs::write(&outside_file, b"x").expect("write");
        assert!(ensure_inside_root(&outside_file, root.path()).is_err());
        assert!(ensure_inside_root(&root.path().join("missing.exe"), root.path()).is_err());
    }

    #[test]
    fn install_target_requires_supported_kind_and_extension() {
        let root = tempfile::tempdir().expect("tempdir");
        let exe = root.path().join("Z-Notes-setup.exe");
        let msi = root.path().join("Z-Notes.msi");
        let txt = root.path().join("notes.txt");
        fs::write(&exe, b"x").expect("write");
        fs::write(&msi, b"x").expect("write");
        fs::write(&txt, b"x").expect("write");
        assert!(validate_install_target(exe.to_str().unwrap(), "installer", root.path()).is_ok());
        assert!(validate_install_target(msi.to_str().unwrap(), "installer", root.path()).is_ok());
        assert!(validate_install_target(exe.to_str().unwrap(), "portable", root.path()).is_ok());
        assert!(validate_install_target(txt.to_str().unwrap(), "installer", root.path()).is_err());
        assert!(validate_install_target(exe.to_str().unwrap(), "script", root.path()).is_err());
        let outside = tempfile::tempdir().expect("outside");
        let outside_exe = outside.path().join("evil.exe");
        fs::write(&outside_exe, b"x").expect("write");
        assert!(
            validate_install_target(outside_exe.to_str().unwrap(), "installer", root.path())
                .is_err()
        );
    }

    #[test]
    fn helper_args_parse_target_and_new_executable() {
        let args = vec![
            "znotes-update-helper.exe".to_string(),
            "--apply-update".to_string(),
            "C:\\Program Files\\Z-Notes\\znotes-desktop.exe".to_string(),
            "C:\\Users\\张三\\AppData\\Local\\Temp\\znotes-updates\\1\\Z-Notes portable.exe"
                .to_string(),
        ];
        let plan = parse_update_helper_args(&args).expect("plan");
        assert_eq!(
            plan.target_exe,
            PathBuf::from("C:\\Program Files\\Z-Notes\\znotes-desktop.exe")
        );
        assert_eq!(
            plan.new_exe,
            PathBuf::from(
                "C:\\Users\\张三\\AppData\\Local\\Temp\\znotes-updates\\1\\Z-Notes portable.exe"
            )
        );
        assert!(
            parse_update_helper_args(&["app.exe".to_string(), "--other".to_string()]).is_none()
        );
        assert!(
            parse_update_helper_args(&["app.exe".to_string(), "--apply-update".to_string()])
                .is_none()
        );
        assert!(parse_update_helper_args(&[
            "app.exe".to_string(),
            "--apply-update".to_string(),
            " ".to_string(),
            "b.exe".to_string(),
        ])
        .is_none());
    }

    #[test]
    fn portable_replace_retries_until_the_old_process_releases_the_exe() {
        let mut copies = 0;
        let mut sleeps = 0;
        replace_executable_with(
            Path::new("new.exe"),
            Path::new("target.exe"),
            5,
            |_, _| {
                copies += 1;
                if copies < 3 {
                    Err(io::Error::new(io::ErrorKind::PermissionDenied, "locked"))
                } else {
                    Ok(())
                }
            },
            |_| sleeps += 1,
        )
        .expect("replaced once unlocked");
        assert_eq!(copies, 3);
        assert_eq!(sleeps, 2);

        let mut attempts = 0;
        let error = replace_executable_with(
            Path::new("new.exe"),
            Path::new("target.exe"),
            2,
            |_, _| {
                attempts += 1;
                Err(io::Error::new(io::ErrorKind::PermissionDenied, "locked"))
            },
            |_| {},
        )
        .expect_err("still locked");
        assert_eq!(attempts, 2);
        assert!(error.contains("无法替换程序文件"));
    }

    #[test]
    fn stream_copy_reports_progress_and_total_bytes() {
        let data = vec![7u8; 150 * 1024];
        let mut out = Vec::new();
        let mut events = Vec::new();
        let written = copy_stream_with_progress(
            Cursor::new(data.as_slice()),
            Some(data.len() as u64),
            &mut out,
            |downloaded, total| events.push((downloaded, total)),
        )
        .expect("copy");
        assert_eq!(written, data.len() as u64);
        assert_eq!(out.len(), data.len());
        assert_eq!(events.first(), Some(&(0, Some(data.len() as u64))));
        assert_eq!(
            events.last(),
            Some(&(data.len() as u64, Some(data.len() as u64)))
        );
        assert!(events.len() >= 3);
        let payload = progress_payload(50, Some(200));
        assert_eq!(payload["downloaded"].as_f64(), Some(50.0));
        assert_eq!(payload["total"].as_f64(), Some(200.0));
        assert_eq!(payload["percent"].as_f64(), Some(25.0));
        let unknown = progress_payload(50, None);
        assert!(unknown["total"].is_null());
        assert!(unknown["percent"].is_null());
    }

    #[test]
    fn check_for_update_queries_the_configured_endpoint() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind stub");
        let port = listener.local_addr().expect("addr").port();
        let handle = std::thread::spawn(move || {
            let Ok((mut stream, _)) = listener.accept() else {
                return String::new();
            };
            let mut buf = Vec::new();
            let mut chunk = [0u8; 1024];
            loop {
                let n = stream.read(&mut chunk).unwrap_or(0);
                if n == 0 {
                    break;
                }
                buf.extend_from_slice(&chunk[..n]);
                if buf.windows(4).any(|w| w == b"\r\n\r\n") {
                    break;
                }
            }
            let body = r#"{"tag_name":"v0.3.0","name":"0.3.0","body":"notes","html_url":"https://github.com/NekoYume517/z-notes/releases/tag/v0.3.0","assets":[]}"#;
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = stream.write_all(response.as_bytes());
            let _ = stream.flush();
            String::from_utf8_lossy(&buf).to_string()
        });
        let agent = http_agent(Duration::from_secs(5));
        let info = check_for_update(
            &format!("http://127.0.0.1:{port}/repos/NekoYume517/z-notes/releases/latest"),
            "0.1.0",
            100.0,
            &agent,
        )
        .expect("check");
        assert!(info.has_update);
        assert_eq!(info.latest_version, "0.3.0");
        let request = handle.join().expect("join");
        assert!(request
            .to_ascii_lowercase()
            .contains("user-agent: z-notes-updater"));
        assert!(request.starts_with("GET /repos/NekoYume517/z-notes/releases/latest"));
    }
}
