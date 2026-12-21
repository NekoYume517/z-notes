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
//! The desktop crate has no general-purpose HTTP client, so this module speaks
//! HTTP/1.1 directly: `ws://` uses a plain `TcpStream`, while `wss://` wraps
//! the socket in rustls (`ring` provider + bundled Mozilla webpki roots, with
//! certificate and hostname verification). Both schemes then share the same
//! request writer and response parser. Every request is bounded by the same
//! read/write timeouts, and the startup/refresh paths never log token values.
//!
//! # Secrets
//!
//! Access and refresh tokens live in `<vault>/.znotes/auth.toml` through the
//! crash-safe [`AuthStore`]; only the account email, device id and server
//! address go into `<vault>/.znotes/account.json`. Neither file is part of the
//! note tree, so a Markdown export can never carry them.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use rustls::pki_types::ServerName;
use rustls::{ClientConfig, ClientConnection, RootCertStore, StreamOwned};
use serde::{Deserialize, Serialize};
use specta::Type;
use tauri::{AppHandle, State};
use tauri_plugin_opener::OpenerExt;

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

/// Response of [`account_browser_login_start`]: a browser authorization flow.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
pub struct BrowserLoginStartDto {
    /// Opaque local handle for polling/cancelling this flow.
    pub flow_id: String,
    /// Human-readable code shown on both the desktop and the browser page.
    pub user_code: String,
    /// Browser URL the desktop opens (`http(s)://…/authorize?code=…`).
    pub authorize_url: String,
    /// Seconds until the browser request expires.
    pub expires_in: u32,
    /// Suggested polling interval in seconds.
    pub interval: u32,
}

/// Response of [`account_browser_login_poll`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
pub struct BrowserLoginPollDto {
    /// `pending`, `approved`, `denied` or `expired`.
    pub status: String,
    /// Signed-in account snapshot once approved.
    pub account: Option<AccountInfoDto>,
}

/// One pending browser authorization kept in process memory.
#[derive(Debug, Clone)]
pub(crate) struct PendingBrowserLogin {
    pub(crate) device_code: String,
    /// Normalized server address (`ws://host:port`).
    pub(crate) server_url: String,
    pub(crate) device_name: String,
    pub(crate) platform: String,
    pub(crate) expires_at: i64,
}

fn pending_browser_logins() -> &'static Mutex<HashMap<String, PendingBrowserLogin>> {
    static PENDING: OnceLock<Mutex<HashMap<String, PendingBrowserLogin>>> = OnceLock::new();
    PENDING.get_or_init(|| Mutex::new(HashMap::new()))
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

pub(crate) fn http_request(
    endpoint: &ServerEndpoint,
    method: &str,
    path: &str,
    bearer: Option<&str>,
    json_body: Option<&serde_json::Value>,
) -> Result<HttpResponse, String> {
    let body = json_body
        .map(serde_json::to_vec)
        .transpose()
        .map_err(|error| error.to_string())?;
    http_request_raw(
        endpoint,
        method,
        path,
        bearer,
        body.as_deref().map(|bytes| ("application/json", bytes)),
        Some("application/json"),
    )
}

/// Send one HTTP/1.1 request with an optional raw (non-JSON) body.
///
/// `body` is `(content_type, bytes)`; `accept` overrides the default
/// `Accept: application/json` header. Attachment uploads send raw bytes with
/// their MIME type and still read a JSON reply.
pub(crate) fn http_request_raw(
    endpoint: &ServerEndpoint,
    method: &str,
    path: &str,
    bearer: Option<&str>,
    body: Option<(&str, &[u8])>,
    accept: Option<&str>,
) -> Result<HttpResponse, String> {
    http_request_raw_with_tls(endpoint, method, path, bearer, body, accept, None)
}

/// Build a rustls client configuration around a caller-supplied root store.
///
/// The provider is explicit (`ring`) so no process-wide rustls default has to
/// be installed and no config construction can panic.
pub(crate) fn tls_config_with_roots(roots: RootCertStore) -> Result<Arc<ClientConfig>, String> {
    #[allow(deprecated)]
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let config = ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|error| format!("初始化加密连接配置失败：{error}"))?
        .with_root_certificates(roots)
        .with_no_client_auth();
    Ok(Arc::new(config))
}

/// Shared rustls client config: `ring` provider plus the bundled Mozilla
/// webpki root store (same trust anchors the AI HTTPS client uses).
pub(crate) fn webpki_tls_config() -> Result<Arc<ClientConfig>, String> {
    static CONFIG: OnceLock<Result<Arc<ClientConfig>, String>> = OnceLock::new();
    CONFIG
        .get_or_init(|| {
            let mut roots = RootCertStore::empty();
            roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
            if roots.is_empty() {
                return Err("无法加载服务器证书根列表".to_string());
            }
            tls_config_with_roots(roots)
        })
        .clone()
}

/// The TLS connector used by the desktop WebSocket clients (`wss://`).
pub(crate) fn websocket_connector() -> Result<tokio_tungstenite::Connector, String> {
    Ok(tokio_tungstenite::Connector::Rustls(webpki_tls_config()?))
}

enum HttpStream {
    Plain(TcpStream),
    Tls(Box<StreamOwned<ClientConnection, TcpStream>>),
}

impl Read for HttpStream {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        match self {
            HttpStream::Plain(stream) => stream.read(buf),
            HttpStream::Tls(stream) => stream.read(buf),
        }
    }
}

impl Write for HttpStream {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        match self {
            HttpStream::Plain(stream) => stream.write(buf),
            HttpStream::Tls(stream) => stream.write(buf),
        }
    }

    fn flush(&mut self) -> std::io::Result<()> {
        match self {
            HttpStream::Plain(stream) => stream.flush(),
            HttpStream::Tls(stream) => stream.flush(),
        }
    }
}

fn tls_error_message(error: &std::io::Error) -> String {
    // Certificate verification and protocol failures arrive as an io::Error
    // wrapping a rustls::Error; surface a user-readable Chinese summary while
    // keeping the underlying reason for diagnostics.
    if let Some(inner) = error.get_ref() {
        if let Some(tls) = inner.downcast_ref::<rustls::Error>() {
            return format!("加密连接握手失败（证书校验或协议协商未通过）：{tls}");
        }
    }
    format!("加密连接握手失败：{error}")
}

fn connect_http_stream(
    endpoint: &ServerEndpoint,
    tls_config: Option<Arc<ClientConfig>>,
) -> Result<HttpStream, String> {
    let addresses: Vec<_> = (endpoint.host.as_str(), endpoint.port)
        .to_socket_addrs()
        .map_err(|error| format!("无法解析服务器地址：{error}"))?
        .collect();
    if addresses.is_empty() {
        return Err("无法解析服务器地址".to_string());
    }
    // A host such as `localhost` may resolve to both IPv6 and IPv4; try each
    // address in turn before giving up.
    let mut connected = None;
    let mut last_error = None;
    for address in addresses {
        match TcpStream::connect_timeout(&address, HTTP_TIMEOUT) {
            Ok(stream) => {
                connected = Some(stream);
                break;
            }
            Err(error) => last_error = Some(error),
        }
    }
    let stream = connected.ok_or_else(|| {
        format!(
            "无法连接服务器：{}",
            last_error
                .map(|error| error.to_string())
                .unwrap_or_else(|| "没有可用地址".to_string())
        )
    })?;
    stream
        .set_read_timeout(Some(HTTP_TIMEOUT))
        .map_err(|error| error.to_string())?;
    stream
        .set_write_timeout(Some(HTTP_TIMEOUT))
        .map_err(|error| error.to_string())?;
    match endpoint.scheme {
        Scheme::Ws => Ok(HttpStream::Plain(stream)),
        Scheme::Wss => {
            let config = match tls_config {
                Some(config) => config,
                None => webpki_tls_config()?,
            };
            let server_name = ServerName::try_from(endpoint.host.clone()).map_err(|_| {
                format!("服务器主机名无法用于加密连接：{}", endpoint.host)
            })?;
            let connection = ClientConnection::new(config, server_name)
                .map_err(|error| format!("初始化加密连接失败：{error}"))?;
            let mut tls = StreamOwned::new(connection, stream);
            tls.conn
                .complete_io(&mut tls.sock)
                .map_err(|error| tls_error_message(&error))?;
            Ok(HttpStream::Tls(Box::new(tls)))
        }
    }
}

fn http_request_raw_with_tls(
    endpoint: &ServerEndpoint,
    method: &str,
    path: &str,
    bearer: Option<&str>,
    body: Option<(&str, &[u8])>,
    accept: Option<&str>,
    tls_config: Option<Arc<ClientConfig>>,
) -> Result<HttpResponse, String> {
    let mut stream = connect_http_stream(endpoint, tls_config)?;

    let accept = accept.unwrap_or("application/json");
    let mut request = format!(
        "{method} {path} HTTP/1.1\r\nHost: {}\r\nConnection: close\r\nAccept: {accept}\r\n",
        endpoint.authority()
    );
    if let Some(token) = bearer {
        request.push_str(&format!("Authorization: Bearer {token}\r\n"));
    }
    if let Some((content_type, bytes)) = body {
        request.push_str(&format!("Content-Type: {content_type}\r\n"));
        request.push_str(&format!("Content-Length: {}\r\n", bytes.len()));
    }
    request.push_str("\r\n");
    stream
        .write_all(request.as_bytes())
        .map_err(|error| format!("发送请求失败：{error}"))?;
    if let Some((_, bytes)) = body {
        stream
            .write_all(bytes)
            .map_err(|error| format!("发送请求失败：{error}"))?;
    }

    let mut raw = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(read) => raw.extend_from_slice(&chunk[..read]),
            // Many HTTP servers close the socket after `Connection: close`
            // without sending TLS close_notify; rustls reports that as
            // UnexpectedEof. Treat it as the end of the response.
            Err(error) if error.kind() == std::io::ErrorKind::UnexpectedEof => break,
            Err(error) => return Err(format!("读取服务器响应失败：{error}")),
        }
    }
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

/* -------------------------------------------------------------------------- */
/* Browser device authorization (OAuth device-flow style)                     */
/* -------------------------------------------------------------------------- */

/// Convert the normalized server address (`ws://`/`wss://`) to the browser
/// origin (`http://`/`https://`).
fn browser_base_url(display_server_url: &str) -> Result<String, AppError> {
    let (scheme, rest, default_port) =
        if let Some(rest) = display_server_url.strip_prefix("ws://") {
            ("http", rest, ":80")
        } else if let Some(rest) = display_server_url.strip_prefix("wss://") {
            ("https", rest, ":443")
        } else {
            return Err(AppError::new(
                ErrorCode::InvalidQuery,
                "服务器地址格式不正确（需以 ws:// 或 wss:// 开头）",
            ));
        };
    // `endpoint_of` always spells the port out in its canonical display form;
    // browser URLs drop the default port so `wss://notes.example.com` becomes
    // `https://notes.example.com/authorize?code=…`.
    let authority = rest.trim_end_matches('/');
    let authority = authority.strip_suffix(default_port).unwrap_or(authority);
    Ok(format!("{scheme}://{authority}"))
}

/// Accept only a same-origin relative `/authorize` path from the server; a
/// malicious or misconfigured server must not redirect the desktop browser to
/// another origin or scheme.
pub(crate) fn validate_verification_path(path: &str) -> Result<(), AppError> {
    let trimmed = path.trim();
    let path_only = trimmed.split(['?', '#']).next().unwrap_or("");
    if trimmed.is_empty()
        || !trimmed.starts_with('/')
        || trimmed.starts_with("//")
        || trimmed.contains("://")
        || trimmed.chars().any(char::is_whitespace)
        || path_only != "/authorize"
    {
        return Err(AppError::new(
            ErrorCode::InvalidQuery,
            "服务器返回的授权地址无效",
        ));
    }
    Ok(())
}

/// Build the absolute browser URL from the normalized server address and the
/// server's relative verification path.
pub(crate) fn authorize_url_for(
    display_server_url: &str,
    verification_path: &str,
) -> Result<String, AppError> {
    validate_verification_path(verification_path)?;
    let base = browser_base_url(display_server_url)?;
    Ok(format!(
        "{}{}",
        base.trim_end_matches('/'),
        verification_path.trim()
    ))
}

fn display_user_code(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_uppercase())
        .collect();
    if cleaned.len() == 8 {
        format!("{}-{}", &cleaned[..4], &cleaned[4..])
    } else {
        raw.trim().to_string()
    }
}

fn browser_http_error(status: u16, body: &[u8]) -> AppError {
    let parsed = serde_json::from_slice::<ServerErrorBody>(body).ok();
    if let Some(message) = parsed
        .and_then(|body| body.message)
        .map(|message| message.trim().to_string())
        .filter(|message| !message.is_empty())
    {
        let code = if status == 429 {
            ErrorCode::Io
        } else if status >= 500 {
            ErrorCode::Internal
        } else {
            ErrorCode::InvalidQuery
        };
        return AppError::new(code, message);
    }
    http_error(status, body)
}

#[derive(Debug, Deserialize)]
struct ServerDeviceStart {
    device_code: String,
    user_code: String,
    expires_in: i64,
    #[serde(default)]
    interval: Option<i64>,
    verification_path: String,
}

#[derive(Debug, Deserialize)]
struct ServerDevicePoll {
    status: String,
    #[serde(default)]
    access_token: Option<String>,
    #[serde(default)]
    refresh_token: Option<String>,
    #[serde(default)]
    user_id: Option<String>,
    #[serde(default)]
    device_id: Option<String>,
    #[serde(default)]
    email: Option<String>,
}

/// Outcome of one `POST /api/auth/device/poll` exchange.
pub(crate) enum BrowserPollOutcome {
    Pending,
    Denied,
    Expired,
    Approved {
        access_token: String,
        refresh_token: String,
        user_id: String,
        device_id: String,
        email: String,
    },
}

/// `POST /api/auth/device/start`: returns the DTO and the pending entry to keep
/// in memory until the browser approves. The HTTP call is injected for tests.
pub(crate) fn start_browser_login_with<F>(
    server_url: &str,
    device_id: &str,
    device_name: &str,
    platform: &str,
    now: i64,
    flow_id: &str,
    post: &mut F,
) -> Result<(BrowserLoginStartDto, PendingBrowserLogin), AppError>
where
    F: FnMut(&ServerEndpoint, &str, Option<&serde_json::Value>) -> Result<HttpResponse, String>,
{
    let device_id = device_id.trim();
    if device_id.is_empty() {
        return Err(AppError::new(
            ErrorCode::InvalidQuery,
            "缺少设备标识，无法发起登录",
        ));
    }
    let (endpoint, display) = endpoint_of(server_url)?;
    let body = serde_json::json!({
        "device_id": device_id,
        "device_name": device_name,
        "platform": platform,
    });
    let response = post(&endpoint, "/api/auth/device/start", Some(&body))
        .map_err(|error| network_failure(&endpoint, error))?;
    if response.status != 200 {
        return Err(browser_http_error(response.status, &response.body));
    }
    let parsed: ServerDeviceStart = parse_json(&response)?;
    if parsed.device_code.trim().is_empty() {
        return Err(AppError::new(
            ErrorCode::Internal,
            "服务器返回的授权响应不完整",
        ));
    }
    let authorize_url = authorize_url_for(&display, &parsed.verification_path)?;
    let expires_in = parsed.expires_in.max(1);
    let interval = parsed.interval.unwrap_or(2).max(1);
    let pending = PendingBrowserLogin {
        device_code: parsed.device_code,
        server_url: display,
        device_name: device_name.to_string(),
        platform: platform.to_string(),
        expires_at: now.saturating_add(expires_in),
    };
    Ok((
        BrowserLoginStartDto {
            flow_id: flow_id.to_string(),
            user_code: display_user_code(&parsed.user_code),
            authorize_url,
            expires_in: expires_in.min(u32::MAX as i64) as u32,
            interval: interval.min(u32::MAX as i64) as u32,
        },
        pending,
    ))
}

/// One `POST /api/auth/device/poll` exchange against the server.
pub(crate) fn poll_browser_login_with<F>(
    pending: &PendingBrowserLogin,
    post: &mut F,
) -> Result<BrowserPollOutcome, AppError>
where
    F: FnMut(&ServerEndpoint, &str, Option<&serde_json::Value>) -> Result<HttpResponse, String>,
{
    let (endpoint, _display) = endpoint_of(&pending.server_url)?;
    let body = serde_json::json!({ "device_code": pending.device_code });
    let response = post(&endpoint, "/api/auth/device/poll", Some(&body))
        .map_err(|error| network_failure(&endpoint, error))?;
    match response.status {
        200 => {
            let parsed: ServerDevicePoll = parse_json(&response)?;
            match parsed.status.as_str() {
                "pending" => Ok(BrowserPollOutcome::Pending),
                "approved" => {
                    let (
                        Some(access_token),
                        Some(refresh_token),
                        Some(user_id),
                        Some(device_id),
                        Some(email),
                    ) = (
                        parsed.access_token,
                        parsed.refresh_token,
                        parsed.user_id,
                        parsed.device_id,
                        parsed.email,
                    )
                    else {
                        return Err(AppError::new(
                            ErrorCode::Internal,
                            "服务器返回的登录结果不完整",
                        ));
                    };
                    Ok(BrowserPollOutcome::Approved {
                        access_token,
                        refresh_token,
                        user_id,
                        device_id,
                        email,
                    })
                }
                _ => Err(AppError::new(
                    ErrorCode::Internal,
                    "服务器返回了未知的授权状态",
                )),
            }
        }
        403 => Ok(BrowserPollOutcome::Denied),
        410 => Ok(BrowserPollOutcome::Expired),
        status => Err(browser_http_error(status, &response.body)),
    }
}

/// The approved browser session data persisted by [`save_browser_session`].
pub(crate) struct BrowserSessionRecord<'a> {
    pub(crate) server_url: &'a str,
    pub(crate) device_name: &'a str,
    pub(crate) platform: &'a str,
    pub(crate) user_id: &'a str,
    pub(crate) device_id: &'a str,
    pub(crate) email: &'a str,
    pub(crate) access_token: &'a str,
    pub(crate) refresh_token: &'a str,
}

/// Persist the approved browser session using the same AuthStore/profile files
/// as [`account_login`].
pub(crate) fn save_browser_session(
    vault: &VaultPaths,
    record: &BrowserSessionRecord<'_>,
    now: i64,
) -> Result<AccountInfoDto, AppError> {
    let session = znotes_core::auth::SessionTokens {
        user_id: record.user_id.to_string(),
        device_id: record.device_id.to_string(),
        access_token: record.access_token.to_string(),
        refresh_token: record.refresh_token.to_string(),
        access_expires_at: now.saturating_add(15 * 60),
        refresh_expires_at: now.saturating_add(REFRESH_TTL_SECS),
    };
    let mut account = LocalAccount::load(vault);
    account.store.save(&session).map_err(|error| {
        AppError::with_detail(ErrorCode::Io, "无法保存登录令牌", error.to_string())
    })?;
    account.tokens = Some(session);
    account.profile.device_id = record.device_id.to_string();
    account.profile.server_url = Some(record.server_url.to_string());
    account.profile.email = Some(record.email.to_string());
    account.save_profile()?;
    Ok(AccountInfoDto {
        signed_in: true,
        email: Some(record.email.to_string()),
        user_id: Some(record.user_id.to_string()),
        device_id: Some(record.device_id.to_string()),
        server_url: Some(record.server_url.to_string()),
        device_name: record.device_name.to_string(),
        platform: record.platform.to_string(),
    })
}

/// Poll one pending flow against an explicit map (unit tests only; the command
/// drives the process-wide pending map asynchronously).
#[cfg(test)]
pub(crate) fn poll_pending_login_with<F>(
    pending_map: &mut HashMap<String, PendingBrowserLogin>,
    vault: &VaultPaths,
    flow_id: &str,
    now: i64,
    post: &mut F,
) -> Result<BrowserLoginPollDto, AppError>
where
    F: FnMut(&ServerEndpoint, &str, Option<&serde_json::Value>) -> Result<HttpResponse, String>,
{
    pending_map.retain(|_, entry| entry.expires_at > now);
    let Some(pending) = pending_map.get(flow_id).cloned() else {
        return Ok(BrowserLoginPollDto {
            status: "expired".to_string(),
            account: None,
        });
    };
    match poll_browser_login_with(&pending, post)? {
        BrowserPollOutcome::Pending => Ok(BrowserLoginPollDto {
            status: "pending".to_string(),
            account: None,
        }),
        BrowserPollOutcome::Denied => {
            pending_map.remove(flow_id);
            Ok(BrowserLoginPollDto {
                status: "denied".to_string(),
                account: None,
            })
        }
        BrowserPollOutcome::Expired => {
            pending_map.remove(flow_id);
            Ok(BrowserLoginPollDto {
                status: "expired".to_string(),
                account: None,
            })
        }
        BrowserPollOutcome::Approved {
            access_token,
            refresh_token,
            user_id,
            device_id,
            email,
        } => {
            if pending_map.remove(flow_id).is_none() {
                // Cancelled while the poll was in flight.
                return Ok(BrowserLoginPollDto {
                    status: "expired".to_string(),
                    account: None,
                });
            }
            let record = BrowserSessionRecord {
                server_url: &pending.server_url,
                device_name: &pending.device_name,
                platform: &pending.platform,
                user_id: &user_id,
                device_id: &device_id,
                email: &email,
                access_token: &access_token,
                refresh_token: &refresh_token,
            };
            let account = save_browser_session(vault, &record, now)?;
            Ok(BrowserLoginPollDto {
                status: "approved".to_string(),
                account: Some(account),
            })
        }
    }
}

/// Only http(s) URLs may be handed to the system browser.
pub(crate) fn validate_browser_url(url: &str) -> Result<String, AppError> {
    let trimmed = url.trim();
    let lower = trimmed.to_ascii_lowercase();
    if trimmed.is_empty()
        || trimmed.chars().any(char::is_whitespace)
        || !(lower.starts_with("http://") || lower.starts_with("https://"))
    {
        return Err(AppError::new(
            ErrorCode::InvalidQuery,
            "只能打开 http:// 或 https:// 地址",
        ));
    }
    let rest = trimmed.split_once("://").map(|(_, rest)| rest).unwrap_or("");
    let host = rest.split(['/', '?', '#']).next().unwrap_or("");
    if host.is_empty() {
        return Err(AppError::new(
            ErrorCode::InvalidQuery,
            "只能打开 http:// 或 https:// 地址",
        ));
    }
    Ok(trimmed.to_string())
}

/// Start browser authorization for `server_url`: asks the server for a flow,
/// remembers it in process memory and opens the system browser. The frontend
/// receives the user code and authorize URL (for "reopen browser").
#[tauri::command]
pub async fn account_browser_login_start(
    app: AppHandle,
    state: State<'_, AppState>,
    server_url: String,
) -> Result<BrowserLoginStartDto, AppError> {
    let vault = vault_of(&state).ok_or_else(|| {
        AppError::new(ErrorCode::InvalidQuery, "尚未打开笔记库，无法登录账号")
    })?;
    let mut account = LocalAccount::load(&vault);
    if account.profile.device_id.is_empty() {
        account.profile.device_id = new_device_id();
        account.save_profile()?;
    }
    let device_id = account.profile.device_id.clone();
    let device_name = default_device_name(Some(&app));
    let platform = std::env::consts::OS.to_string();
    let now = now_unix();
    let flow_id = format!("bl-{}", new_device_id());
    let request_server = server_url.clone();
    let request_flow = flow_id.clone();
    let request_device_name = device_name.clone();
    let request_platform = platform.clone();
    let (dto, pending) = tauri::async_runtime::spawn_blocking(move || {
        let mut post = |endpoint: &ServerEndpoint,
                        path: &str,
                        body: Option<&serde_json::Value>| {
            http_request(endpoint, "POST", path, None, body)
        };
        start_browser_login_with(
            &request_server,
            &device_id,
            &request_device_name,
            &request_platform,
            now,
            &request_flow,
            &mut post,
        )
    })
    .await
    .map_err(|error| {
        AppError::with_detail(ErrorCode::Internal, "发起登录请求失败", error.to_string())
    })??;
    {
        let mut pending_map = pending_browser_logins()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        pending_map.retain(|_, entry| entry.expires_at > now);
        pending_map.insert(flow_id, pending);
    }
    // Opening the browser is best effort: when it fails the user can still
    // press "重新打开浏览器" (the URL carries no secret beyond the public code).
    if app
        .opener()
        .open_url(dto.authorize_url.clone(), None::<&str>)
        .is_err()
    {
        eprintln!("failed to open the system browser for device authorization");
    }
    Ok(dto)
}

/// Poll a pending browser authorization. Approved flows save the session and
/// return the account snapshot; denied/expired flows are cleared.
#[tauri::command]
pub async fn account_browser_login_poll(
    state: State<'_, AppState>,
    flow_id: String,
) -> Result<BrowserLoginPollDto, AppError> {
    let vault = vault_of(&state).ok_or_else(|| {
        AppError::new(ErrorCode::InvalidQuery, "尚未打开笔记库，无法登录账号")
    })?;
    let now = now_unix();
    let pending = {
        let mut pending_map = pending_browser_logins()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        pending_map.retain(|_, entry| entry.expires_at > now);
        pending_map.get(&flow_id).cloned()
    };
    let Some(pending) = pending else {
        return Ok(BrowserLoginPollDto {
            status: "expired".to_string(),
            account: None,
        });
    };
    let request_pending = pending.clone();
    let outcome = tauri::async_runtime::spawn_blocking(move || {
        let mut post = |endpoint: &ServerEndpoint,
                        path: &str,
                        body: Option<&serde_json::Value>| {
            http_request(endpoint, "POST", path, None, body)
        };
        poll_browser_login_with(&request_pending, &mut post)
    })
    .await
    .map_err(|error| {
        AppError::with_detail(ErrorCode::Internal, "登录状态查询失败", error.to_string())
    })??;
    match outcome {
        BrowserPollOutcome::Pending => Ok(BrowserLoginPollDto {
            status: "pending".to_string(),
            account: None,
        }),
        BrowserPollOutcome::Denied => {
            pending_browser_logins()
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .remove(&flow_id);
            Ok(BrowserLoginPollDto {
                status: "denied".to_string(),
                account: None,
            })
        }
        BrowserPollOutcome::Expired => {
            pending_browser_logins()
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .remove(&flow_id);
            Ok(BrowserLoginPollDto {
                status: "expired".to_string(),
                account: None,
            })
        }
        BrowserPollOutcome::Approved {
            access_token,
            refresh_token,
            user_id,
            device_id,
            email,
        } => {
            let removed = pending_browser_logins()
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .remove(&flow_id);
            let Some(pending) = removed else {
                // Cancelled while the poll was in flight.
                return Ok(BrowserLoginPollDto {
                    status: "expired".to_string(),
                    account: None,
                });
            };
            let record = BrowserSessionRecord {
                server_url: &pending.server_url,
                device_name: &pending.device_name,
                platform: &pending.platform,
                user_id: &user_id,
                device_id: &device_id,
                email: &email,
                access_token: &access_token,
                refresh_token: &refresh_token,
            };
            let account = save_browser_session(&vault, &record, now)?;
            Ok(BrowserLoginPollDto {
                status: "approved".to_string(),
                account: Some(account),
            })
        }
    }
}

/// Forget a pending browser authorization (user cancelled the login gate).
#[tauri::command]
pub fn account_browser_login_cancel(flow_id: String) -> Result<(), AppError> {
    pending_browser_logins()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .remove(&flow_id);
    Ok(())
}

/// Open an http(s) URL in the system browser (used by "重新打开浏览器").
#[tauri::command]
pub fn open_browser_url(app: AppHandle, url: String) -> Result<(), AppError> {
    let url = validate_browser_url(&url)?;
    app.opener()
        .open_url(url, None::<&str>)
        .map_err(|error| AppError::with_detail(ErrorCode::Io, "无法打开系统浏览器", error.to_string()))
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

    struct TempVault {
        root: PathBuf,
    }

    impl TempVault {
        fn new(tag: &str) -> Self {
            let root = std::env::temp_dir().join(format!(
                "znotes-devices-{tag}-{}-{}",
                std::process::id(),
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map(|value| value.as_nanos())
                    .unwrap_or(0)
            ));
            let _ = std::fs::remove_dir_all(&root);
            std::fs::create_dir_all(root.join(".znotes")).expect("create temp vault");
            Self { root }
        }

        fn paths(&self) -> VaultPaths {
            VaultPaths {
                vault_path: self.root.clone(),
                db_path: self.root.join(".znotes").join("index.db"),
                notes_dir: "notes".to_string(),
                capture_dir: "inbox".to_string(),
            }
        }
    }

    impl Drop for TempVault {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    fn json_response(status: u16, value: serde_json::Value) -> HttpResponse {
        HttpResponse {
            status,
            body: serde_json::to_vec(&value).unwrap(),
        }
    }

    #[test]
    fn browser_login_start_builds_authorize_url_and_display_code() {
        let seen: std::cell::RefCell<Vec<(String, serde_json::Value)>> =
            std::cell::RefCell::new(Vec::new());
        let mut post = |_endpoint: &ServerEndpoint, path: &str, body: Option<&serde_json::Value>| {
            seen.borrow_mut().push((
                path.to_string(),
                body.cloned().unwrap_or(serde_json::Value::Null),
            ));
            Ok(json_response(
                200,
                serde_json::json!({
                    "device_code": "secret-device-code",
                    "user_code": "ABCD-1234",
                    "expires_in": 600,
                    "interval": 2,
                    "verification_path": "/authorize?code=ABCD1234",
                }),
            ))
        };
        let (dto, pending) = start_browser_login_with(
            "http://127.0.0.1:8787",
            "device-1",
            "DESKTOP-TEST",
            "windows",
            1_000,
            "flow-1",
            &mut post,
        )
        .expect("start succeeds");
        assert_eq!(dto.flow_id, "flow-1");
        assert_eq!(dto.user_code, "ABCD-1234");
        assert_eq!(dto.authorize_url, "http://127.0.0.1:8787/authorize?code=ABCD1234");
        assert_eq!(dto.expires_in, 600);
        assert_eq!(dto.interval, 2);
        assert_eq!(pending.device_code, "secret-device-code");
        assert_eq!(pending.server_url, "ws://127.0.0.1:8787");
        assert_eq!(pending.expires_at, 1_600);
        let calls = seen.borrow();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].0, "/api/auth/device/start");
        assert_eq!(calls[0].1["device_id"], "device-1");
        assert_eq!(calls[0].1["device_name"], "DESKTOP-TEST");
        assert_eq!(calls[0].1["platform"], "windows");
    }

    #[test]
    fn browser_login_start_rejects_foreign_verification_paths() {
        for path in [
            "https://evil.example/authorize?code=ABCD1234",
            "//evil.example/authorize",
            "/other?code=ABCD1234",
            "/authorize/../api/auth/login",
            "",
        ] {
            let mut post = |_endpoint: &ServerEndpoint,
                            _path: &str,
                            _body: Option<&serde_json::Value>| {
                Ok(json_response(
                    200,
                    serde_json::json!({
                        "device_code": "secret",
                        "user_code": "ABCD-1234",
                        "expires_in": 600,
                        "interval": 2,
                        "verification_path": path,
                    }),
                ))
            };
            let err = start_browser_login_with(
                "ws://127.0.0.1:8787",
                "device-1",
                "Desktop",
                "windows",
                10,
                "flow-1",
                &mut post,
            )
            .expect_err("foreign verification path must be rejected");
            assert!(err.message.contains("授权地址无效"), "{path}: {}", err.message);
        }
    }

    #[test]
    fn browser_login_poll_pending_then_approved_saves_session() {
        let now = now_unix();
        let vault = TempVault::new("poll");
        let paths = vault.paths();
        let mut pending_map = HashMap::new();
        pending_map.insert(
            "flow-1".to_string(),
            PendingBrowserLogin {
                device_code: "secret".to_string(),
                server_url: "ws://127.0.0.1:8787".to_string(),
                device_name: "DESKTOP-TEST".to_string(),
                platform: "windows".to_string(),
                expires_at: now + 1_000,
            },
        );
        let mut calls = 0;
        let mut post = |_endpoint: &ServerEndpoint,
                        path: &str,
                        body: Option<&serde_json::Value>| {
            assert_eq!(path, "/api/auth/device/poll");
            assert_eq!(body.unwrap()["device_code"], "secret");
            calls += 1;
            if calls == 1 {
                Ok(json_response(200, serde_json::json!({ "status": "pending" })))
            } else {
                Ok(json_response(
                    200,
                    serde_json::json!({
                        "status": "approved",
                        "access_token": "za1.a.b",
                        "refresh_token": "zr1.c.d",
                        "user_id": "user-1",
                        "device_id": "device-1",
                        "email": "alice@example.com",
                    }),
                ))
            }
        };
        let pending = poll_pending_login_with(&mut pending_map, &paths, "flow-1", now, &mut post)
            .expect("first poll");
        assert_eq!(pending.status, "pending");
        assert!(pending.account.is_none());
        assert!(pending_map.contains_key("flow-1"));

        let approved = poll_pending_login_with(&mut pending_map, &paths, "flow-1", now + 1, &mut post)
            .expect("second poll");
        assert_eq!(approved.status, "approved");
        let account = approved.account.expect("account snapshot");
        assert!(account.signed_in);
        assert_eq!(account.email.as_deref(), Some("alice@example.com"));
        assert_eq!(account.server_url.as_deref(), Some("ws://127.0.0.1:8787"));
        assert_eq!(account.device_name, "DESKTOP-TEST");
        assert_eq!(account.platform, "windows");
        assert!(pending_map.is_empty(), "approved flow is consumed");

        // The token pair and profile were persisted like a password login.
        let stored = LocalAccount::load(&paths);
        assert!(stored.signed_in());
        assert_eq!(stored.email().as_deref(), Some("alice@example.com"));
        assert_eq!(stored.profile.server_url.as_deref(), Some("ws://127.0.0.1:8787"));
        assert_eq!(stored.profile.device_id, "device-1");
        let tokens = stored.tokens.expect("tokens saved");
        assert_eq!(tokens.access_token, "za1.a.b");
        assert_eq!(tokens.refresh_token, "zr1.c.d");
        assert_eq!(tokens.access_expires_at, now + 1 + 15 * 60);
        assert_eq!(tokens.refresh_expires_at, now + 1 + REFRESH_TTL_SECS);

        // A later poll with the consumed flow id reports expired without HTTP.
        let after = poll_pending_login_with(&mut pending_map, &paths, "flow-1", now + 2, &mut post)
            .expect("third poll");
        assert_eq!(after.status, "expired");
        assert!(after.account.is_none());
        assert_eq!(calls, 2);
    }

    fn pending_entry(expires_at: i64) -> PendingBrowserLogin {
        PendingBrowserLogin {
            device_code: "secret".to_string(),
            server_url: "ws://127.0.0.1:8787".to_string(),
            device_name: "Desktop".to_string(),
            platform: "windows".to_string(),
            expires_at,
        }
    }

    #[test]
    fn browser_login_poll_maps_denied_expired_and_network_errors() {
        let vault = TempVault::new("poll-errors");
        let paths = vault.paths();

        let mut map = HashMap::from([("denied".to_string(), pending_entry(10_000))]);
        let mut denied_post = |_endpoint: &ServerEndpoint,
                               _path: &str,
                               _body: Option<&serde_json::Value>| {
            Ok(json_response(
                403,
                serde_json::json!({ "error": "access_denied", "message": "授权已取消" }),
            ))
        };
        let result = poll_pending_login_with(&mut map, &paths, "denied", 100, &mut denied_post)
            .expect("denied is a status, not an error");
        assert_eq!(result.status, "denied");
        assert!(result.account.is_none());
        assert!(map.is_empty());

        let mut map = HashMap::from([("expired".to_string(), pending_entry(10_000))]);
        let mut expired_post = |_endpoint: &ServerEndpoint,
                                _path: &str,
                                _body: Option<&serde_json::Value>| {
            Ok(json_response(
                410,
                serde_json::json!({ "error": "flow_expired", "message": "授权已过期，请重新打开浏览器" }),
            ))
        };
        let result = poll_pending_login_with(&mut map, &paths, "expired", 100, &mut expired_post)
            .expect("expired is a status");
        assert_eq!(result.status, "expired");
        assert!(map.is_empty());

        // Locally expired flows are never sent over the network.
        let mut map = HashMap::from([("local".to_string(), pending_entry(50))]);
        let mut never = |_endpoint: &ServerEndpoint,
                         _path: &str,
                         _body: Option<&serde_json::Value>| -> Result<HttpResponse, String> {
            panic!("expired flows must not hit the server");
        };
        let result = poll_pending_login_with(&mut map, &paths, "local", 100, &mut never)
            .expect("local expiry");
        assert_eq!(result.status, "expired");
        assert!(map.is_empty());

        // Network failures propagate and keep the pending flow for a retry.
        let mut map = HashMap::from([("network".to_string(), pending_entry(10_000))]);
        let mut failing = |_endpoint: &ServerEndpoint,
                           _path: &str,
                           _body: Option<&serde_json::Value>| -> Result<HttpResponse, String> {
            Err("connection refused".to_string())
        };
        let err = poll_pending_login_with(&mut map, &paths, "network", 100, &mut failing)
            .expect_err("network error");
        assert!(err.message.contains("无法连接服务器"), "{}", err.message);
        assert!(map.contains_key("network"));
    }

    #[test]
    fn browser_urls_are_restricted_to_http_and_https() {
        assert_eq!(
            validate_browser_url(" http://127.0.0.1:8787/authorize?code=ABCD1234 ")
                .expect("http allowed"),
            "http://127.0.0.1:8787/authorize?code=ABCD1234"
        );
        assert!(validate_browser_url("https://notes.example.com/authorize").is_ok());
        for bad in [
            "file:///etc/passwd",
            "javascript:alert(1)",
            "ws://127.0.0.1:8787/authorize",
            "http://",
            "http://exa mple.com/authorize",
            "",
        ] {
            assert!(validate_browser_url(bad).is_err(), "{bad} must be rejected");
        }
    }

    #[test]
    fn https_endpoints_normalise_and_build_https_authorize_urls() {
        let (endpoint, display) = endpoint_of("https://notes.example.com").expect("valid");
        assert_eq!(endpoint.scheme, Scheme::Wss);
        assert_eq!(endpoint.host, "notes.example.com");
        assert_eq!(endpoint.port, 443);
        assert_eq!(display, "wss://notes.example.com:443");
        assert_eq!(
            authorize_url_for(&display, "/authorize?code=ABCD1234").expect("authorize url"),
            "https://notes.example.com/authorize?code=ABCD1234"
        );
    }

    #[test]
    fn tls_config_builds_with_ring_provider_and_webpki_roots() {
        let config = webpki_tls_config().expect("webpki TLS config");
        assert!(Arc::strong_count(&config) >= 1);
        assert!(websocket_connector().is_ok());
    }

    fn test_server_accept(listener: std::net::TcpListener) -> std::thread::JoinHandle<()> {
        let cert = rustls::pki_types::CertificateDer::from(TEST_CERT_DER.to_vec());
        let key = rustls::pki_types::PrivateKeyDer::Pkcs8(
            rustls::pki_types::PrivatePkcs8KeyDer::from(TEST_KEY_DER.to_vec()),
        );
        #[allow(deprecated)]
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let config = rustls::ServerConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .expect("versions")
            .with_no_client_auth()
            .with_single_cert(vec![cert], key)
            .expect("server cert");
        std::thread::spawn(move || {
            let (sock, _) = listener.accept().expect("accept");
            let _ = sock.set_read_timeout(Some(Duration::from_secs(5)));
            let connection = rustls::ServerConnection::new(Arc::new(config)).expect("conn");
            let mut tls = StreamOwned::new(connection, sock);
            let mut buf = [0u8; 4096];
            let Ok(n) = tls.read(&mut buf) else {
                return;
            };
            let request = String::from_utf8_lossy(&buf[..n]);
            assert!(request.starts_with("GET /api/device/check HTTP/1.1\r\n"), "{request}");
            assert!(request.contains("Host: localhost:"));
            let body = br#"{"ok":true}"#;
            let head = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n",
                body.len()
            );
            let _ = tls.write_all(head.as_bytes());
            let _ = tls.write_all(body);
            let _ = tls.flush();
        })
    }

    #[test]
    fn https_round_trip_verifies_certificate_and_reuses_http_parser() {
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let server = test_server_accept(listener);

        let mut roots = RootCertStore::empty();
        roots
            .add(rustls::pki_types::CertificateDer::from(TEST_CERT_DER.to_vec()))
            .expect("trust test cert");
        let config = tls_config_with_roots(roots).expect("client config");
        let endpoint = ServerEndpoint {
            scheme: Scheme::Wss,
            host: "localhost".to_string(),
            port,
        };
        let response = http_request_raw_with_tls(
            &endpoint,
            "GET",
            "/api/device/check",
            None,
            None,
            None,
            Some(config),
        )
        .expect("https round trip");
        assert_eq!(response.status, 200);
        assert_eq!(response.body, br#"{"ok":true}"#.to_vec());
        server.join().expect("server thread");
    }

    #[test]
    fn https_rejects_untrusted_certificate_with_readable_error() {
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let server = test_server_accept(listener);
        let endpoint = ServerEndpoint {
            scheme: Scheme::Wss,
            host: "localhost".to_string(),
            port,
        };
        let error = http_request_raw(&endpoint, "GET", "/api/device/check", None, None, None)
            .expect_err("self-signed certificate must be rejected by the webpki roots");
        assert!(
            error.contains("加密连接握手失败"),
            "unexpected error message: {error}"
        );
        let _ = server.join();
    }

    #[test]
    fn plain_http_round_trip_still_works() {
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let server = std::thread::spawn(move || {
            let (mut sock, _) = listener.accept().expect("accept");
            let mut buf = [0u8; 4096];
            let n = sock.read(&mut buf).expect("read");
            let request = String::from_utf8_lossy(&buf[..n]);
            assert!(request.starts_with("GET /api/device/check HTTP/1.1\r\n"), "{request}");
            sock.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}")
                .expect("write");
        });
        let endpoint = ServerEndpoint {
            scheme: Scheme::Ws,
            host: "127.0.0.1".to_string(),
            port,
        };
        let response = http_request_raw(&endpoint, "GET", "/api/device/check", None, None, None)
            .expect("plain round trip");
        assert_eq!(response.status, 200);
        assert_eq!(response.body, b"{}".to_vec());
        server.join().expect("server thread");
    }

    #[test]
    fn wss_websocket_connects_with_the_shared_rustls_connector() {
        use futures_util::{SinkExt, StreamExt};

        let cert = rustls::pki_types::CertificateDer::from(TEST_CERT_DER.to_vec());
        let key = rustls::pki_types::PrivateKeyDer::Pkcs8(
            rustls::pki_types::PrivatePkcs8KeyDer::from(TEST_KEY_DER.to_vec()),
        );
        #[allow(deprecated)]
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let server_config = rustls::ServerConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .expect("versions")
            .with_no_client_auth()
            .with_single_cert(vec![cert], key)
            .expect("server cert");
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).expect("bind");
        let port = listener.local_addr().expect("addr").port();
        let server = std::thread::spawn(move || {
            let (sock, _) = listener.accept().expect("accept");
            let _ = sock.set_read_timeout(Some(Duration::from_secs(5)));
            let connection = rustls::ServerConnection::new(Arc::new(server_config)).expect("conn");
            let tls = StreamOwned::new(connection, sock);
            let mut ws = tokio_tungstenite::tungstenite::accept(tls).expect("ws accept");
            let message = ws.read().expect("read ping");
            if let tokio_tungstenite::tungstenite::Message::Text(text) = message {
                assert_eq!(text.as_str(), "ping");
                ws.send(tokio_tungstenite::tungstenite::Message::Text("pong".into()))
                    .expect("send pong");
            }
            let _ = ws.close(None);
        });

        let mut roots = RootCertStore::empty();
        roots
            .add(rustls::pki_types::CertificateDer::from(TEST_CERT_DER.to_vec()))
            .expect("trust test cert");
        let connector = tokio_tungstenite::Connector::Rustls(
            tls_config_with_roots(roots).expect("client config"),
        );
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("runtime");
        let url = format!("wss://localhost:{port}/ws");
        let (mut ws, _response) = runtime
            .block_on(async {
                tokio_tungstenite::connect_async_tls_with_config(
                    url,
                    None,
                    false,
                    Some(connector),
                )
                .await
            })
            .expect("wss connect");
        runtime
            .block_on(async { ws.send(tokio_tungstenite::tungstenite::Message::Text("ping".into())).await })
            .expect("send ping");
        let reply = runtime
            .block_on(async { ws.next().await })
            .expect("reply frame")
            .expect("ok frame");
        match reply {
            tokio_tungstenite::tungstenite::Message::Text(text) => {
                assert_eq!(text.as_str(), "pong");
            }
            other => panic!("unexpected reply: {other:?}"),
        }
        server.join().expect("server thread");
    }

    const TEST_CERT_DER: &[u8] = &[48, 130, 1, 192, 48, 130, 1, 101, 160, 3, 2, 1, 2, 2, 20, 75, 225, 232, 143, 147, 103, 59, 112, 5, 127, 91, 188, 25, 107, 83, 130, 151, 99, 109, 27, 48, 10, 6, 8, 42, 134, 72, 206, 61, 4, 3, 2, 48, 20, 49, 18, 48, 16, 6, 3, 85, 4, 3, 12, 9, 108, 111, 99, 97, 108, 104, 111, 115, 116, 48, 32, 23, 13, 50, 54, 49, 50, 50, 49, 48, 49, 50, 51, 51, 48, 90, 24, 15, 50, 49, 50, 54, 49, 49, 50, 55, 48, 49, 50, 51, 51, 48, 90, 48, 20, 49, 18, 48, 16, 6, 3, 85, 4, 3, 12, 9, 108, 111, 99, 97, 108, 104, 111, 115, 116, 48, 89, 48, 19, 6, 7, 42, 134, 72, 206, 61, 2, 1, 6, 8, 42, 134, 72, 206, 61, 3, 1, 7, 3, 66, 0, 4, 186, 249, 217, 224, 26, 172, 74, 75, 64, 90, 33, 72, 68, 122, 66, 57, 138, 120, 12, 101, 29, 29, 26, 221, 225, 87, 194, 16, 178, 235, 140, 173, 65, 243, 75, 128, 166, 234, 102, 73, 233, 46, 82, 171, 151, 161, 63, 139, 187, 138, 243, 71, 208, 139, 58, 185, 168, 114, 137, 98, 233, 112, 160, 159, 163, 129, 146, 48, 129, 143, 48, 29, 6, 3, 85, 29, 14, 4, 22, 4, 20, 98, 247, 6, 23, 140, 6, 250, 89, 226, 192, 64, 204, 27, 93, 70, 162, 127, 21, 153, 164, 48, 31, 6, 3, 85, 29, 35, 4, 24, 48, 22, 128, 20, 98, 247, 6, 23, 140, 6, 250, 89, 226, 192, 64, 204, 27, 93, 70, 162, 127, 21, 153, 164, 48, 26, 6, 3, 85, 29, 17, 4, 19, 48, 17, 130, 9, 108, 111, 99, 97, 108, 104, 111, 115, 116, 135, 4, 127, 0, 0, 1, 48, 12, 6, 3, 85, 29, 19, 1, 1, 255, 4, 2, 48, 0, 48, 14, 6, 3, 85, 29, 15, 1, 1, 255, 4, 4, 3, 2, 7, 128, 48, 19, 6, 3, 85, 29, 37, 4, 12, 48, 10, 6, 8, 43, 6, 1, 5, 5, 7, 3, 1, 48, 10, 6, 8, 42, 134, 72, 206, 61, 4, 3, 2, 3, 73, 0, 48, 70, 2, 33, 0, 250, 151, 109, 66, 154, 36, 223, 3, 58, 0, 22, 200, 2, 211, 119, 164, 29, 113, 47, 217, 88, 186, 39, 164, 132, 205, 72, 58, 217, 222, 41, 154, 2, 33, 0, 223, 203, 20, 238, 78, 69, 239, 40, 4, 118, 101, 93, 244, 63, 95, 206, 85, 254, 104, 135, 119, 186, 155, 27, 19, 115, 129, 221, 206, 233, 78, 224];
    const TEST_KEY_DER: &[u8] = &[48, 129, 135, 2, 1, 0, 48, 19, 6, 7, 42, 134, 72, 206, 61, 2, 1, 6, 8, 42, 134, 72, 206, 61, 3, 1, 7, 4, 109, 48, 107, 2, 1, 1, 4, 32, 138, 53, 88, 66, 205, 145, 104, 220, 139, 243, 244, 134, 148, 77, 50, 185, 186, 146, 79, 139, 246, 119, 248, 20, 206, 64, 173, 12, 194, 134, 242, 96, 161, 68, 3, 66, 0, 4, 186, 249, 217, 224, 26, 172, 74, 75, 64, 90, 33, 72, 68, 122, 66, 57, 138, 120, 12, 101, 29, 29, 26, 221, 225, 87, 194, 16, 178, 235, 140, 173, 65, 243, 75, 128, 166, 234, 102, 73, 233, 46, 82, 171, 151, 161, 63, 139, 187, 138, 243, 71, 208, 139, 58, 185, 168, 114, 137, 98, 233, 112, 160, 159];

}
