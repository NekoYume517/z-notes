//! Collaboration host bridge (N86).
//!
//! The webview owns the collaboration socket (presence, cursor overlay), but it
//! must never invent the room's identity: which server, which document and
//! above all which credential is decided here, in Rust, from state the webview
//! cannot read (`<vault>/.znotes/auth.toml`).
//!
//! * [`collab_identity`] — resolves the signed-in account's collaboration
//!   identity: the connected sync server, a *fresh* account access token, the
//!   role (`write` for the account owner) and a display name (the account email,
//!   else the device label). The access token is renewed with the existing
//!   `/api/auth/refresh` rotation before it lapses, and the rotated pair is
//!   written back to the vault's [`AuthStore`]. The refresh token is never
//!   returned to the webview, and no token is ever logged.
//! * [`collab_apply_update`] — applies one `yrs` update received inside a
//!   `CollabMessage::Sync` frame to the *same* local document registry the sync
//!   supervisor uses, persists the merged note body and announces the change
//!   with the existing `sync:doc-update` event, so the shell refreshes the open
//!   note exactly as it does for a `/sync` update.
//!
//! # Why the identity comes from here
//!
//! The real server refuses an account-token collaboration connection unless the
//! socket URL names the document (`?doc=<docId>`), and it re-checks the token on
//! every frame. A token handed out once by the UI would therefore go stale after
//! the 15-minute access lifetime; resolving it per note-open keeps the room
//! alive without putting the refresh token in the webview.

use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use specta::Type;
use tauri::{AppHandle, Emitter, State};

use znotes_core::auth::{AuthStore, SessionTokens, AUTH_FILE};
use znotes_core::transport::{parse_server_url, Scheme};

use super::sync::{self, SyncDocUpdateDto, SYNC_DOC_EVENT};
use super::{AppError, ErrorCode};
use crate::state::AppState;

/// How long one token-refresh request may take.
const HTTP_TIMEOUT: Duration = Duration::from_secs(10);
/// Renew the access token this many seconds before its deadline, so a socket
/// opened right after the call is not using a token that lapses mid-session.
///
/// The shell re-resolves the identity every [`IDENTITY_CHECK_SECS`] seconds; a
/// leeway comfortably larger than that check interval means the refresh always
/// happens on a check *before* the deadline, never after it.
const REFRESH_LEEWAY_SECS: i64 = 180;
/// How often the shell asks for a fresh identity (mirrored in `AppShell.svelte`
/// as `COLLAB_IDENTITY_CHECK_MS`). Together with the leeway above it bounds the
/// window in which a live socket could see an expired token.
pub const IDENTITY_CHECK_SECS: i64 = 45;
/// Refresh-token lifetime the server issues, mirrored from the server contract.
const REFRESH_TTL_SECS: i64 = 30 * 24 * 60 * 60;
/// Local account profile, relative to `.znotes/`.
const ACCOUNT_FILE: &str = "account.json";

/* -------------------------------------------------------------------------- */
/* IPC DTOs                                                                    */
/* -------------------------------------------------------------------------- */

/// What the room may do, mirroring the desktop's `CollabRole`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "snake_case")]
pub enum CollabRoleDto {
    /// Watch, move the caret and leave.
    Read,
    /// Also write document updates.
    Write,
}

/// Everything the webview needs to open one collaboration room.
///
/// The token is an account **access** token (`za1.…`): short-lived, revalidated
/// by the server on every frame, and renewed here before it lapses. The refresh
/// token stays in Rust.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
pub struct CollabIdentityDto {
    /// Connected sync server (`ws://host:port`), never including a token.
    pub server_url: String,
    /// Account access token for the socket handshake.
    pub token: String,
    /// Role the account holds on the document.
    pub role: CollabRoleDto,
    /// Name peers see next to the cursor.
    pub display_name: String,
}

/// Result of applying one peer update.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Type)]
pub struct CollabApplyDto {
    /// CRDT document that received the update (`note-<id>`).
    pub doc_id: String,
    /// Numeric note id, when the document names a note.
    pub note_id: Option<i32>,
    /// Whether the merged text actually changed (a replayed update does not).
    pub changed: bool,
}

/* -------------------------------------------------------------------------- */
/* Local account files                                                         */
/* -------------------------------------------------------------------------- */

#[derive(Debug, Default, Deserialize)]
struct ProfileFile {
    #[serde(default)]
    email: Option<String>,
    #[serde(default)]
    device_id: String,
    #[serde(default)]
    server_url: Option<String>,
}

fn now_unix() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs() as i64)
        .unwrap_or(0)
}

fn load_profile(meta: &Path) -> ProfileFile {
    std::fs::read_to_string(meta.join(ACCOUNT_FILE))
        .ok()
        .and_then(|text| serde_json::from_str::<ProfileFile>(&text).ok())
        .unwrap_or_default()
}

/// The name peers see: the account email when the profile remembers one, else a
/// plain device label. Never the user id or a token.
fn display_name_for(profile: &ProfileFile) -> String {
    profile
        .email
        .as_deref()
        .map(str::trim)
        .filter(|email| !email.is_empty())
        .map(str::to_string)
        .or_else(|| {
            let device = profile.device_id.trim();
            (!device.is_empty()).then(|| format!("本机 · {device}"))
        })
        .unwrap_or_else(|| "本机".to_string())
}

/* -------------------------------------------------------------------------- */
/* Minimal refresh client                                                      */
/* -------------------------------------------------------------------------- */

/// `(host, port)` for the server's plain-HTTP side, normalising the WebSocket
/// spelling the app stores.
fn http_target(server_url: &str) -> Result<(String, u16), String> {
    let trimmed = server_url.trim();
    if trimmed.is_empty() {
        return Err("未设置同步服务器地址".to_string());
    }
    let normalised = if let Some(rest) = trimmed.strip_prefix("http://") {
        format!("ws://{rest}")
    } else if let Some(rest) = trimmed.strip_prefix("https://") {
        format!("wss://{rest}")
    } else {
        trimmed.to_string()
    };
    let endpoint = parse_server_url(&normalised).map_err(|error| error.to_string())?;
    if endpoint.scheme == Scheme::Wss {
        // The desktop build has no TLS stack; the sync UI says so explicitly
        // instead of silently failing to renew.
        return Err("当前版本不支持通过加密连接刷新登录令牌".to_string());
    }
    Ok((endpoint.host, endpoint.port))
}

struct HttpResponse {
    status: u16,
    body: Vec<u8>,
}

fn parse_http_response(raw: &[u8]) -> Result<HttpResponse, String> {
    let split = raw
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .ok_or_else(|| "服务器响应格式不正确".to_string())?;
    let head = String::from_utf8_lossy(&raw[..split]);
    let body = &raw[split + 4..];
    let mut lines = head.split("\r\n");
    let status_line = lines
        .next()
        .ok_or_else(|| "服务器响应格式不正确".to_string())?;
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

fn post_json(host: &str, port: u16, path: &str, body: &[u8]) -> Result<HttpResponse, String> {
    let address = (host, port)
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

    let request = format!(
        "POST {path} HTTP/1.1\r\nHost: {host}:{port}\r\nConnection: close\r\n\
         Accept: application/json\r\nContent-Type: application/json\r\n\
         Content-Length: {}\r\n\r\n",
        body.len()
    );
    stream
        .write_all(request.as_bytes())
        .map_err(|error| format!("发送请求失败：{error}"))?;
    stream
        .write_all(body)
        .map_err(|error| format!("发送请求失败：{error}"))?;

    let mut raw = Vec::new();
    stream
        .read_to_end(&mut raw)
        .map_err(|error| format!("读取服务器响应失败：{error}"))?;
    parse_http_response(&raw)
}

#[derive(Deserialize)]
struct ServerTokens {
    access_token: String,
    refresh_token: String,
    expires_in: i64,
    user_id: String,
    device_id: String,
}

/// Rotate the token pair through the existing `/api/auth/refresh` contract.
///
/// The server marks the presented refresh token used and answers a fresh pair;
/// the caller persists it. A rejected refresh means the pair is dead and the
/// caller reports "not signed in" rather than retrying forever.
fn refresh_tokens(
    server_url: &str,
    tokens: &SessionTokens,
    now: i64,
) -> Result<SessionTokens, String> {
    let (host, port) = http_target(server_url)?;
    let body = serde_json::to_vec(&serde_json::json!({
        "refresh_token": tokens.refresh_token,
    }))
    .map_err(|error| error.to_string())?;
    let response = post_json(&host, port, "/api/auth/refresh", &body)?;
    if response.status != 200 {
        return Err(format!("刷新登录令牌失败（HTTP {}）", response.status));
    }
    let rotated: ServerTokens = serde_json::from_slice(&response.body)
        .map_err(|error| format!("服务器返回了无法解析的令牌：{error}"))?;
    Ok(SessionTokens {
        user_id: rotated.user_id,
        device_id: rotated.device_id,
        access_token: rotated.access_token,
        refresh_token: rotated.refresh_token,
        access_expires_at: now.saturating_add(rotated.expires_in.max(0)),
        refresh_expires_at: now.saturating_add(REFRESH_TTL_SECS),
    })
}

/* -------------------------------------------------------------------------- */
/* Identity resolution                                                         */
/* -------------------------------------------------------------------------- */

/// The shape of one refresh call, so a test can count how often the server's
/// single-use refresh token is actually spent.
type RefreshFn = dyn Fn(&str, &SessionTokens, i64) -> Result<SessionTokens, String> + Send + Sync;

/// Serialises "load the pair, decide, rotate, persist" across the process.
///
/// The shell resolves its collaboration identity more than once per minute (on
/// start, on every sync-status change, on every note open and on the refresh
/// timer). The server marks a refresh token used and answers a fresh pair, and a
/// second use of the same token is treated as theft: it revokes **every** device
/// session of the account (see `apps/server/src/auth.rs`). Two overlapping
/// identity calls used to race on the same stored pair, so one of them always
/// spent the token twice and signed the user out everywhere. Holding this gate
/// around the whole sequence means the later caller waits for the winner and
/// then reads the pair it persisted, so the token is spent exactly once.
pub(crate) fn lock_refresh_gate() -> MutexGuard<'static, ()> {
    static GATE: OnceLock<Mutex<()>> = OnceLock::new();
    GATE.get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Resolve the collaboration identity from the vault's account files.
///
/// Returns `Ok(None)` — never an error — when no account is signed in, the
/// cached session can no longer be renewed, no server is configured, or the
/// token cannot be refreshed: in every one of those cases the editor simply
/// stays solo, and the settings page/sync widget already explains why.
///
/// `sync_server` is the server the sync session is configured for; the account
/// profile's own address is the fallback so a signed-in user who has not opened
/// the sync dialog yet can still collaborate where the account lives.
fn resolve_identity(
    meta: &Path,
    sync_server: Option<String>,
    now: i64,
) -> Result<Option<CollabIdentityDto>, AppError> {
    resolve_identity_with(meta, sync_server, now, &refresh_tokens)
}

/// [`resolve_identity`] with an injectable rotation call (tests count the
/// refresh token's single use).
fn resolve_identity_with(
    meta: &Path,
    sync_server: Option<String>,
    now: i64,
    refresh: &RefreshFn,
) -> Result<Option<CollabIdentityDto>, AppError> {
    let store = AuthStore::at_path(meta.join(AUTH_FILE));
    // Everything that reads the pair and might rotate it stays under the gate:
    // the load has to observe the *persisted* result of a concurrent refresh,
    // otherwise both callers would present the same token.
    let _gate = lock_refresh_gate();
    let Some(tokens) = store.load().map_err(|error| {
        AppError::with_detail(ErrorCode::Io, "无法读取登录状态", error.to_string())
    })?
    else {
        return Ok(None);
    };
    if tokens.refresh_expired(now) {
        return Ok(None);
    }
    let profile = load_profile(meta);
    let server = profile.server_url.clone()
        .or(sync_server)
        .map(|url| url.trim().to_string())
        .filter(|url| !url.is_empty());
    let Some(server) = server else {
        return Ok(None);
    };
    let tokens = if tokens.access_expired(now.saturating_add(REFRESH_LEEWAY_SECS)) {
        match refresh(&server, &tokens, now) {
            Ok(rotated) => {
                // Persist first: a crash after the server rotated the pair but
                // before the save would strand the old, now consumed refresh
                // token.
                store.save(&rotated).map_err(|error| {
                    AppError::with_detail(
                        ErrorCode::Io,
                        "无法保存新的登录令牌",
                        error.to_string(),
                    )
                })?;
                rotated
            }
            Err(error) => {
                if error.contains("HTTP 401") {
                    store.clear().map_err(|error| {
                        AppError::with_detail(ErrorCode::Io, "无法清除登录状态", error.to_string())
                    })?;
                    return Err(AppError::new(ErrorCode::InvalidQuery, "登录已失效，请重新登录"));
                }
                return Err(AppError::new(ErrorCode::Io, "暂时无法续期登录，将自动重试"));
            }
        }
    } else {
        tokens
    };
    Ok(Some(CollabIdentityDto {
        server_url: server,
        token: tokens.access_token,
        role: CollabRoleDto::Write,
        display_name: display_name_for(&profile),
    }))
}

/* -------------------------------------------------------------------------- */
/* Commands                                                                    */
/* -------------------------------------------------------------------------- */

/// Resolve the signed-in account's collaboration identity for the open vault.
///
/// `None` means "stay solo": no vault, no account, an expired session, no
/// configured server, or a token that could not be renewed.
#[tauri::command]
pub async fn collab_identity(
    state: State<'_, AppState>,
) -> Result<Option<CollabIdentityDto>, AppError> {
    let Some(vault) = state.vault() else {
        return Ok(None);
    };
    // Whole-vault mode still resolves the identity: the editor uses it for the
    // presence-only room on `/api/web/vault` (remote cursors), and the legacy
    // `sync_connect` it triggers is a no-op once whole-vault sync is active.
    let sync_server = super::sync::sync_status()
        .ok()
        .and_then(|status| status.server_url);
    let meta: PathBuf = vault.vault_path.join(".znotes");
    let now = now_unix();
    tauri::async_runtime::spawn_blocking(move || resolve_identity(&meta, sync_server, now))
        .await
        .map_err(|error| {
            AppError::with_detail(
                ErrorCode::Internal,
                "读取协作身份失败",
                error.to_string(),
            )
        })?
}

/// Whether a document id is acceptable to the server (same rule as `/collab`).
fn valid_doc_id(doc_id: &str) -> bool {
    !doc_id.is_empty()
        && doc_id.len() <= 128
        && doc_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':'))
}

/// Apply one document update a peer sent inside `CollabMessage::Sync`.
///
/// The update is applied through the sync pipeline ([`sync::apply_remote_update`])
/// so the merged text lands in the same registry and SQLite body a `/sync`
/// update would, then the open note is announced with `sync:doc-update` and the
/// shell re-reads it. An update that changes nothing (a replay, or one the sync
/// socket already delivered) reports `changed: false` and stays silent.
#[tauri::command]
pub fn collab_apply_update(
    app: AppHandle,
    state: State<'_, AppState>,
    doc_id: String,
    update: Vec<u8>,
) -> Result<CollabApplyDto, AppError> {
    let doc_id = doc_id.trim().to_string();
    if !valid_doc_id(&doc_id) {
        return Err(AppError::new(
            ErrorCode::InvalidQuery,
            "协作文档标识不正确",
        ));
    }
    let applied = sync::apply_remote_update(state.inner(), &doc_id, &update)?;
    if applied.changed {
        if let Some(note_id) = applied.note_id {
            let _ = app.emit(
                SYNC_DOC_EVENT,
                SyncDocUpdateDto {
                    doc_id: doc_id.clone(),
                    note_id: Some(note_id),
                },
            );
        }
    }
    Ok(CollabApplyDto {
        doc_id,
        // The bindings forbid i64 (BigInt): note ids are i32 everywhere the UI
        // sees them, so an out-of-range id simply has no numeric form.
        note_id: applied.note_id.and_then(|id| i32::try_from(id).ok()),
        changed: applied.changed,
    })
}

/* -------------------------------------------------------------------------- */
/* Tests                                                                       */
/* -------------------------------------------------------------------------- */

#[cfg(test)]
mod tests {
    use super::*;

    struct TempMeta(PathBuf);

    impl TempMeta {
        fn new(name: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "znotes-n86-collab-{name}-{}",
                std::process::id()
            ));
            let _ = std::fs::remove_dir_all(&path);
            std::fs::create_dir_all(&path).expect("create meta dir");
            Self(path)
        }
    }

    impl Drop for TempMeta {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn sign_in(meta: &TempMeta, access_expires_at: i64, refresh_expires_at: i64) {
        let store = AuthStore::at_path(meta.0.join(AUTH_FILE));
        store
            .save(&SessionTokens {
                user_id: "user-1".into(),
                device_id: "dev-1".into(),
                access_token: "za1.aaaa.bbbb".into(),
                refresh_token: "zr1.cccc.dddd".into(),
                access_expires_at,
                refresh_expires_at,
            })
            .expect("save tokens");
        std::fs::write(
            meta.0.join(ACCOUNT_FILE),
            br#"{"version":1,"device_id":"dev-1","server_url":"ws://127.0.0.1:8787","email":"alice@example.com"}"#,
        )
        .expect("write profile");
    }

    #[test]
    fn identity_uses_the_account_access_token_and_email_for_a_signed_in_user() {
        let meta = TempMeta::new("signed-in");
        let now = 1_000;
        sign_in(&meta, now + 600, now + 86_400);
        let identity = resolve_identity(&meta.0, Some("ws://127.0.0.1:8787".into()), now)
            .expect("resolve")
            .expect("signed in");
        assert_eq!(identity.server_url, "ws://127.0.0.1:8787");
        assert_eq!(identity.token, "za1.aaaa.bbbb");
        assert_eq!(identity.role, CollabRoleDto::Write);
        assert_eq!(identity.display_name, "alice@example.com");
        // The refresh token must never leave Rust.
        assert!(!identity.token.starts_with("zr1."));
    }

    #[test]
    fn identity_falls_back_to_the_profile_server_and_stays_solo_without_one() {
        let meta = TempMeta::new("fallback");
        let now = 1_000;
        sign_in(&meta, now + 600, now + 86_400);
        let identity = resolve_identity(&meta.0, None, now).expect("resolve");
        assert_eq!(
            identity.as_ref().map(|row| row.server_url.as_str()),
            Some("ws://127.0.0.1:8787")
        );

        std::fs::write(
            meta.0.join(ACCOUNT_FILE),
            br#"{"version":1,"device_id":"dev-1","server_url":null,"email":null}"#,
        )
        .expect("write profile");
        assert!(
            resolve_identity(&meta.0, None, now)
                .expect("resolve")
                .is_none(),
            "no configured server means no room"
        );
    }

    #[test]
    fn identity_is_absent_without_a_session_or_after_the_refresh_token_lapsed() {
        let meta = TempMeta::new("signed-out");
        assert!(resolve_identity(&meta.0, Some("ws://127.0.0.1:8787".into()), 1_000)
            .expect("resolve")
            .is_none());

        let now = 1_000;
        sign_in(&meta, now - 10, now - 1);
        assert!(
            resolve_identity(&meta.0, Some("ws://127.0.0.1:8787".into()), now)
                .expect("resolve")
                .is_none(),
            "an unrenewable session can never be handed to the webview"
        );
    }

    #[test]
    fn document_ids_follow_the_server_rule() {
        assert!(valid_doc_id("note-42"));
        assert!(valid_doc_id("share:a.b_c"));
        assert!(!valid_doc_id(""));
        assert!(!valid_doc_id("note/42"));
        assert!(!valid_doc_id(&"x".repeat(129)));
    }

    #[test]
    fn device_label_is_the_fallback_display_name() {
        let profile = ProfileFile {
            email: None,
            device_id: "dev-9".into(),
            server_url: None,
        };
        assert_eq!(display_name_for(&profile), "本机 · dev-9");
        let blank = ProfileFile::default();
        assert_eq!(display_name_for(&blank), "本机");
    }

    /// A rotation that answers a fresh pair, counting how often it ran.
    fn counting_refresh(
        calls: std::sync::Arc<std::sync::atomic::AtomicUsize>,
    ) -> impl Fn(&str, &SessionTokens, i64) -> Result<SessionTokens, String> + Send + Sync {
        move |_server, _tokens, at| {
            calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Ok(SessionTokens {
                user_id: "user-1".into(),
                device_id: "dev-1".into(),
                access_token: format!("za1.rotated.{at}"),
                refresh_token: "zr1.rotated.cccc".into(),
                access_expires_at: at.saturating_add(900),
                refresh_expires_at: at.saturating_add(REFRESH_TTL_SECS),
            })
        }
    }

    #[test]
    fn identity_renews_well_before_the_access_token_lapses() {
        use std::sync::atomic::{AtomicUsize, Ordering as AtomicOrdering};
        use std::sync::Arc;

        // The brief's floor: a check at most every 60 s and at least 120 s of
        // lead time, so a check always *precedes* the deadline.
        const _: () = assert!(
            IDENTITY_CHECK_SECS <= 60,
            "the shell must re-resolve at least once a minute"
        );
        const _: () = assert!(
            REFRESH_LEEWAY_SECS >= 2 * IDENTITY_CHECK_SECS,
            "the lead time must cover whole check intervals, not half of one"
        );
        const _: () = assert!(REFRESH_LEEWAY_SECS >= 120);

        let now = 10_000;
        let calls = Arc::new(AtomicUsize::new(0));
        let rotate = counting_refresh(Arc::clone(&calls));

        // Inside the lead time: rotated, and the new pair is what the webview
        // receives.
        let soon = TempMeta::new("leeway-soon");
        sign_in(&soon, now + REFRESH_LEEWAY_SECS - 1, now + 86_400);
        let identity =
            resolve_identity_with(&soon.0, Some("ws://127.0.0.1:8787".into()), now, &rotate)
                .expect("resolve")
                .expect("signed in");
        assert_eq!(identity.token, format!("za1.rotated.{now}"));
        assert_eq!(calls.load(AtomicOrdering::SeqCst), 1);

        // Comfortably before the deadline: the stored token is used and the
        // single-use refresh token is not spent.
        let fresh = TempMeta::new("leeway-fresh");
        sign_in(&fresh, now + 900, now + 86_400);
        let identity =
            resolve_identity_with(&fresh.0, Some("ws://127.0.0.1:8787".into()), now, &rotate)
                .expect("resolve")
                .expect("signed in");
        assert_eq!(identity.token, "za1.aaaa.bbbb");
        assert_eq!(
            calls.load(AtomicOrdering::SeqCst),
            1,
            "a token with 15 minutes left must not be rotated"
        );
    }

    #[test]
    fn rejected_refresh_clears_session_but_network_failure_keeps_it() {
        let now = 10_000;
        let rejected = TempMeta::new("refresh-rejected");
        sign_in(&rejected, now + 1, now + 86_400);
        let result = resolve_identity_with(&rejected.0, Some("ws://localhost:8787".into()), now,
            &|_, _, _| Err("刷新登录令牌失败（HTTP 401）".into()));
        assert!(result.is_err());
        assert!(AuthStore::at_path(rejected.0.join(AUTH_FILE)).load().unwrap().is_none());

        let offline = TempMeta::new("refresh-offline");
        sign_in(&offline, now + 1, now + 86_400);
        let result = resolve_identity_with(&offline.0, Some("ws://localhost:8787".into()), now,
            &|_, _, _| Err("connection refused".into()));
        assert!(result.is_err());
        assert!(AuthStore::at_path(offline.0.join(AUTH_FILE)).load().unwrap().is_some());
    }

    #[test]
    fn concurrent_identity_calls_spend_the_refresh_token_once() {
        // Both calls start with the same nearly-expired pair. The server marks
        // a refresh token used and treats a second use as theft (revoking every
        // device session), so exactly one rotation may reach it.
        use std::sync::atomic::{AtomicUsize, Ordering as AtomicOrdering};
        use std::sync::{Arc, Barrier};

        let meta = TempMeta::new("concurrent");
        let now = 20_000;
        sign_in(&meta, now + 5, now + 86_400);

        let calls = Arc::new(AtomicUsize::new(0));
        let rotate = {
            let calls = Arc::clone(&calls);
            move |_server: &str, _tokens: &SessionTokens, at: i64| {
                calls.fetch_add(1, AtomicOrdering::SeqCst);
                // Stand in for the HTTP round-trip: the second caller arrives
                // while the first is still talking to the server.
                std::thread::sleep(Duration::from_millis(150));
                Ok(SessionTokens {
                    user_id: "user-1".into(),
                    device_id: "dev-1".into(),
                    access_token: format!("za1.rotated.{at}"),
                    refresh_token: "zr1.rotated.cccc".into(),
                    access_expires_at: at.saturating_add(900),
                    refresh_expires_at: at.saturating_add(REFRESH_TTL_SECS),
                })
            }
        };

        let barrier = Arc::new(Barrier::new(2));
        let tokens = std::thread::scope(|scope| {
            let mut handles = Vec::new();
            for _ in 0..2 {
                let path = meta.0.clone();
                let barrier = Arc::clone(&barrier);
                let rotate = &rotate;
                handles.push(scope.spawn(move || {
                    barrier.wait();
                    resolve_identity_with(&path, Some("ws://127.0.0.1:8787".into()), now, rotate)
                        .expect("resolve")
                        .expect("signed in")
                        .token
                }));
            }
            handles
                .into_iter()
                .map(|handle| handle.join().expect("join"))
                .collect::<Vec<_>>()
        });

        assert_eq!(
            calls.load(AtomicOrdering::SeqCst),
            1,
            "the single-use refresh token must be spent exactly once"
        );
        assert_eq!(
            tokens[0], tokens[1],
            "the waiting caller uses the rotated pair"
        );
        assert_eq!(tokens[0], format!("za1.rotated.{now}"));
    }

    /// Real server: two overlapping identity calls must leave the account
    /// signed in.
    ///
    /// The server marks a refresh token used and answers `401 token_reuse` on a
    /// second use, revoking every session of that device. This drives the real
    /// refresh client (`refresh_tokens`, plain HTTP) against a running server
    /// with a pair that is inside the lead time, twice at once, then checks that
    /// the session still rotates. Ignored by default; run it with:
    ///
    /// ```text
    /// ZNOTES_N86_SERVER_URL=ws://127.0.0.1:18787 \
    /// ZNOTES_N86_ACCESS_A=za1.… ZNOTES_N86_REFRESH_A=zr1.… \
    /// cargo test -p znotes-desktop --lib \
    ///   commands::collab::tests::real_server -- --ignored --nocapture
    /// ```
    #[test]
    #[ignore = "needs a running znotes-server plus one device token pair (see the doc comment)"]
    fn real_server_concurrent_identity_calls_keep_the_session_alive() {
        use std::sync::{Arc, Barrier};

        let server = std::env::var("ZNOTES_N86_SERVER_URL").expect("ZNOTES_N86_SERVER_URL");
        let access = std::env::var("ZNOTES_N86_ACCESS_A").expect("ZNOTES_N86_ACCESS_A");
        let refresh = std::env::var("ZNOTES_N86_REFRESH_A").expect("ZNOTES_N86_REFRESH_A");

        let meta = TempMeta::new("real-refresh");
        let now = now_unix();
        let store = AuthStore::at_path(meta.0.join(AUTH_FILE));
        // Five seconds of access lifetime left: comfortably inside the lead
        // time, so the first identity call must rotate the pair.
        store
            .save(&SessionTokens {
                user_id: "real-device".into(),
                device_id: "device-A".into(),
                access_token: access,
                refresh_token: refresh,
                access_expires_at: now + 5,
                refresh_expires_at: now + REFRESH_TTL_SECS,
            })
            .expect("save the token pair");
        std::fs::write(
            meta.0.join(ACCOUNT_FILE),
            br#"{"version":1,"device_id":"device-A","server_url":null,"email":"n86-verify@example.com"}"#,
        )
        .expect("write profile");

        let barrier = Arc::new(Barrier::new(2));
        let tokens = std::thread::scope(|scope| {
            let mut handles = Vec::new();
            for _ in 0..2 {
                let path = meta.0.clone();
                let server = server.clone();
                let barrier = Arc::clone(&barrier);
                handles.push(scope.spawn(move || {
                    barrier.wait();
                    resolve_identity(&path, Some(server), now_unix())
                }));
            }
            handles
                .into_iter()
                .map(|handle| handle.join().expect("join"))
                .map(|resolved| {
                    resolved
                        .expect("resolve")
                        .expect("both calls stay signed in")
                })
                .collect::<Vec<_>>()
        });
        println!(
            "[N86] both concurrent identity calls returned the same access token: {}",
            tokens[0].token == tokens[1].token
        );
        assert_eq!(
            tokens[0].token, tokens[1].token,
            "one rotation served both callers"
        );
        assert_ne!(
            tokens[0].token, "",
            "a live access token must be handed to the webview"
        );

        // The decisive check: if the single-use refresh token had been spent
        // twice, the server would have revoked this device and this rotation
        // would fail with 401 token_reuse.
        let stored = store
            .load()
            .expect("read the stored pair")
            .expect("the pair is still there");
        let rotated = refresh_tokens(&server, &stored, now_unix())
            .expect("the session survived two overlapping identity calls");
        assert_ne!(rotated.access_token, stored.access_token);
        println!("[N86] a further refresh still succeeded: the device was not revoked");
    }
}
