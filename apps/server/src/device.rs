//! Device management for signed-in accounts.
//!
//! * `GET /api/devices` — list the caller's devices, most recently active first.
//! * `DELETE /api/devices/{device_id}` — revoke every session for one device
//!   (used by "sign out everywhere" / kicking a lost device).
//!
//! Both endpoints require a valid bearer access token. Devices are registered
//! implicitly at login; this module only exposes and revokes them. The raw IP is
//! never returned — only a keyed digest maintained by the account layer.

use std::sync::Arc;

use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Serialize;

use crate::auth::authenticate;
use crate::store::DeviceRecord;
use crate::{ApiError, AppState};

/// Public view of a device. Never carries the raw IP address.
#[derive(Debug, Serialize)]
pub struct DeviceView {
    pub device_id: String,
    pub name: String,
    pub platform: String,
    pub ip_digest: Option<String>,
    pub created_at: i64,
    pub last_active_at: i64,
    /// True for the device backing the calling access token.
    pub current: bool,
}

impl DeviceView {
    fn from_record(record: DeviceRecord, current_device: &str) -> Self {
        Self {
            current: record.device_id == current_device,
            device_id: record.device_id,
            name: record.name,
            platform: record.platform,
            ip_digest: record.ip_digest,
            created_at: record.created_at,
            last_active_at: record.last_active_at,
        }
    }
}

#[derive(Debug, Serialize)]
pub struct DeviceListResponse {
    pub devices: Vec<DeviceView>,
}

#[derive(Debug, Serialize)]
pub struct RevokeDeviceResponse {
    pub device_id: String,
    pub revoked_sessions: usize,
}

/// `GET /api/devices`.
pub async fn list_devices(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> Response {
    let context = match authenticate(&state, &headers) {
        Ok(context) => context,
        Err(err) => return err.into_response(),
    };
    match state.store.list_devices(&context.user_id) {
        Ok(devices) => {
            let views = devices
                .into_iter()
                .map(|record| DeviceView::from_record(record, &context.device_id))
                .collect();
            (StatusCode::OK, Json(DeviceListResponse { devices: views })).into_response()
        }
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// `DELETE /api/devices/{device_id}`.
pub async fn revoke_device(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(device_id): Path<String>,
) -> Response {
    let context = match authenticate(&state, &headers) {
        Ok(context) => context,
        Err(err) => return err.into_response(),
    };
    let device_id = device_id.trim();
    if device_id.is_empty() || device_id.len() > 256 {
        return ApiError::bad_request("invalid_device", "a device_id is required").into_response();
    }
    match state.store.get_device(&context.user_id, device_id) {
        Ok(None) => {
            return ApiError::new(StatusCode::NOT_FOUND, "unknown_device", "no such device")
                .into_response()
        }
        Ok(Some(_)) => {}
        Err(err) => return ApiError::from(err).into_response(),
    }
    match state.store.revoke_device_sessions(&context.user_id, device_id) {
        Ok(revoked) => {
            // Close every live WebSocket of the revoked sessions so a kicked
            // device stops reading and writing immediately, matching the way a
            // revoked share closes its live sessions.
            for session_id in &revoked {
                state.hub.close_account_session(session_id);
            }
            (
                StatusCode::OK,
                Json(RevokeDeviceResponse {
                    device_id: device_id.to_string(),
                    revoked_sessions: revoked.len(),
                }),
            )
                .into_response()
        }
        Err(err) => ApiError::from(err).into_response(),
    }
}
