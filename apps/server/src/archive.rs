//! Encrypted whole-vault archives and one-time device key hand-off (N69).
//!
//! The server is a storage-only peer: a client encrypts its whole local vault
//! with its own master key (see [`znotes_sync::crypto`]) and uploads the
//! resulting opaque [`Envelope`](znotes_sync::crypto::Envelope) bytes. The
//! server keeps, per `user_id + device_id`, the most recent
//! [`ARCHIVE_RETAIN_VERSIONS`] envelopes plus their version numbers and
//! timestamps. It never receives a key and never inspects the payload, so it
//! cannot read a note; any device that holds the master key can download a
//! version and restore it.
//!
//! # Endpoints
//!
//! * `POST /api/archive` — upload one encrypted snapshot (raw bytes). The
//!   version is allocated server-side.
//! * `GET /api/archive` — list snapshot metadata (never the envelopes).
//! * `GET /api/archive/{device_id}/{version}` — download one envelope.
//! * `POST /api/key-envelopes` — deposit a wrapped master key for a target
//!   device of the same account.
//! * `GET /api/key-envelopes?device_id=…` — consume (once) a pending wrapper;
//!   only the named device may fetch it.
//! * `GET|PUT /api/documents/{doc_id}` — account-scoped document read/write,
//!   the HTTP counterpart of `/sync`. Cross-user access is `404`.
//!
//! Every endpoint requires a valid access token; the account is taken from it,
//! never from the request body. Archive and envelope rows are addressed only
//! through the authenticated `user_id`, so another account's `(device_id,
//! version)` is simply not found.

use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::{Deserialize, Serialize};

use crate::auth::authenticate;
use crate::store::{ArchiveSnapshotMeta, KeyEnvelopeRecord};
use crate::{valid_doc_id, ApiError, AppState};
use std::sync::Arc;

/// How many versions of each device's encrypted snapshot are retained. A
/// rollback to any retained version therefore always works.
pub const ARCHIVE_RETAIN_VERSIONS: i64 = 10;
/// Largest accepted envelope (also the raw-body limit for uploads).
pub const MAX_UPLOAD_BYTES: usize = znotes_sync::crypto::MAX_ENVELOPE_LEN;

#[derive(Debug, Serialize)]
pub struct UploadResponse {
    pub device_id: String,
    pub version: i64,
    pub size: usize,
    pub retain: i64,
}

#[derive(Debug, Serialize)]
pub struct SnapshotList {
    pub snapshots: Vec<ArchiveSnapshotMeta>,
    pub retain: i64,
}

#[derive(Debug, Deserialize)]
pub struct DepositKeyEnvelope {
    /// Device the wrapped master key is addressed to. Must belong to the same
    /// account.
    pub recipient_device_id: String,
    /// Opaque [`WrappedMasterKey`](znotes_sync::crypto::WrappedMasterKey)
    /// bytes.
    pub envelope: Vec<u8>,
}

#[derive(Debug, Serialize)]
pub struct DepositKeyEnvelopeResponse {
    pub envelope_id: String,
    pub recipient_device_id: String,
}

#[derive(Debug, Deserialize)]
pub struct FetchKeyEnvelopeQuery {
    /// Device fetching its pending envelope. Must be the calling device.
    pub device_id: String,
}

#[derive(Debug, Serialize)]
pub struct KeyEnvelopeResponse {
    pub envelope_id: String,
    pub sender_device_id: String,
    pub envelope: Vec<u8>,
}

fn valid_device_id(device_id: &str) -> bool {
    !device_id.is_empty() && device_id.len() <= 256
}

fn envelope_response(bytes: Vec<u8>) -> Response {
    ([(header::CONTENT_TYPE, "application/octet-stream")], bytes).into_response()
}

fn random_id() -> Result<String, ApiError> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes)
        .map_err(|e| ApiError::internal(format!("randomness unavailable: {e}")))?;
    Ok(hex::encode(bytes))
}

/// `POST /api/archive` — store one opaque encrypted vault snapshot.
pub async fn upload_snapshot(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let context = match authenticate(&state, &headers) {
        Ok(context) => context,
        Err(err) => return err.into_response(),
    };
    if body.is_empty() {
        return ApiError::bad_request("empty_envelope", "the encrypted envelope is empty")
            .into_response();
    }
    if body.len() > MAX_UPLOAD_BYTES {
        return ApiError::bad_request(
            "envelope_too_large",
            format!("the encrypted envelope exceeds {MAX_UPLOAD_BYTES} bytes"),
        )
        .into_response();
    }
    let version = match state.store.insert_archive_snapshot(
        &context.user_id,
        &context.device_id,
        &body,
        ARCHIVE_RETAIN_VERSIONS,
    ) {
        Ok(version) => version,
        Err(err) => return ApiError::from(err).into_response(),
    };
    tracing::info!(
        user_device = %context.device_id,
        version,
        bytes = body.len(),
        "encrypted vault snapshot stored"
    );
    (
        StatusCode::CREATED,
        Json(UploadResponse {
            device_id: context.device_id,
            version,
            size: body.len(),
            retain: ARCHIVE_RETAIN_VERSIONS,
        }),
    )
        .into_response()
}

/// `GET /api/archive` — list the caller's snapshot metadata.
pub async fn list_snapshots(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    let context = match authenticate(&state, &headers) {
        Ok(context) => context,
        Err(err) => return err.into_response(),
    };
    match state.store.list_archive_snapshots(&context.user_id) {
        Ok(snapshots) => Json(SnapshotList {
            snapshots,
            retain: ARCHIVE_RETAIN_VERSIONS,
        })
        .into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// `GET /api/archive/{device_id}/{version}` — download one stored envelope.
///
/// The lookup is scoped to the authenticated account, so another user's device
/// and version combination is indistinguishable from a missing one (404).
pub async fn download_snapshot(
    State(state): State<Arc<AppState>>,
    Path((device_id, version)): Path<(String, i64)>,
    headers: HeaderMap,
) -> Response {
    let context = match authenticate(&state, &headers) {
        Ok(context) => context,
        Err(err) => return err.into_response(),
    };
    if !valid_device_id(&device_id) || version < 1 {
        return ApiError::not_found("not_found", "snapshot not found").into_response();
    }
    match state
        .store
        .get_archive_snapshot(&context.user_id, &device_id, version)
    {
        Ok(Some(envelope)) => envelope_response(envelope),
        Ok(None) => ApiError::not_found("not_found", "snapshot not found").into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// `POST /api/key-envelopes` — deposit a one-time wrapped master key for a new
/// device of the same account.
pub async fn deposit_key_envelope(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(request): Json<DepositKeyEnvelope>,
) -> Response {
    let context = match authenticate(&state, &headers) {
        Ok(context) => context,
        Err(err) => return err.into_response(),
    };
    if !valid_device_id(&request.recipient_device_id) {
        return ApiError::bad_request("invalid_device", "a recipient device_id is required")
            .into_response();
    }
    if request.envelope.is_empty() || request.envelope.len() > MAX_UPLOAD_BYTES {
        return ApiError::bad_request(
            "invalid_envelope",
            "the wrapped-key envelope size is not acceptable",
        )
        .into_response();
    }
    // A device of another account is indistinguishable from an unknown one.
    match state
        .store
        .get_device(&context.user_id, &request.recipient_device_id)
    {
        Ok(Some(_)) => {}
        Ok(None) => {
            return ApiError::not_found("device_not_found", "recipient device not found")
                .into_response();
        }
        Err(err) => return ApiError::from(err).into_response(),
    }
    let envelope_id = match random_id() {
        Ok(id) => id,
        Err(err) => return err.into_response(),
    };
    match state.store.insert_key_envelope(
        &envelope_id,
        &context.user_id,
        &request.recipient_device_id,
        &context.device_id,
        &request.envelope,
        crate::store::now_unix(),
    ) {
        Ok(()) => (
            StatusCode::CREATED,
            Json(DepositKeyEnvelopeResponse {
                envelope_id,
                recipient_device_id: request.recipient_device_id,
            }),
        )
            .into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

/// `GET /api/key-envelopes?device_id=…` — consume one pending envelope.
///
/// Only the device the envelope is addressed to may fetch it (a different own
/// device cannot decrypt it anyway, and this keeps the hand-off scoped). The
/// row is consumed exactly once; a second fetch is `404`.
pub async fn fetch_key_envelope(
    State(state): State<Arc<AppState>>,
    Query(query): Query<FetchKeyEnvelopeQuery>,
    headers: HeaderMap,
) -> Response {
    let context = match authenticate(&state, &headers) {
        Ok(context) => context,
        Err(err) => return err.into_response(),
    };
    if !valid_device_id(&query.device_id) {
        return ApiError::bad_request("invalid_device", "a device_id is required").into_response();
    }
    if query.device_id != context.device_id {
        return ApiError::forbidden(
            "device_mismatch",
            "key envelopes are only available to the device they address",
        )
        .into_response();
    }
    match state
        .store
        .consume_key_envelope(&context.user_id, &query.device_id)
    {
        Ok(Some(record)) => Json(key_envelope_view(record)).into_response(),
        Ok(None) => ApiError::not_found("not_found", "no pending key envelope").into_response(),
        Err(err) => ApiError::from(err).into_response(),
    }
}

fn key_envelope_view(record: KeyEnvelopeRecord) -> KeyEnvelopeResponse {
    KeyEnvelopeResponse {
        envelope_id: record.envelope_id,
        sender_device_id: record.sender_device_id,
        envelope: record.envelope,
    }
}

/// `GET /api/documents/{doc_id}` — account-scoped read of a merged document.
///
/// This is the HTTP counterpart of the `/sync` read path: the caller's account
/// must own the document. Another user's document answers `404`.
pub async fn read_document(
    State(state): State<Arc<AppState>>,
    Path(doc_id): Path<String>,
    headers: HeaderMap,
) -> Response {
    let context = match authenticate(&state, &headers) {
        Ok(context) => context,
        Err(err) => return err.into_response(),
    };
    if !valid_doc_id(&doc_id) {
        return ApiError::bad_request("invalid_doc_id", "the document id is not acceptable")
            .into_response();
    }
    match state.doc_snapshot_as(Some(&context.user_id), &doc_id) {
        Ok(bytes) => envelope_response(bytes),
        Err(err) => err.into_response(),
    }
}

/// `PUT /api/documents/{doc_id}` — account-scoped CRDT write.
///
/// The first signed-in writer of a new document becomes its owner; a document
/// owned by another account answers `404` and nothing is persisted.
pub async fn write_document(
    State(state): State<Arc<AppState>>,
    Path(doc_id): Path<String>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let context = match authenticate(&state, &headers) {
        Ok(context) => context,
        Err(err) => return err.into_response(),
    };
    if !valid_doc_id(&doc_id) {
        return ApiError::bad_request("invalid_doc_id", "the document id is not acceptable")
            .into_response();
    }
    if body.is_empty() {
        return ApiError::bad_request("empty_update", "the update is empty").into_response();
    }
    match state.apply_update_as(Some(&context.user_id), &doc_id, &body) {
        Ok(_) => StatusCode::NO_CONTENT.into_response(),
        Err(err) => err.into_response(),
    }
}
