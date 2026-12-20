//! Browser-based device authorization (OAuth device-flow style).
//!
//! A desktop client that has no account session yet asks the server for a
//! short-lived flow (`POST /api/auth/device/start`), shows the human-readable
//! `user_code` to the user and opens the system browser at
//! `/authorize?code=XXXX-XXXX`. In the browser the user signs in (or registers)
//! and confirms the request; the browser page calls
//! `POST /api/auth/device/approve` with its normal account bearer token. The
//! desktop then collects its freshly minted token pair by polling
//! `POST /api/auth/device/poll` with the high-entropy `device_code`.
//!
//! * `device_code` is only ever stored as its SHA-256 hash; `user_code` only
//!   locates a request for an authenticated browser session and can never be
//!   exchanged for tokens.
//! * Approving creates the device row, session and token pair through
//!   [`crate::auth::issue_device_session`] — identical to password login.
//! * Tokens live in memory only until the desktop polls once; the flow then
//!   becomes `consumed` and the tokens are dropped. Flows expire after
//!   [`DEVICE_FLOW_TTL_SECS`] and are swept lazily on each request.
//! * `poll` is deliberately not behind the password-login rate limiter: the
//!   desktop polls every couple of seconds for up to ten minutes. `start` has
//!   its own generous per-IP budget.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, MutexGuard};

use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use serde_json::json;

use crate::auth::{self, ClientAddr, RateLimiter};
use crate::store::now_unix;
use crate::{ApiError, AppState};

/// How long a browser authorization request stays valid.
pub const DEVICE_FLOW_TTL_SECS: i64 = 600;
/// Suggested polling interval reported to clients.
pub const DEVICE_POLL_INTERVAL_SECS: i64 = 2;
/// Application name shown on the browser confirmation page.
pub const DEVICE_APPLICATION: &str = "Z-Notes 桌面客户端";
/// Upper bound on concurrent pending flows (guards the in-memory map).
const MAX_FLOWS: usize = 4096;
/// Per-IP budget for `start` (one start per login attempt; generous).
const START_RATE_LIMIT: u32 = 60;
/// Window for the `start` budget.
const START_RATE_WINDOW_SECS: i64 = 60;
/// Alphabet for the human-readable user code (no ambiguous 0/O/1/I).
const USER_CODE_ALPHABET: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

#[derive(Debug, Clone)]
enum FlowState {
    Pending,
    Approved {
        user_id: String,
        email: String,
        access_token: String,
        refresh_token: String,
    },
    Denied,
    Consumed,
}

#[derive(Debug, Clone)]
struct DeviceFlow {
    user_code: String,
    device_id: String,
    device_name: String,
    platform: String,
    expires_at: i64,
    state: FlowState,
}

/// In-memory flow table (process-local, never persisted).
pub struct DeviceAuthStore {
    /// Keyed by the SHA-256 hash of the high-entropy `device_code`.
    flows: Mutex<HashMap<String, DeviceFlow>>,
    start_limiter: RateLimiter,
}

impl Default for DeviceAuthStore {
    fn default() -> Self {
        Self::new()
    }
}

impl DeviceAuthStore {
    pub fn new() -> Self {
        Self {
            flows: Mutex::new(HashMap::new()),
            start_limiter: RateLimiter::new(START_RATE_LIMIT, START_RATE_WINDOW_SECS),
        }
    }

    fn lock(&self, now: i64) -> MutexGuard<'_, HashMap<String, DeviceFlow>> {
        let mut flows = self
            .flows
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        flows.retain(|_, flow| flow.expires_at > now);
        flows
    }
}

/// Display form `XXXX-XXXX` of the internal 8-character user code.
pub fn display_user_code(code: &str) -> String {
    if code.len() == 8 {
        format!("{}-{}", &code[..4], &code[4..])
    } else {
        code.to_string()
    }
}

/// Normalise a user-entered code (`xxxx xxxx`, `XXXX-XXXX`) to the 8-character
/// uppercase internal form. `None` when the format is invalid.
pub fn normalize_user_code(raw: &str) -> Option<String> {
    let cleaned: String = raw
        .chars()
        .filter(|c| *c != '-' && !c.is_whitespace())
        .map(|c| c.to_ascii_uppercase())
        .collect();
    if cleaned.len() == 8 && cleaned.bytes().all(|b| b.is_ascii_alphanumeric()) {
        Some(cleaned)
    } else {
        None
    }
}

fn generate_user_code() -> Result<String, ApiError> {
    let mut bytes = [0u8; 8];
    getrandom::fill(&mut bytes).map_err(|_| ApiError::internal("randomness unavailable"))?;
    let code: String = bytes
        .iter()
        .map(|byte| USER_CODE_ALPHABET[(byte & 31) as usize] as char)
        .collect();
    Ok(code)
}

fn expired() -> ApiError {
    ApiError::new(StatusCode::GONE, "flow_expired", "授权已过期，请重新打开浏览器")
}

#[derive(Debug, Deserialize)]
pub struct DeviceStartRequest {
    pub device_id: String,
    #[serde(default)]
    pub device_name: Option<String>,
    #[serde(default)]
    pub platform: Option<String>,
}

/// `POST /api/auth/device/start` — open a browser authorization request.
pub async fn start(
    State(state): State<Arc<AppState>>,
    ClientAddr(peer): ClientAddr,
    headers: HeaderMap,
    Json(req): Json<DeviceStartRequest>,
) -> Response {
    let now = now_unix();
    let key = auth::client_key(&headers, peer, state.trust_forwarded_headers);
    if !state.device_auth.start_limiter.check(&key, now) {
        return ApiError::new(
            StatusCode::TOO_MANY_REQUESTS,
            "rate_limited",
            "请求过于频繁，请稍后再试",
        )
        .into_response();
    }
    let device_id = req.device_id.trim();
    if device_id.is_empty() || device_id.len() > 256 {
        return ApiError::bad_request("invalid_device", "a device_id is required").into_response();
    }
    let device_name = req
        .device_name
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("Unknown device")
        .to_string();
    let platform = req
        .platform
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("unknown")
        .to_string();
    let device_code = match auth::random_hex(32) {
        Ok(code) => code,
        Err(err) => return ApiError::from(err).into_response(),
    };
    let code_hash = auth::sha256_hex(&device_code);
    let expires_at = now.saturating_add(DEVICE_FLOW_TTL_SECS);

    let mut flows = state.device_auth.lock(now);
    if flows.len() >= MAX_FLOWS {
        return ApiError::new(
            StatusCode::TOO_MANY_REQUESTS,
            "too_many_flows",
            "当前授权请求过多，请稍后再试",
        )
        .into_response();
    }
    let user_code = loop {
        match generate_user_code() {
            Ok(code) => {
                if !flows.values().any(|flow| flow.user_code == code) {
                    break code;
                }
            }
            Err(err) => return err.into_response(),
        }
    };
    flows.insert(
        code_hash,
        DeviceFlow {
            user_code: user_code.clone(),
            device_id: device_id.to_string(),
            device_name,
            platform,
            expires_at,
            state: FlowState::Pending,
        },
    );
    drop(flows);

    Json(json!({
        "device_code": device_code,
        "user_code": display_user_code(&user_code),
        "expires_in": DEVICE_FLOW_TTL_SECS,
        "interval": DEVICE_POLL_INTERVAL_SECS,
        "verification_path": format!("/authorize?code={user_code}"),
    }))
    .into_response()
}

#[derive(Debug, Deserialize)]
pub struct DevicePollRequest {
    pub device_code: String,
}

/// `POST /api/auth/device/poll` — the desktop collects the approved session.
pub async fn poll(
    State(state): State<Arc<AppState>>,
    Json(req): Json<DevicePollRequest>,
) -> Response {
    let now = now_unix();
    if req.device_code.trim().is_empty() {
        return expired().into_response();
    }
    let code_hash = auth::sha256_hex(req.device_code.trim());
    let mut flows = state.device_auth.lock(now);
    let Some(flow) = flows.get_mut(&code_hash) else {
        return expired().into_response();
    };
    match &flow.state {
        FlowState::Pending => Json(json!({ "status": "pending" })).into_response(),
        FlowState::Denied => {
            ApiError::forbidden("access_denied", "授权已取消").into_response()
        }
        FlowState::Consumed => {
            ApiError::new(StatusCode::GONE, "flow_used", "此授权已使用").into_response()
        }
        FlowState::Approved {
            user_id,
            email,
            access_token,
            refresh_token,
        } => {
            let response = json!({
                "status": "approved",
                "access_token": access_token,
                "refresh_token": refresh_token,
                "user_id": user_id,
                "device_id": flow.device_id,
                "email": email,
            });
            // One-time delivery: drop the token plaintext from memory.
            flow.state = FlowState::Consumed;
            Json(response).into_response()
        }
    }
}

#[derive(Debug, Deserialize)]
pub struct DeviceRequestQuery {
    pub code: Option<String>,
}

/// `GET /api/auth/device/request?code=XXXX-XXXX` — browser page reads the
/// pending request for display (never returns tokens).
pub async fn request(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<DeviceRequestQuery>,
) -> Response {
    if let Err(err) = auth::authenticate(&state, &headers) {
        return err.into_response();
    }
    let Some(code) = normalize_user_code(query.code.as_deref().unwrap_or("")) else {
        return ApiError::new(
            StatusCode::UNPROCESSABLE_ENTITY,
            "invalid_code",
            "授权码格式无效",
        )
        .into_response();
    };
    let now = now_unix();
    let flows = state.device_auth.lock(now);
    let Some(flow) = flows.values().find(|flow| flow.user_code == code) else {
        return ApiError::new(StatusCode::GONE, "flow_expired", "授权已过期").into_response();
    };
    let state_label = match &flow.state {
        FlowState::Pending => "pending",
        FlowState::Approved { .. } | FlowState::Consumed => "approved",
        FlowState::Denied => "denied",
    };
    Json(json!({
        "state": state_label,
        "user_code": display_user_code(&flow.user_code),
        "application": DEVICE_APPLICATION,
        "expires_in": (flow.expires_at - now).max(0),
        "device_name": flow.device_name,
        "platform": flow.platform,
    }))
    .into_response()
}

#[derive(Debug, Deserialize)]
pub struct DeviceApproveRequest {
    pub user_code: String,
    #[serde(default)]
    pub approve: bool,
}

/// `POST /api/auth/device/approve` — the signed-in browser approves or denies a
/// pending request. Approving creates the desktop's device session and tokens.
pub async fn approve(
    State(state): State<Arc<AppState>>,
    ClientAddr(peer): ClientAddr,
    headers: HeaderMap,
    Json(req): Json<DeviceApproveRequest>,
) -> Response {
    let context = match auth::authenticate(&state, &headers) {
        Ok(context) => context,
        Err(err) => return err.into_response(),
    };
    let Some(code) = normalize_user_code(&req.user_code) else {
        return ApiError::new(
            StatusCode::UNPROCESSABLE_ENTITY,
            "invalid_code",
            "授权码格式无效",
        )
        .into_response();
    };
    let user = match state.store.get_user_by_id(&context.user_id) {
        Ok(Some(user)) => user,
        Ok(None) => {
            return ApiError::new(
                StatusCode::UNAUTHORIZED,
                "invalid_token",
                "the access token is not valid",
            )
            .into_response()
        }
        Err(err) => return ApiError::from(err).into_response(),
    };
    let now = now_unix();
    let mut flows = state.device_auth.lock(now);
    let Some(key) = flows
        .iter()
        .find(|(_, flow)| flow.user_code == code)
        .map(|(key, _)| key.clone())
    else {
        return ApiError::new(StatusCode::GONE, "flow_expired", "授权已过期").into_response();
    };
    let flow = flows
        .get_mut(&key)
        .expect("flow key was just located in the same lock");
    if !matches!(flow.state, FlowState::Pending) {
        return ApiError::new(
            StatusCode::CONFLICT,
            "flow_processed",
            "此请求已处理",
        )
        .into_response();
    }
    if req.approve {
        let ip_digest = auth::client_ip_digest(&state, &headers, peer);
        match auth::issue_device_session(
            &state,
            &user.user_id,
            &flow.device_id,
            &flow.device_name,
            &flow.platform,
            ip_digest.as_deref(),
            now,
        ) {
            Ok((tokens, _device)) => {
                flow.state = FlowState::Approved {
                    user_id: user.user_id.clone(),
                    email: user.email.clone(),
                    access_token: tokens.access_token,
                    refresh_token: tokens.refresh_token,
                };
                Json(json!({ "status": "approved" })).into_response()
            }
            Err(err) => err.into_response(),
        }
    } else {
        flow.state = FlowState::Denied;
        Json(json!({ "status": "denied" })).into_response()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn user_codes_are_normalised_and_displayed() {
        assert_eq!(display_user_code("ABCDEFGH"), "ABCD-EFGH");
        assert_eq!(normalize_user_code(" abcd-efgh "), Some("ABCDEFGH".to_string()));
        assert_eq!(normalize_user_code("abcd efgh"), Some("ABCDEFGH".to_string()));
        assert_eq!(normalize_user_code("short"), None);
        assert_eq!(normalize_user_code("ABCD-EFG!"), None);
        assert_eq!(normalize_user_code(""), None);
    }

    #[test]
    fn expired_flows_are_swept_on_lock() {
        let store = DeviceAuthStore::new();
        {
            let mut flows = store.flows.lock().unwrap();
            flows.insert(
                "hash".to_string(),
                DeviceFlow {
                    user_code: "ABCDEFGH".to_string(),
                    device_id: "device-1".to_string(),
                    device_name: "Desktop".to_string(),
                    platform: "windows".to_string(),
                    expires_at: 10,
                    state: FlowState::Pending,
                },
            );
        }
        assert!(store.lock(100).is_empty(), "expired flows are removed lazily");
    }
}
