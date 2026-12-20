//! Account and signed-in device management for the desktop settings page (N71).
//!
//! The server owns accounts, sessions and the device registry (N68). This
//! module is the desktop's only path to those endpoints:
//!
//! * [`account_login`] — `POST /api/auth/login`; registers this device, stores
//!   the token pair in the vault's [`AuthStore`] and the account's email in a
//!   sibling profile file so a restart can show who is signed in;
//! * [`account_info`] — the local snapshot: signed-in state, email, device id
//!   and server address;
//! * [`account_logout`] — `POST /api/auth/logout`, then clears the local copy
//!   (offline logout still signs the user out locally);
//! * [`list_devices`] — `GET /api/devices`, transparently refreshing the access
//!   token first;
//! * [`revoke_device`] / [`revoke_all_devices`] — `DELETE /api/devices/{id}`,
//!   including the "sign out everywhere" action;
//! * [`app_info`] — the about section. (Opening the vault folder reuses the
//!   existing vault-checked `open_external` command; there is no separate
//!   command for it.)
//!
//! # When the login is dropped
//!
//! Only a definitive HTTP 401 — the server rejecting the access or refresh
//! token — clears the local session. Forbidden (403), rate-limited (429), 5xx
//! and network failures keep the cached tokens so the user can retry without
//! signing in again; see [`AUTH_REJECTED_DETAIL`].
//!
//! # Transport
//!
//! The desktop crate deliberately has no general-purpose HTTP client, so this
//! module speaks HTTP/1.1 over a plain `TcpStream` (the sync server accepts a
//! `ws://` address, which maps to `http://`). TLS (`wss://` / `https://`) is
//! not available in this build and is reported as an explicit, user-readable
//! state instead of an empty list. Every response is bounded by the same
//! read/write timeouts, and the startup/refresh paths never log token values.
//!
//! # Secrets
//!
//! Access and refresh tokens live in `<vault>/.znotes/auth.toml` through the
//! crash-safe [`AuthStore`]; only the account email, device id and server
//! address go into `<vault>/.znotes/account.json`. Neither file is part of the
//! note tree, so a Markdown export can never carry them.

use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::path::PathBuf;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use specta::Type;
use tauri::{AppHandle, State};

use znotes_core::auth::AuthStore;
use znotes_core::transport::{parse_server_url, Scheme, ServerEndpoint};
use znotes_core::write_atomic;

use super::{AppError, ErrorCode};
use crate::state::{AppState, VaultPaths};

/// How long a single HTTP request may take.
const HTTP_TIMEOUT: Duration = Duration::from_secs(10);
/// Refresh-token lifetime, mirrored from the server contract (30 days).
const REFRESH_TTL_SECS: i64 = 30 * 24 * 60 * 60;
/// Refresh the access token this many seconds before it actually lapses.
const REFRESH_LEEWAY_SECS: i64 = 30;
/// Local profile file (email/device/server), relative to `.znotes/`.
const ACCOUNT_FILE: &str = "account.json";
/// Profile file format version.
const PROFILE_VERSION: u32 = 1;

/* -------------------------------------------------------------------------- */
/* IPC DTOs                                                                    */
/* -------------------------------------------------------------------------- */

/// Local account snapshot rendered by the settings page.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
pub struct AccountInfoDto {
    /// Whether a renewable token pair is cached for this vault.
    pub signed_in: bool,
    /// Account email, when the local profile remembers the login.
    pub email: Option<String>,
    /// Account id reported by the server.
    pub user_id: Option<String>,
    /// Device id this installation registered with.
    pub device_id: Option<String>,
    /// Server address the account belongs to (`ws://host:port`).
    pub server_url: Option<String>,
    /// This device's display name, as registered with the server.
    pub device_name: String,
    /// This device's platform label (`windows`, `macos`, `linux`).
    pub platform: String,
}

impl AccountInfoDto {
    fn signed_out() -> Self {
        Self {
            signed_in: false,
            email: None,
            user_id: None,
            device_id: None,
            server_url: None,
            device_name: default_device_name(None),
            platform: std::env::consts::OS.to_string(),
        }
    }
}

/// One device row from `GET /api/devices`.
#[derive(Debug, Clone, PartialEq, Serialize, Type)]
pub struct DeviceDto {
    /// Stable device id.
    pub device_id: String,
    /// Human name chosen at login.
    pub name: String,
    /// Platform reported at login.
    pub platform: String,
    /// Keyed digest of the last IP; never the raw address.
    pub ip_digest: Option<String>,
    /// Unix seconds of the first registration.
    pub created_at: f64,
    /// Unix seconds of the most recent activity.
    pub last_active_at: f64,
    /// True for the device backing the calling token.
    pub current: bool,
}

/// Response of [`list_devices`].
#[derive(Debug, Clone, PartialEq, Serialize, Type)]
pub struct DeviceListDto {
    /// Devices, most recently active first (server order).
    pub devices: Vec<DeviceDto>,
}

/// Response of [`revoke_device`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
pub struct RevokeDeviceDto {
    /// Device that was revoked.
    pub device_id: String,
    /// Live sessions the server closed.
    pub revoked_sessions: u32,
}

/// One device whose revocation failed during "sign out everywhere".
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
pub struct RevokeFailureDto {
    /// Device id that could not be revoked.
    pub device_id: String,
    /// User-readable reason.
    pub message: String,
}

/// Response of [`revoke_all_devices`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
pub struct RevokeAllDto {
    /// Device ids the server revoked.
    pub revoked: Vec<String>,
    /// Devices that could not be revoked.
    pub failed: Vec<RevokeFailureDto>,
}

/// Build information for the about section.
#[derive(Debug, Clone, PartialEq, Serialize, Type)]
pub struct AppInfoDto {
    /// Application version from the Tauri package metadata.
    pub version: String,
    /// Unix seconds of the executable's build time (file mtime), when known.
    pub build_time: Option<f64>,
}

/* -------------------------------------------------------------------------- */
/* Local account storage                                                       */
/* -------------------------------------------------------------------------- */

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub(crate) struct ProfileFile {
    pub(crate) version: u32,
    pub(crate) device_id: String,
    pub(crate) server_url: Option<String>,
    pub(crate) email: Option<String>,
}

pub(crate) struct LocalAccount {
    pub(crate) profile_path: PathBuf,
    pub(crate) profile: ProfileFile,
    pub(crate) store: AuthStore,
    pub(crate) tokens: Option<znotes_core::auth::SessionTokens>,
}

impl LocalAccount {
    pub(crate) fn load(vault: &VaultPaths) -> Self {
        let meta = vault.vault_path.join(".znotes");
        let profile_path = meta.join(ACCOUNT_FILE);
        let store = AuthStore::at_path(meta.join(znotes_core::auth::AUTH_FILE));
        let profile = std::fs::read_to_string(&profile_path)
            .ok()
            .and_then(|text| serde_json::from_str::<ProfileFile>(&text).ok())
            .filter(|profile| profile.version <= PROFILE_VERSION)
            .unwrap_or_default();
        let tokens = store.load().ok().flatten();
        Self {
            profile_path,
            profile,
            store,
            tokens,
        }
    }

    pub(crate) fn signed_in(&self) -> bool {
        self.tokens
            .as_ref()
            .map(|tokens| !tokens.refresh_expired(now_unix()))
            .unwrap_or(false)
    }

    pub(crate) fn email(&self) -> Option<String> {
        self.profile.email.clone()
    }

    fn save_profile(&self) -> Result<(), AppError> {
        if let Some(parent) = self.profile_path.parent() {
            std::fs::create_dir_all(parent).map_err(|error| {
                AppError::with_detail(
                    ErrorCode::Io,
                    "无法保存账号信息：创建目录失败",
                    error.to_string(),
                )
            })?;
        }
        let mut profile = self.profile.clone();
        profile.version = PROFILE_VERSION;
        let text = serde_json::to_vec(&profile).map_err(|error| {
            AppError::with_detail(ErrorCode::Internal, "无法序列化账号信息", error.to_string())
        })?;
        write_atomic(&self.profile_path, &text).map_err(|error| {
            AppError::with_detail(ErrorCode::Io, "无法保存账号信息", error.to_string())
        })
    }

    pub(crate) fn clear_session(&mut self) -> Result<(), AppError> {
        self.store.clear().map_err(|error| {
            AppError::with_detail(ErrorCode::Io, "无法清除本地登录状态", error.to_string())
        })?;
        self.tokens = None;
        self.profile.email = None;
        self.save_profile()
    }
}

pub(crate) fn now_unix() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_secs() as i64)
        .unwrap_or(0)
}

fn vault_of(state: &AppState) -> Option<VaultPaths> {
    state.vault()
}

fn default_device_name(app: Option<&AppHandle>) -> String {
    let product = app
        .map(|app| app.package_info().name.clone())
        .filter(|name| !name.trim().is_empty())
        .unwrap_or_else(|| "Z-Notes".to_string());
    let host = std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "本机".to_string());
    format!("{host} · {product}")
}

fn new_device_id() -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_nanos())
        .unwrap_or(0);
    format!("dev-{:x}-{:x}", nanos, std::process::id())
}

/* -------------------------------------------------------------------------- */
/* Minimal HTTP/1.1 client                                                     */
/* -------------------------------------------------------------------------- */

#[derive(Debug)]
pub(crate) struct HttpResponse {
    pub(crate) status: u16,
    pub(crate) body: Vec<u8>,
}

pub(crate) fn endpoint_of(raw: &str) -> Result<(ServerEndpoint, String), AppError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(AppError::new(
            ErrorCode::InvalidQuery,
            "请填写服务器地址",
        ));
    }
    // A user may paste the HTTP spelling of the same server; normalise it to
    // the WebSocket spelling before validating.
    let normalised = if let Some(rest) = trimmed.strip_prefix("http://") {
        format!("ws://{rest}")
    } else if let Some(rest) = trimmed.strip_prefix("https://") {
        format!("wss://{rest}")
    } else {
        trimmed.to_string()
    };
    let endpoint = parse_server_url(&normalised).map_err(|error| {
        AppError::with_detail(
            ErrorCode::InvalidQuery,
            "服务器地址格式不正确（需以 ws:// 或 wss:// 开头）",
            error.to_string(),
        )
    })?;
    let display = format!("{}://{}", endpoint.scheme.as_str(), endpoint.authority());
    Ok((endpoint, display))
}

pub(crate) fn ensure_plain_transport(endpoint: &ServerEndpoint) -> Result<(), AppError> {
    if endpoint.scheme == Scheme::Wss {
        return Err(AppError::new(
            ErrorCode::Io,
            "当前版本暂不支持通过加密连接（wss://）管理账号与设备，请使用 ws:// 地址",
        ));
    }
    Ok(())
}

pub(crate) fn http_request(
    endpoint: &ServerEndpoint,
    method: &str,
    path: &str,
    bearer: Option<&str>,
    json_body: Option<&serde_json::Value>,
) -> Result<HttpResponse, String> {
    ensure_plain_transport(endpoint).map_err(|error| error.message)?;
    let address = (endpoint.host.as_str(), endpoint.port)
        .to_socket_addrs()
        .map_err(|error| format!("无法解析服务器地址：{error}"))?
        .next()
        .ok_or_else(|| "无法解析服务器地址".to_string())?;
    let mut stream = TcpStream::connect_timeout(&address, HTTP_TIMEOUT)
        .map_err(|error| format!("无法连接服务器：{error}"))?;
    stream
        .set_read_timeout(Some(HTTP_TIMEOUT))
        .map_err(|error| error.to_string())?;
    stream
        .set_write_timeout(Some(HTTP_TIMEOUT))
        .map_err(|error| error.to_string())?;

    let body = json_body
        .map(serde_json::to_vec)
        .transpose()
        .map_err(|error| error.to_string())?;
    let mut request = format!(
        "{method} {path} HTTP/1.1\r\nHost: {}\r\nConnection: close\r\nAccept: application/json\r\n",
        endpoint.authority()
    );
    if let Some(token) = bearer {
        request.push_str(&format!("Authorization: Bearer {token}\r\n"));
    }
    if let Some(body) = &body {
        request.push_str("Content-Type: application/json\r\n");
        request.push_str(&format!("Content-Length: {}\r\n", body.len()));
    }
    request.push_str("\r\n");
    stream
        .write_all(request.as_bytes())
        .map_err(|error| format!("发送请求失败：{error}"))?;
    if let Some(body) = body {
        stream
            .write_all(&body)
            .map_err(|error| format!("发送请求失败：{error}"))?;
    }

    let mut raw = Vec::new();
    stream
        .read_to_end(&mut raw)
        .map_err(|error| format!("读取服务器响应失败：{error}"))?;
    parse_http_response(&raw)
}

fn parse_http_response(raw: &[u8]) -> Result<HttpResponse, String> {
    let split = raw
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .ok_or_else(|| "服务器响应格式不正确".to_string())?;
    let head = String::from_utf8_lossy(&raw[..split]);
    let body = &raw[split + 4..];
    let mut lines = head.split("\r\n");
    let status_line = lines.next().ok_or_else(|| "服务器响应格式不正确".to_string())?;
    let status = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|value| value.parse::<u16>().ok())
        .ok_or_else(|| "服务器响应缺少状态码".to_string())?;
    let chunked = lines.any(|line| {
        line.split_once(':')
            .map(|(name, value)| {
                name.trim().eq_ignore_ascii_case("transfer-encoding")
                    && value.trim().to_ascii_lowercase().contains("chunked")
            })
            .unwrap_or(false)
    });
    let body = if chunked {
        decode_chunked(body)?
    } else {
        body.to_vec()
    };
    Ok(HttpResponse { status, body })
}

fn decode_chunked(mut data: &[u8]) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    loop {
        let line_end = data
            .windows(2)
            .position(|window| window == b"\r\n")
            .ok_or_else(|| "分块响应格式不正确".to_string())?;
        let line = String::from_utf8_lossy(&data[..line_end]);
        let size = usize::from_str_radix(line.trim().split(';').next().unwrap_or(""), 16)
            .map_err(|_| "分块响应格式不正确".to_string())?;
        data = &data[line_end + 2..];
        if size == 0 {
            break;
        }
        if data.len() < size {
            return Err("分块响应不完整".to_string());
        }
        out.extend_from_slice(&data[..size]);
        data = &data[size..];
        if data.starts_with(b"\r\n") {
            data = &data[2..];
        }
    }
    Ok(out)
}

#[derive(Deserialize)]
struct ServerErrorBody {
    error: Option<String>,
    message: Option<String>,
}

/// Stable `detail` marker for a definitive authentication rejection (HTTP 401).
///
/// A 401 is the only failure that means the cached token pair can never work
/// again. Everything else (403, 429, 5xx, network errors) is transient from the
/// account's point of view and must leave the stored session in place.
const AUTH_REJECTED_DETAIL: &str = "http_401";

pub(crate) fn http_error(status: u16, body: &[u8]) -> AppError {
    let parsed = serde_json::from_slice::<ServerErrorBody>(body).ok();
    let code = parsed.as_ref().and_then(|body| body.error.clone());
    let message = parsed
        .as_ref()
        .and_then(|body| body.message.clone())
        .unwrap_or_else(|| format!("服务器返回 HTTP {status}"));
    match status {
        // The token was rejected: only now may the local session be dropped.
        401 => AppError::with_detail(
            ErrorCode::InvalidQuery,
            "登录状态已失效，请重新登录",
            AUTH_REJECTED_DETAIL,
        ),
        403 => AppError::with_detail(
            ErrorCode::InvalidQuery,
            "服务器拒绝了这次操作",
            code.unwrap_or_else(|| "forbidden".to_string()),
        ),
        404 => AppError::with_detail(ErrorCode::NotFound, "设备不存在或已被撤销", message),
        409 => AppError::with_detail(
            ErrorCode::Conflict,
            "服务器状态已经变化，请刷新后重试",
            message,
        ),
        429 => AppError::with_detail(
            ErrorCode::Io,
            "服务器请求过于频繁，请稍后重试",
            format!("http_429:{}", code.unwrap_or_default()),
        ),
        500..=599 => AppError::with_detail(
            ErrorCode::Internal,
            "服务器暂时不可用，请稍后重试",
            format!("http_{status}"),
        ),
        400..=499 => AppError::with_detail(
            ErrorCode::InvalidQuery,
            message,
            format!("http_{status}"),
        ),
        _ => AppError::with_detail(ErrorCode::Internal, message, format!("http_{status}")),
    }
}

/// Whether `error` was produced by a definitive 401.
pub(crate) fn auth_rejected(error: &AppError) -> bool {
    error.detail.as_deref() == Some(AUTH_REJECTED_DETAIL)
}

/// Drop the cached session after the server definitively rejected it.
///
/// Transient failures are ignored: they must keep the login so the user can
/// retry instead of being signed out by one HTTP 500 or a flaky network.
pub(crate) fn clear_session_if_rejected(vault: &VaultPaths, error: &AppError) {
    if !auth_rejected(error) {
        return;
    }
    let mut account = LocalAccount::load(vault);
    let _ = account.clear_session();
}

pub(crate) fn parse_json<T: for<'de> Deserialize<'de>>(response: &HttpResponse) -> Result<T, AppError> {
    serde_json::from_slice(&response.body).map_err(|error| {
        AppError::with_detail(
            ErrorCode::Internal,
            "服务器返回了无法解析的数据",
            error.to_string(),
        )
    })
}

#[derive(Deserialize)]
struct ServerTokens {
    access_token: String,
    refresh_token: String,
    expires_in: i64,
    user_id: String,
    device_id: String,
}

impl ServerTokens {
    fn into_session(self, now: i64) -> znotes_core::auth::SessionTokens {
        znotes_core::auth::SessionTokens {
            user_id: self.user_id,
            device_id: self.device_id,
            access_token: self.access_token,
            refresh_token: self.refresh_token,
            access_expires_at: now.saturating_add(self.expires_in.max(0)),
            refresh_expires_at: now.saturating_add(REFRESH_TTL_SECS),
        }
    }
}

pub(crate) fn network_failure(endpoint: &ServerEndpoint, error: String) -> AppError {
    AppError::with_detail(
        ErrorCode::Io,
        format!("无法连接服务器（{}），请检查网络与服务器地址", endpoint.authority()),
        error,
    )
}

pub(crate) fn refreshed_tokens(
    account: &mut LocalAccount,
    endpoint: &ServerEndpoint,
    now: i64,
) -> Result<znotes_core::auth::SessionTokens, AppError> {
    refreshed_tokens_with(account, endpoint, now, false)
}

/// [`refreshed_tokens`] that always rotates the refresh token, even when the
/// locally cached access token still looks valid. Used after the server has
/// already rejected the access token: the server's view wins over the local
/// expiry (clock skew must not hand the same rejected token back forever).
pub(crate) fn refreshed_tokens_forced(
    account: &mut LocalAccount,
    endpoint: &ServerEndpoint,
    now: i64,
) -> Result<znotes_core::auth::SessionTokens, AppError> {
    refreshed_tokens_with(account, endpoint, now, true)
}

fn refreshed_tokens_with(
    account: &mut LocalAccount,
    endpoint: &ServerEndpoint,
    now: i64,
    force: bool,
) -> Result<znotes_core::auth::SessionTokens, AppError> {
    // Rotating a refresh token is single-use: the server revokes every device
    // session if the same refresh token is presented twice. Serialise the whole
    // "load, decide, rotate, persist" sequence with the collaboration path and
    // re-read the persisted pair once the gate is held, so a caller that waited
    // behind a rotation observes the new tokens instead of the consumed pair.
    let _gate = super::collab::lock_refresh_gate();
    if let Ok(Some(latest)) = account.store.load() {
        account.tokens = Some(latest);
    }
    let Some(tokens) = account.tokens.clone() else {
        return Err(AppError::new(
            ErrorCode::InvalidQuery,
            "尚未登录账号，无法访问设备列表",
        ));
    };
    if tokens.refresh_expired(now) {
        let _ = account.clear_session();
        return Err(AppError::new(
            ErrorCode::InvalidQuery,
            "登录已过期，请重新登录",
        ));
    }
    if !force && !tokens.access_expired(now + REFRESH_LEEWAY_SECS) {
        return Ok(tokens);
    }
    let response = http_request(
        endpoint,
        "POST",
        "/api/auth/refresh",
        None,
        Some(&serde_json::json!({ "refresh_token": tokens.refresh_token })),
    )
    .map_err(|error| network_failure(endpoint, error))?;
    if response.status != 200 {
        let error = http_error(response.status, &response.body);
        // Only a rejected refresh token (401) proves the pair is dead; drop it
        // so the UI shows the logged-out state. A 403, a rate limit, a 5xx or
        // a dropped connection leaves the pair untouched for a later retry.
        if auth_rejected(&error) {
            let _ = account.clear_session();
        }
        return Err(error);
    }
    let rotated: ServerTokens = parse_json(&response)?;
    let session = rotated.into_session(now);
    account.store.save(&session).map_err(|error| {
        AppError::with_detail(ErrorCode::Io, "无法保存新的登录令牌", error.to_string())
    })?;
    account.tokens = Some(session.clone());
    Ok(session)
}

/* -------------------------------------------------------------------------- */
/* Commands                                                                    */
/* -------------------------------------------------------------------------- */

/// Snapshot of the locally cached account, for the settings page.
#[tauri::command]
pub fn account_info(state: State<'_, AppState>) -> AccountInfoDto {
    let Some(vault) = vault_of(&state) else {
        return AccountInfoDto::signed_out();
    };
    let account = LocalAccount::load(&vault);
    let signed_in = account.signed_in();
    AccountInfoDto {
        signed_in,
        email: if signed_in { account.email() } else { None },
        user_id: if signed_in {
            account.tokens.as_ref().map(|tokens| tokens.user_id.clone())
        } else {
            None
        },
        device_id: if signed_in {
            account
                .tokens
                .as_ref()
                .map(|tokens| tokens.device_id.clone())
                .or_else(|| Some(account.profile.device_id.clone()).filter(|id| !id.is_empty()))
        } else {
            Some(account.profile.device_id.clone()).filter(|id| !id.is_empty())
        },
        server_url: account.profile.server_url.clone(),
        device_name: default_device_name(None),
        platform: std::env::consts::OS.to_string(),
    }
}

/// Sign in to an account and register this installation as a device.
#[tauri::command]
pub async fn account_login(
    app: AppHandle,
    state: State<'_, AppState>,
    server_url: String,
    email: String,
    password: String,
) -> Result<AccountInfoDto, AppError> {
    let vault = vault_of(&state).ok_or_else(|| {
        AppError::new(ErrorCode::InvalidQuery, "尚未打开笔记库，无法登录账号")
    })?;
    let email = email.trim().to_lowercase();
    if email.is_empty() {
        return Err(AppError::new(ErrorCode::InvalidQuery, "请填写邮箱"));
    }
    if password.is_empty() {
        return Err(AppError::new(ErrorCode::InvalidQuery, "请填写密码"));
    }
    let (endpoint, display) = endpoint_of(&server_url)?;
    ensure_plain_transport(&endpoint)?;

    let mut account = LocalAccount::load(&vault);
    if account.profile.device_id.is_empty() {
        account.profile.device_id = new_device_id();
    }
    let device_id = account.profile.device_id.clone();
    let device_name = default_device_name(Some(&app));
    let platform = std::env::consts::OS.to_string();
    let body = serde_json::json!({
        "email": email,
        "password": password,
        "device_id": device_id,
        "device_name": device_name,
        "platform": platform,
    });
    let request_endpoint = endpoint.clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        http_request(&request_endpoint, "POST", "/api/auth/login", None, Some(&body))
    })
    .await
    .map_err(|error| {
        AppError::with_detail(ErrorCode::Internal, "登录请求失败", error.to_string())
    })?
    .map_err(|error| network_failure(&endpoint, error))?;
    if response.status != 200 {
        // Login deliberately does not reveal whether the email exists, so the
        // server answers 401 for both a bad password and an unknown account.
        if response.status == 401 {
            return Err(AppError::new(
                ErrorCode::InvalidQuery,
                "邮箱或密码不正确",
            ));
        }
        return Err(http_error(response.status, &response.body));
    }
    let tokens: ServerTokens = parse_json(&response)?;
    let now = now_unix();
    let session = tokens.into_session(now);
    account.store.save(&session).map_err(|error| {
        AppError::with_detail(ErrorCode::Io, "无法保存登录令牌", error.to_string())
    })?;
    account.tokens = Some(session);
    account.profile.server_url = Some(display.clone());
    account.profile.email = Some(email);
    account.save_profile()?;

    Ok(AccountInfoDto {
        signed_in: true,
        email: account.email(),
        user_id: account.tokens.as_ref().map(|tokens| tokens.user_id.clone()),
        device_id: Some(device_id),
        server_url: Some(display),
        device_name,
        platform,
    })
}

/// Sign out of the account on this device. Always clears the local session,
/// even when the server cannot be reached.
#[tauri::command]
pub async fn account_logout(state: State<'_, AppState>) -> Result<AccountInfoDto, AppError> {
    let Some(vault) = vault_of(&state) else {
        return Ok(AccountInfoDto::signed_out());
    };
    let mut account = LocalAccount::load(&vault);
    if let (Some(server), Some(tokens)) =
        (account.profile.server_url.clone(), account.tokens.clone())
    {
        // Best effort: the local session is cleared regardless.
        if let Ok((endpoint, _)) = endpoint_of(&server) {
            let now = now_unix();
            let bearer = refreshed_tokens(&mut account, &endpoint, now)
                .map(|tokens| tokens.access_token)
                .unwrap_or(tokens.access_token);
            let request_endpoint = endpoint.clone();
            let _ = tauri::async_runtime::spawn_blocking(move || {
                http_request(
                    &request_endpoint,
                    "POST",
                    "/api/auth/logout",
                    Some(&bearer),
                    None,
                )
            })
            .await;
        }
    }
    account.clear_session()?;
    Ok(AccountInfoDto {
        signed_in: false,
        email: None,
        user_id: None,
        device_id: Some(account.profile.device_id.clone()).filter(|id| !id.is_empty()),
        server_url: account.profile.server_url.clone(),
        device_name: default_device_name(None),
        platform: std::env::consts::OS.to_string(),
    })
}

#[derive(Deserialize)]
struct ServerDevice {
    device_id: String,
    name: String,
    platform: String,
    #[serde(default)]
    ip_digest: Option<String>,
    created_at: i64,
    last_active_at: i64,
    #[serde(default)]
    current: bool,
}

#[derive(Deserialize)]
struct ServerDeviceList {
    devices: Vec<ServerDevice>,
}

/// Load the local account, make sure it can talk to the server, and refresh
/// the access token when it is about to lapse.
pub(crate) fn ready_account(
    vault: &VaultPaths,
    what: &str,
) -> Result<(LocalAccount, ServerEndpoint, String), AppError> {
    ready_account_for(vault, None, what)
}

/// [`ready_account`] with an optional caller-supplied server spelling (a blank
/// value falls back to the signed-in profile's own server address).
pub(crate) fn ready_account_for(
    vault: &VaultPaths,
    server_override: Option<&str>,
    what: &str,
) -> Result<(LocalAccount, ServerEndpoint, String), AppError> {
    ready_account_with(vault, server_override, what, false)
}

/// [`ready_account_for`] that forces a refresh-token rotation even when the
/// cached access token has not reached its local expiry yet.
pub(crate) fn ready_account_for_refreshed(
    vault: &VaultPaths,
    server_override: Option<&str>,
    what: &str,
) -> Result<(LocalAccount, ServerEndpoint, String), AppError> {
    ready_account_with(vault, server_override, what, true)
}

fn ready_account_with(
    vault: &VaultPaths,
    server_override: Option<&str>,
    what: &str,
    force_refresh: bool,
) -> Result<(LocalAccount, ServerEndpoint, String), AppError> {
    let mut account = LocalAccount::load(vault);
    if !account.signed_in() {
        return Err(AppError::new(
            ErrorCode::InvalidQuery,
            format!("尚未登录账号，无法{what}"),
        ));
    }
    let server = server_override
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
        .or_else(|| account.profile.server_url.clone())
        .ok_or_else(|| {
            AppError::new(
                ErrorCode::InvalidQuery,
                format!("尚未设置服务器地址，无法{what}"),
            )
        })?;
    let (endpoint, _) = endpoint_of(&server)?;
    ensure_plain_transport(&endpoint)?;
    let now = now_unix();
    let tokens = if force_refresh {
        refreshed_tokens_forced(&mut account, &endpoint, now)?
    } else {
        refreshed_tokens(&mut account, &endpoint, now)?
    };
    Ok((account, endpoint, tokens.access_token))
}

async fn fetch_devices(
    endpoint: &ServerEndpoint,
    bearer: String,
) -> Result<DeviceListDto, AppError> {
    let request_endpoint = endpoint.clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        http_request(
            &request_endpoint,
            "GET",
            "/api/devices",
            Some(&bearer),
            None,
        )
    })
    .await
    .map_err(|error| {
        AppError::with_detail(ErrorCode::Internal, "读取设备列表失败", error.to_string())
    })?
    .map_err(|error| network_failure(endpoint, error))?;
    if response.status != 200 {
        return Err(http_error(response.status, &response.body));
    }
    let list: ServerDeviceList = parse_json(&response)?;
    Ok(DeviceListDto {
        devices: list
            .devices
            .into_iter()
            .map(|device| DeviceDto {
                device_id: device.device_id,
                name: device.name,
                platform: device.platform,
                ip_digest: device.ip_digest,
                created_at: device.created_at as f64,
                last_active_at: device.last_active_at as f64,
                current: device.current,
            })
            .collect(),
    })
}

/// List the account's signed-in devices from the server.
#[tauri::command]
pub async fn list_devices(state: State<'_, AppState>) -> Result<DeviceListDto, AppError> {
    let vault = vault_of(&state).ok_or_else(|| {
        AppError::new(ErrorCode::InvalidQuery, "尚未打开笔记库，无法读取设备列表")
    })?;
    let (_account, endpoint, bearer) = ready_account(&vault, "读取设备列表")?;
    match fetch_devices(&endpoint, bearer).await {
        Ok(list) => Ok(list),
        Err(error) => {
            // The access token was rejected outright (the device was kicked or
            // signed out elsewhere): reflect that locally instead of showing a
            // signed-in page that can never load.
            clear_session_if_rejected(&vault, &error);
            Err(error)
        }
    }
}

#[derive(Deserialize)]
struct ServerRevoke {
    device_id: String,
    revoked_sessions: usize,
}

fn encode_path_component(raw: &str) -> String {
    let mut out = String::new();
    for byte in raw.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char)
            }
            other => out.push_str(&format!("%{other:02X}")),
        }
    }
    out
}

async fn revoke_one(
    endpoint: ServerEndpoint,
    bearer: String,
    device_id: &str,
) -> Result<RevokeDeviceDto, AppError> {
    let path = format!("/api/devices/{}", encode_path_component(device_id));
    let request_endpoint = endpoint.clone();
    let response = tauri::async_runtime::spawn_blocking(move || {
        http_request(
            &request_endpoint,
            "DELETE",
            &path,
            Some(&bearer),
            None,
        )
    })
    .await
    .map_err(|error| {
        AppError::with_detail(ErrorCode::Internal, "撤销设备失败", error.to_string())
    })?
    .map_err(|error| network_failure(&endpoint, error))?;
    if response.status != 200 {
        return Err(http_error(response.status, &response.body));
    }
    let revoked: ServerRevoke = parse_json(&response)?;
    Ok(RevokeDeviceDto {
        device_id: revoked.device_id,
        revoked_sessions: revoked.revoked_sessions as u32,
    })
}

/// Revoke every session of one device (kick it offline).
#[tauri::command]
pub async fn revoke_device(
    state: State<'_, AppState>,
    device_id: String,
) -> Result<RevokeDeviceDto, AppError> {
    let device_id = device_id.trim().to_string();
    if device_id.is_empty() {
        return Err(AppError::new(ErrorCode::InvalidQuery, "缺少设备标识"));
    }
    let vault = vault_of(&state).ok_or_else(|| {
        AppError::new(ErrorCode::InvalidQuery, "尚未打开笔记库，无法撤销设备")
    })?;
    let (mut account, endpoint, bearer) = ready_account(&vault, "撤销设备")?;
    let current = account
        .tokens
        .as_ref()
        .map(|tokens| tokens.device_id == device_id)
        .unwrap_or(false);
    let result = match revoke_one(endpoint, bearer, &device_id).await {
        Ok(result) => result,
        Err(error) => {
            clear_session_if_rejected(&vault, &error);
            return Err(error);
        }
    };
    if current {
        account.clear_session()?;
    }
    Ok(result)
}

/// Revoke every device of the account ("sign out everywhere").
///
/// The current device is revoked too, so a successful call leaves the local
/// account signed out. Devices that fail keep the account signed in; the
/// response lists both sets so the page can tell the user exactly what happened.
#[tauri::command]
pub async fn revoke_all_devices(state: State<'_, AppState>) -> Result<RevokeAllDto, AppError> {
    let vault = vault_of(&state).ok_or_else(|| {
        AppError::new(ErrorCode::InvalidQuery, "尚未打开笔记库，无法退出所有设备")
    })?;
    let (mut account, endpoint, bearer) = ready_account(&vault, "退出所有设备")?;
    let current = account
        .tokens
        .as_ref()
        .map(|tokens| tokens.device_id.clone())
        .unwrap_or_default();

    let list = match fetch_devices(&endpoint, bearer.clone()).await {
        Ok(list) => list,
        Err(error) => {
            clear_session_if_rejected(&vault, &error);
            return Err(error);
        }
    };
    let mut revoked = Vec::new();
    let mut failed = Vec::new();
    let mut current_revoked = false;
    let mut credentials_rejected = false;
    // Revoke the current device last: once its session is gone the bearer is
    // rejected, so every other device must be handled first.
    let mut rows = list.devices;
    rows.sort_by_key(|device| device.device_id == current);
    for device in rows {
        match revoke_one(endpoint.clone(), bearer.clone(), &device.device_id).await {
            Ok(result) => {
                if result.device_id == current {
                    current_revoked = true;
                }
                revoked.push(result.device_id);
            }
            Err(error) => {
                if auth_rejected(&error) {
                    // The bearer itself was rejected while revoking: this
                    // device is already signed out on the server.
                    credentials_rejected = true;
                }
                failed.push(RevokeFailureDto {
                    device_id: device.device_id,
                    message: error.message,
                })
            }
        }
    }
    if current_revoked || credentials_rejected {
        account.clear_session()?;
    }
    Ok(RevokeAllDto { revoked, failed })
}

/// Version and build time for the about section.
#[tauri::command]
pub fn app_info(app: AppHandle) -> AppInfoDto {
    let version = app.package_info().version.to_string();
    let build_time = std::env::current_exe()
        .ok()
        .and_then(|exe| std::fs::metadata(exe).ok())
        .and_then(|meta| meta.modified().ok())
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_secs_f64());
    AppInfoDto {
        version,
        build_time,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn http_response_parses_status_and_json_body() {
        let raw = b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}";
        let response = parse_http_response(raw).expect("valid response");
        assert_eq!(response.status, 200);
        assert_eq!(response.body, b"{}".to_vec());
    }

    #[test]
    fn chunked_bodies_are_reassembled() {
        let raw = b"5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n";
        assert_eq!(decode_chunked(raw).expect("valid chunks"), b"hello world".to_vec());
    }

    #[test]
    fn http_addresses_normalise_to_the_websocket_spelling() {
        let (endpoint, display) = endpoint_of(" http://127.0.0.1:8787 ").expect("valid");
        assert_eq!(endpoint.scheme, Scheme::Ws);
        assert_eq!(display, "ws://127.0.0.1:8787");
    }

    #[test]
    fn device_ids_are_path_escaped() {
        assert_eq!(encode_path_component("device-a_1"), "device-a_1");
        assert_eq!(encode_path_component("a b/c"), "a%20b%2Fc");
    }

    #[test]
    fn only_a_401_signals_a_dead_login() {
        assert!(auth_rejected(&http_error(401, b"")));
        for status in [403, 404, 409, 429, 500, 502, 503] {
            assert!(
                !auth_rejected(&http_error(status, b"")),
                "HTTP {status} must keep the login for a retry"
            );
        }
    }

    #[test]
    fn http_statuses_map_to_distinct_error_codes() {
        assert_eq!(http_error(401, b"").code, ErrorCode::InvalidQuery);
        assert_eq!(http_error(403, b"").code, ErrorCode::InvalidQuery);
        assert_eq!(http_error(404, b"").code, ErrorCode::NotFound);
        assert_eq!(http_error(409, b"").code, ErrorCode::Conflict);
        assert_eq!(http_error(429, b"").code, ErrorCode::Io);
        assert_eq!(http_error(500, b"").code, ErrorCode::Internal);
        assert_eq!(http_error(503, b"").code, ErrorCode::Internal);
    }
}
