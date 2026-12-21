//! Z-Notes self-hosted sync server.
//!
//! * `GET /healthz` — liveness + database probe.
//! * `GET /sync` — axum WebSocket carrying the `znotes-sync` postcard protocol
//!   (Hello / Subscribe / Update / Ack / Ping / Pong).
//! * `POST|GET /api/shares`, `GET|PATCH|DELETE /api/shares/{id}` — share
//!   management. Requires the administrator token configured with
//!   `ZNOTES_ADMIN_TOKEN`. `PATCH` changes permission and/or expiry in place;
//!   `DELETE` revokes immediately.
//! * `GET /api/shared/doc` — anonymous read access to a shared document via a
//!   share token (`?token=`, `X-Share-Token` or `Authorization: Bearer`).
//! * `POST /api/auth/{register,login,refresh,logout}` — account authentication
//!   (see [`auth`]).
//! * `GET /api/devices`, `DELETE /api/devices/{device_id}` — signed-in device
//!   management (see [`device`]).
//!
//! Persistence is SQLite by default (bundled engine, migrations run at startup);
//! the `postgres` cargo feature reserves the alternative backend slot. All
//! document reads/writes flow through [`AppState`], which lazily replays the
//! stored merged update into an in-memory `yrs` registry and persists the merged
//! state after every accepted update.

// `share::LivenessCache::len` is a test-only cache introspection helper; it has
// no `is_empty` sibling and is not part of the public surface, so the style
// lint does not apply. Scoped here rather than editing the shared share module.
#![allow(clippy::len_without_is_empty)]
// The admin overview builds one large `json!` object (wide macro nesting).
#![recursion_limit = "512"]

pub mod admin;
pub mod ai;
pub mod archive;
pub mod attachment_gc;
pub mod attachments;
pub mod auth;
pub mod collab;
pub mod device;
pub mod device_auth;
pub mod history;
pub mod mail;
pub mod metrics;
pub mod presence;
pub mod share;
pub mod storage;
pub mod store;
pub mod temp_share;
pub mod vault;
pub mod web;
pub mod ws;

use std::collections::{HashMap, HashSet, VecDeque};
use std::fmt;
use std::net::{IpAddr, SocketAddr};
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::{Arc, Mutex};

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use serde_json::json;
use thiserror::Error;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::broadcast;
use yrs::{GetString, Text, Transact};
use znotes_sync::{DocError, DocRegistry};

use crate::share::AdminAuth;
use crate::store::{Store, StoreError};

/// Default listen address.
pub const DEFAULT_BIND: &str = "127.0.0.1:8787";
/// Default SQLite file (relative to the working directory).
pub const DEFAULT_DATABASE: &str = "znotes.sqlite";
/// Default maximum WebSocket message size (8 MiB).
pub const DEFAULT_MAX_MESSAGE_BYTES: usize = 8 * 1024 * 1024;
/// Hard upper bound for the message size setting (256 MiB).
pub const MAX_MESSAGE_BYTES_LIMIT: usize = 256 * 1024 * 1024;

/// Whether a document id is acceptable (both for shares and sync sessions).
pub fn valid_doc_id(doc_id: &str) -> bool {
    !doc_id.is_empty()
        && doc_id.len() <= 128
        && doc_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':'))
}

/// Errors raised while servicing a document.
#[derive(Debug, Error)]
pub enum AppError {
    #[error(transparent)]
    Store(#[from] StoreError),
    #[error(transparent)]
    Crdt(#[from] DocError),
    /// The calling account does not own this document. Reported to clients as
    /// `404 not_found` so the existence of another user's document is not
    /// disclosed.
    #[error("document access denied")]
    AccessDenied,
    #[error("document changed since it was read")]
    Conflict,
}

impl IntoResponse for AppError {
    fn into_response(self) -> Response {
        match self {
            AppError::AccessDenied => {
                ApiError::not_found("not_found", "document not found").into_response()
            }
            other => {
                tracing::error!(error = %other, "document operation failed");
                ApiError::internal("document operation failed").into_response()
            }
        }
    }
}

/// JSON error envelope. Never includes tokens.
#[derive(Debug)]
pub struct ApiError {
    status: StatusCode,
    code: &'static str,
    message: String,
}

impl ApiError {
    pub fn new(status: StatusCode, code: &'static str, message: impl Into<String>) -> Self {
        Self {
            status,
            code,
            message: message.into(),
        }
    }

    pub fn bad_request(code: &'static str, message: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_REQUEST, code, message)
    }

    pub fn internal(message: impl Into<String>) -> Self {
        Self::new(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", message)
    }

    pub fn not_found(code: &'static str, message: impl Into<String>) -> Self {
        Self::new(StatusCode::NOT_FOUND, code, message)
    }

    pub fn forbidden(code: &'static str, message: impl Into<String>) -> Self {
        Self::new(StatusCode::FORBIDDEN, code, message)
    }
}

impl From<StoreError> for ApiError {
    fn from(err: StoreError) -> Self {
        tracing::error!(error = %err, "store operation failed");
        ApiError::internal("store operation failed")
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (
            self.status,
            Json(json!({ "error": self.code, "message": self.message })),
        )
            .into_response()
    }
}

/// A document changed in this process. Browser sockets subscribe to this so a
/// write that arrived over the native `/sync` WebSocket (the desktop client) is
/// pushed to open browser tabs as well. Payloads stay tiny: the text is read
/// from the registry when a socket is about to send it, so one slow subscriber
/// cannot pin a large buffer here.
#[derive(Debug, Clone)]
pub struct DocChanged {
    pub doc_id: String,
}

/// An account's vault snapshot changed. Every open `/api/web/vault` socket
/// subscribed to this broadcast re-reads the snapshot and pushes it.
#[derive(Debug, Clone)]
pub struct VaultChanged {
    pub user_id: String,
    pub version: i64,
}

/// One note's Markdown changed through the `note-text` realtime message. Kept
/// separate from [`VaultChanged`] so a per-keystroke text edit fans out as a
/// small note-sized frame instead of re-sending the whole vault snapshot.
#[derive(Debug, Clone)]
pub struct NoteTextEvent {
    pub user_id: String,
    pub note_uid: String,
    pub markdown: String,
    /// Compact patch from `base_updated_at`'s body to `markdown` (UTF-16
    /// offsets). Sent instead of the full body to connections that announced
    /// patch support; legacy connections still receive `markdown`.
    pub patch: Option<znotes_sync::text_patch::TextPatch>,
    /// Server revision of the body the patch applies to (the previous
    /// `updated_at`).
    pub base_updated_at: String,
    /// Normalized block ops for block-sync connections (only set when the
    /// edit arrived as block ops or was converted from a rollback).
    pub block_ops: Option<Vec<znotes_sync::block_sync::BlockOp>>,
    pub updated_at: String,
    pub version: i64,
    /// Socket that produced the edit; never receives its own echo.
    pub origin_socket_id: u64,
}

/// Bounded in-memory cache of recent text bodies keyed by an opaque string
/// (for example `note\u{1f}<user>\u{1f}<uid>\u{1f}<updated_at>` or
/// `doc\u{1f}<doc_id>\u{1f}<fingerprint>`).
///
/// Used only to answer a stale realtime edit with a compact patch (from the
/// sender's base to the current body) instead of resending the whole text on a
/// conflict. Purely an optimization: a miss falls back to the full body.
#[derive(Default)]
pub struct TextHistory {
    order: VecDeque<String>,
    entries: HashMap<String, String>,
    bytes: usize,
}

const TEXT_HISTORY_MAX_ENTRIES: usize = 256;
const TEXT_HISTORY_MAX_BYTES: usize = 32 * 1024 * 1024;

impl TextHistory {
    pub fn remember(&mut self, key: String, text: &str) {
        if text.len() > TEXT_HISTORY_MAX_BYTES {
            return;
        }
        if let Some(old) = self.entries.insert(key.clone(), text.to_string()) {
            self.bytes = self.bytes.saturating_sub(old.len());
        } else {
            self.order.push_back(key);
        }
        self.bytes += text.len();
        while self.entries.len() > TEXT_HISTORY_MAX_ENTRIES || self.bytes > TEXT_HISTORY_MAX_BYTES {
            let Some(oldest) = self.order.pop_front() else {
                break;
            };
            if let Some(removed) = self.entries.remove(&oldest) {
                self.bytes = self.bytes.saturating_sub(removed.len());
            }
        }
    }

    pub fn recall(&self, key: &str) -> Option<String> {
        self.entries.get(key).cloned()
    }
}

/// Shared server state.
pub struct AppState {
    pub store: Arc<Store>,
    docs: Mutex<DocRegistry>,
    loaded: Mutex<HashSet<String>>,
    pub hub: Arc<ws::Hub>,
    /// Ephemeral realtime rooms (N32): who is online and where their cursor is.
    pub collab_hub: Arc<collab::CollabHub>,
    pub admin: Option<AdminAuth>,
    pub max_message_bytes: usize,
    /// Per-IP guard for the auth endpoints.
    pub rate_limiter: auth::RateLimiter,
    /// Per-IP guard for anonymous temporary single-note share creation.
    pub temp_share_limiter: auth::RateLimiter,
    /// Whether `X-Forwarded-For` / `X-Real-IP` may be trusted for the client
    /// address. Off by default: a direct client can forge those headers, so the
    /// socket peer is authoritative unless the operator declares the server sits
    /// behind a trusted reverse proxy (`ZNOTES_TRUSTED_PROXY=true`).
    pub trust_forwarded_headers: bool,
    /// Every accepted document write, regardless of transport (N70). Browser
    /// sync sockets fan this out to open tabs.
    pub doc_events: broadcast::Sender<DocChanged>,
    /// Every accepted vault snapshot write. `/api/web/vault` sockets fan this
    /// out to the account's other devices/tabs.
    pub vault_events: broadcast::Sender<VaultChanged>,
    /// Per-note Markdown edits from the `note-text` realtime message, fanned
    /// out to the account's other `/api/web/vault` sockets.
    pub note_events: broadcast::Sender<NoteTextEvent>,
    /// Ephemeral online cursors / selections (never persisted), shared by the
    /// `/api/web/vault` and `/api/web/sync` JSON sockets.
    pub presence: Arc<presence::PresenceHub>,
    /// Short-lived browser device-authorization flows (never persisted).
    pub device_auth: Arc<device_auth::DeviceAuthStore>,
    /// Traffic / sync counters and system sampler state (shared with the
    /// store so every accepted snapshot write is counted).
    pub metrics: Arc<metrics::Metrics>,
    /// Recent note/doc bodies for compact conflict replies (see
    /// [`TextHistory`]).
    pub text_history: Mutex<TextHistory>,
    /// Transactional mail sender (real SMTP by default; tests inject a
    /// recording sender via [`AppState::with_mailer`]).
    pub mailer: Arc<dyn mail::MailSender>,
    /// Built browser client (`apps/web/dist`), served at the server root.
    /// `None` disables static serving; tests drive the router without it.
    /// Behind a mutex because [`serve`] fills it from [`Config`] after
    /// `AppState::new` (main is a thin caller and does not rebuild state).
    web_dir: Mutex<Option<PathBuf>>,
}

impl fmt::Debug for AppState {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AppState")
            .field("admin", &self.admin)
            .field("max_message_bytes", &self.max_message_bytes)
            .field("trust_forwarded_headers", &self.trust_forwarded_headers)
            .finish_non_exhaustive()
    }
}

impl AppState {
    pub fn new(store: Arc<Store>, admin_token: Option<String>, max_message_bytes: usize) -> Self {
        let (doc_events, _) = broadcast::channel(256);
        let (vault_events, _) = broadcast::channel(256);
        let (note_events, _) = broadcast::channel(256);
        let metrics = store.metrics();
        Self {
            store,
            docs: Mutex::new(DocRegistry::new()),
            loaded: Mutex::new(HashSet::new()),
            hub: Arc::new(ws::Hub::new()),
            collab_hub: Arc::new(collab::CollabHub::default()),
            admin: admin_token.map(AdminAuth::new),
            max_message_bytes: max_message_bytes.clamp(1024, MAX_MESSAGE_BYTES_LIMIT),
            rate_limiter: auth::RateLimiter::new(
                auth::RATE_LIMIT_PER_WINDOW,
                auth::RATE_LIMIT_WINDOW_SECS,
            ),
            temp_share_limiter: auth::RateLimiter::new(
                temp_share::TEMP_CREATE_RATE_LIMIT,
                temp_share::TEMP_CREATE_RATE_WINDOW_SECS,
            ),
            trust_forwarded_headers: false,
            doc_events,
            vault_events,
            note_events,
            presence: Arc::new(presence::PresenceHub::new()),
            device_auth: Arc::new(device_auth::DeviceAuthStore::new()),
            metrics,
            text_history: Mutex::new(TextHistory::default()),
            mailer: Arc::new(mail::SmtpMailer),
            web_dir: Mutex::new(None),
        }
    }

    /// Replace the mail sender (tests inject a recording implementation).
    #[must_use]
    pub fn with_mailer(mut self, mailer: Arc<dyn mail::MailSender>) -> Self {
        self.mailer = mailer;
        self
    }

    /// Shared mail sender handle.
    pub fn mailer(&self) -> Arc<dyn mail::MailSender> {
        Arc::clone(&self.mailer)
    }

    /// Remember one note body at its revision stamp for compact conflict
    /// patches.
    pub fn remember_note_body(&self, user_id: &str, note_uid: &str, updated_at: &str, markdown: &str) {
        if updated_at.is_empty() || markdown.len() > TEXT_HISTORY_MAX_BYTES {
            return;
        }
        let key = format!("note\u{1f}{user_id}\u{1f}{note_uid}\u{1f}{updated_at}");
        self.text_history
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remember(key, markdown);
    }

    /// Recall a note body remembered at `updated_at`.
    pub fn recall_note_body(&self, user_id: &str, note_uid: &str, updated_at: &str) -> Option<String> {
        let key = format!("note\u{1f}{user_id}\u{1f}{note_uid}\u{1f}{updated_at}");
        self.text_history
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .recall(&key)
    }

    /// Remember a document's current text under its fingerprint.
    pub fn remember_doc_text(&self, doc_id: &str, text: &str) {
        let rev = znotes_sync::text_patch::text_fingerprint(text);
        let key = format!("doc\u{1f}{doc_id}\u{1f}{rev}");
        self.text_history
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remember(key, text);
    }

    /// Recall a document's text by fingerprint.
    pub fn recall_doc_text(&self, doc_id: &str, rev: &str) -> Option<String> {
        if rev.is_empty() {
            return None;
        }
        let key = format!("doc\u{1f}{doc_id}\u{1f}{rev}");
        self.text_history
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .recall(&key)
    }

    /// Serve the built browser client from `dir` (see [`AppState::web_dir`]).
    #[must_use]
    pub fn with_web_dir(self, dir: Option<PathBuf>) -> Self {
        self.set_web_dir(dir);
        self
    }

    /// Replace the static web client directory.
    pub fn set_web_dir(&self, dir: Option<PathBuf>) {
        *self
            .web_dir
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()) = dir;
    }

    /// Current static web client directory.
    pub fn web_dir(&self) -> Option<PathBuf> {
        self.web_dir
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    /// Declare whether forwarded client-IP headers may be trusted (see
    /// [`AppState::trust_forwarded_headers`]). Builder form keeps the common
    /// `new(store, admin, bytes)` call sites unchanged.
    #[must_use]
    pub fn with_trusted_proxy(mut self, trust: bool) -> Self {
        self.trust_forwarded_headers = trust;
        self
    }

    fn lock_docs(&self) -> std::sync::MutexGuard<'_, DocRegistry> {
        self.docs
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn lock_loaded(&self) -> std::sync::MutexGuard<'_, HashSet<String>> {
        self.loaded
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Make sure the in-memory replica contains everything persisted for
    /// `doc_id`. Safe to call concurrently: replay is idempotent and the loaded
    /// set is checked again under the lock.
    fn ensure_doc(&self, doc_id: &str) -> Result<(), AppError> {
        if self.lock_loaded().contains(doc_id) {
            return Ok(());
        }
        let stored = self.store.load_doc(doc_id)?;
        let mut loaded = self.lock_loaded();
        if loaded.contains(doc_id) {
            return Ok(());
        }
        let mut docs = self.lock_docs();
        docs.create(doc_id);
        if let Some(bytes) = stored {
            if !bytes.is_empty() {
                docs.apply_update(doc_id, &bytes).map_err(AppError::Crdt)?;
            }
        }
        loaded.insert(doc_id.to_string());
        Ok(())
    }

    /// Enforce document ownership for an account caller.
    ///
    /// `owner = None` covers administrator and share-token connections, which
    /// are authorised by their own credential. An account may open a document
    /// that does not exist yet or is a legacy unowned row; a document owned by a
    /// *different* account is reported as [`AppError::AccessDenied`] (404), never
    /// as a distinguishable 403, so cross-user probing learns nothing.
    pub fn authorize_doc(&self, owner: Option<&str>, doc_id: &str) -> Result<(), AppError> {
        let Some(user_id) = owner else {
            return Ok(());
        };
        // Temporary single-note share documents are reachable only through
        // their owner token or share link, never through an account session.
        if crate::temp_share::is_temp_doc_id(doc_id) {
            return Err(AppError::AccessDenied);
        }
        match self.store.doc_owner(doc_id)? {
            Some(existing) if existing != user_id => Err(AppError::AccessDenied),
            _ => Ok(()),
        }
    }

    /// Apply one CRDT update on behalf of `owner`, persist the merged state and
    /// return the new state vector.
    ///
    /// The ownership check is repeated while the registry lock is held, so a
    /// writer cannot slip past a doc another account claimed in the meantime.
    /// Persistence happens before the caller acknowledges the update.
    pub fn apply_update_as(
        &self,
        owner: Option<&str>,
        doc_id: &str,
        update: &[u8],
    ) -> Result<Vec<u8>, AppError> {
        self.ensure_doc(doc_id)?;
        let state_vector = {
            let docs = self.lock_docs();
            self.authorize_doc(owner, doc_id)?;
            docs.apply_update(doc_id, update).map_err(AppError::Crdt)?;
            let state_vector = docs.state_vector(doc_id).map_err(AppError::Crdt)?;
            let merged = docs.full_update(doc_id).map_err(AppError::Crdt)?;
            if !self.store.save_doc_owned(owner, doc_id, &merged)? {
                return Err(AppError::AccessDenied);
            }
            state_vector
        };
        self.after_doc_write(owner, doc_id);
        Ok(state_vector)
    }

    /// Whole-text replace of a document's canonical text field (N70).
    ///
    /// The browser client thinks in Markdown strings, not CRDT updates. This
    /// edits the same `yrs` replica the native sync path uses — deleting the
    /// old text and inserting the new one inside one transaction — so a browser
    /// save and a desktop save describe the same document and converge through
    /// the normal `/sync` protocol. Returns whether anything changed.
    pub fn set_doc_text_as(
        &self,
        owner: Option<&str>,
        doc_id: &str,
        text: &str,
    ) -> Result<bool, AppError> {
        self.set_doc_text_if_current(owner, doc_id, text, None)
    }

    /// Compare and replace under the same registry lock used by every writer.
    pub fn set_doc_text_if_current(
        &self,
        owner: Option<&str>,
        doc_id: &str,
        text: &str,
        expected: Option<&str>,
    ) -> Result<bool, AppError> {
        self.ensure_doc(doc_id)?;
        let mut native_update: Option<Vec<u8>> = None;
        let changed = {
            let docs = self.lock_docs();
            self.authorize_doc(owner, doc_id)?;
            let doc = docs
                .get(doc_id)
                .ok_or_else(|| AppError::Crdt(DocError::NotFound(doc_id.to_string())))?;
            let ytext = doc.get_or_insert_text(znotes_sync::doc::DEFAULT_TEXT_FIELD);
            let current = {
                let txn = doc.transact();
                ytext.get_string(&txn)
            };
            if expected.is_some_and(|base| base != current) {
                return Err(AppError::Conflict);
            }
            if current == text {
                false
            } else {
                let mut txn = doc.transact_mut();
                let len = ytext.len(&txn);
                if len > 0 {
                    ytext.remove_range(&mut txn, 0, len);
                }
                if !text.is_empty() {
                    ytext.insert(&mut txn, 0, text);
                }
                let update = txn.encode_update_v1();
                drop(txn);
                let merged = docs.full_update(doc_id).map_err(AppError::Crdt)?;
                if !self.store.save_doc_owned(owner, doc_id, &merged)? {
                    return Err(AppError::AccessDenied);
                }
                native_update = Some(update);
                true
            }
        };
        if changed {
            self.remember_doc_text(doc_id, text);
            // Native `/sync` subscribers (the desktop client) get the same
            // incremental bytes they would receive from another desktop, so a
            // browser save reaches the desktop immediately.
            if let Some(update) = native_update {
                if let Ok(frame) =
                    znotes_sync::encode(&znotes_sync::SyncMessage::update(doc_id, update))
                {
                    self.hub.publish(doc_id, frame);
                }
            }
            self.after_doc_write(owner, doc_id);
        }
        Ok(changed)
    }

    /// Current text of a document, on behalf of `owner`.
    pub fn doc_text_as(&self, owner: Option<&str>, doc_id: &str) -> Result<String, AppError> {
        self.ensure_doc(doc_id)?;
        let docs = self.lock_docs();
        self.authorize_doc(owner, doc_id)?;
        docs.text(doc_id).map_err(AppError::Crdt)
    }

    /// Post-write hooks shared by every transport: tell browser sockets and
    /// keep the account vault snapshot in step with `note-<id>` documents.
    fn after_doc_write(&self, owner: Option<&str>, doc_id: &str) {
        let _ = self.doc_events.send(DocChanged {
            doc_id: doc_id.to_string(),
        });
        // Snapshot-originated projection: the snapshot save path already
        // updated the note body and runs attachment reconciliation itself when
        // the edit touched `assets/`. Re-entering the vault (reloading and
        // reparsing the whole snapshot for every keystroke frame) would make
        // each realtime edit O(vault size).
        if crate::vault::is_projecting_docs() {
            return;
        }
        if let Some(note_id) = doc_id
            .strip_prefix("note-")
            .and_then(|raw| raw.parse::<u64>().ok())
        {
            let owner = match owner {
                Some(owner) => Some(owner.to_string()),
                None => self.store.doc_owner(doc_id).ok().flatten(),
            };
            if let Some(owner) = owner {
                if let Ok(text) = self.doc_text_as(Some(&owner), doc_id) {
                    let updated = vault::maintain_from_doc_write(self, &owner, note_id, &text);
                    if !updated {
                        if let Err(error) = crate::attachment_gc::reconcile_user_references(
                            self,
                            &owner,
                            crate::store::now_unix(),
                        ) {
                            tracing::warn!(error = %error, "reconciling attachment references failed");
                        }
                    }
                }
            }
        }
    }

    /// Apply one CRDT update without an ownership constraint (administrator and
    /// share-token paths).
    pub fn apply_update(&self, doc_id: &str, update: &[u8]) -> Result<Vec<u8>, AppError> {
        self.apply_update_as(None, doc_id, update)
    }

    /// Compute the diff a peer with `remote_state_vector` is missing plus the
    /// server's current state vector, on behalf of `owner`.
    pub fn sync_payload_as(
        &self,
        owner: Option<&str>,
        doc_id: &str,
        remote_state_vector: &[u8],
    ) -> Result<(Vec<u8>, Vec<u8>), AppError> {
        self.ensure_doc(doc_id)?;
        let docs = self.lock_docs();
        self.authorize_doc(owner, doc_id)?;
        let update = if remote_state_vector.is_empty() {
            docs.full_update(doc_id)
        } else {
            docs.missing_update(doc_id, remote_state_vector)
        }
        .map_err(AppError::Crdt)?;
        let state_vector = docs.state_vector(doc_id).map_err(AppError::Crdt)?;
        Ok((update, state_vector))
    }

    /// Unconstrained [`AppState::sync_payload_as`].
    pub fn sync_payload(
        &self,
        doc_id: &str,
        remote_state_vector: &[u8],
    ) -> Result<(Vec<u8>, Vec<u8>), AppError> {
        self.sync_payload_as(None, doc_id, remote_state_vector)
    }

    /// Full merged state of a document on behalf of `owner`.
    pub fn doc_snapshot_as(&self, owner: Option<&str>, doc_id: &str) -> Result<Vec<u8>, AppError> {
        self.ensure_doc(doc_id)?;
        let docs = self.lock_docs();
        self.authorize_doc(owner, doc_id)?;
        docs.full_update(doc_id).map_err(AppError::Crdt)
    }

    /// Unconstrained [`AppState::doc_snapshot_as`].
    pub fn doc_snapshot(&self, doc_id: &str) -> Result<Vec<u8>, AppError> {
        self.doc_snapshot_as(None, doc_id)
    }

    /// Drop a document from the in-memory replica so a deleted row can never be
    /// served from memory or resurrected by a later write. Used when a
    /// temporary share is purged.
    pub fn forget_doc(&self, doc_id: &str) {
        self.lock_docs().remove(doc_id);
        self.lock_loaded().remove(doc_id);
    }
}

/// `GET /healthz`.
async fn healthz(State(state): State<Arc<AppState>>) -> Response {
    let schema_version = state.store.schema_version().unwrap_or(-1);
    match Arc::clone(&state.store).ping_async().await {
        Ok(()) => (
            StatusCode::OK,
            Json(json!({
                "status": "ok",
                "backend": "sqlite",
                "schema_version": schema_version,
                "expected_schema_version": store::SCHEMA_VERSION,
            })),
        )
            .into_response(),
        Err(err) => {
            tracing::error!(error = %err, "health check failed");
            (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({ "status": "unavailable", "backend": "sqlite" })),
            )
                .into_response()
        }
    }
}

/// Permit the packaged desktop origin to call its user-configured server.
async fn desktop_cors(request: axum::extract::Request, next: axum::middleware::Next) -> Response {
    let origin = request.headers().get("origin").cloned().filter(|value| {
        matches!(value.to_str().unwrap_or(""), "tauri://localhost" | "http://tauri.localhost" | "https://tauri.localhost")
    });
    let preflight = request.method() == axum::http::Method::OPTIONS && origin.is_some();
    let mut response = if preflight { StatusCode::NO_CONTENT.into_response() } else { next.run(request).await };
    if let Some(origin) = origin {
        let headers = response.headers_mut();
        headers.insert("access-control-allow-origin", origin);
        headers.append("vary", axum::http::HeaderValue::from_static("Origin"));
        headers.insert("access-control-allow-methods", axum::http::HeaderValue::from_static("GET, POST, PUT, PATCH, DELETE, OPTIONS"));
        headers.insert("access-control-allow-headers", axum::http::HeaderValue::from_static("authorization, content-type"));
    }
    response
}

/// Build the application router. Public so tests can drive it without a socket.
pub fn router(state: Arc<AppState>) -> Router {
    // Start the presence TTL sweeper for the collaboration rooms; outside a
    // Tokio runtime this is a no-op.
    collab::spawn_presence_sweeper(Arc::clone(&state.collab_hub));
    // Drop stale online cursors (TTL) and announce their leave.
    presence::spawn_sweeper(Arc::clone(&state.presence));
    // Physically delete expired temporary single-note shares.
    temp_share::spawn_sweeper(Arc::clone(&state));
    // Traffic flush + system monitoring sampler for the admin dashboard.
    metrics::spawn_background(Arc::clone(&state));
    let upload_limit = axum::extract::DefaultBodyLimit::max(archive::MAX_UPLOAD_BYTES);
    let app = Router::new()
        .route("/healthz", get(healthz))
        .route("/sync", get(ws::ws_route))
        // Realtime collaboration (N32): presence/cursors on the same
        // credential rules; document updates ride the unmodified sync protocol.
        .route("/collab", get(collab::collab_route))
        .route(
            "/api/shares",
            get(share::list_shares).post(share::create_share),
        )
        .route(
            "/api/shares/{share_id}",
            get(share::get_share)
                .patch(share::update_share)
                .delete(share::revoke_share),
        )
        // Anonymous share access. A browser navigation (`Accept: text/html`)
        // receives the browser client's share page; API clients keep the raw
        // CRDT snapshot they have always received.
        .route("/api/shared/doc", get(web::shared_doc_entry))
        .route("/api/auth/register", post(auth::register))
        .route("/api/auth/login", post(auth::login))
        .route("/api/auth/refresh", post(auth::refresh))
        .route("/api/auth/logout", post(auth::logout))
        // Current account incl. role / is_admin (browser admin entry gating).
        .route("/api/auth/me", get(admin::auth_me))
        // Registration email verification code (registration mode = email_code).
        .route("/api/auth/email-code", post(admin::send_email_code))
        // First-deployment setup flow (only available while no account exists).
        .route("/api/setup/status", get(admin::setup_status))
        .route("/api/setup/complete", post(admin::setup_complete))
        .route("/api/setup/smtp/test", post(admin::setup_smtp_test))
        // Admin panel APIs (administrator bearer token required; 401/403).
        .route(
            "/api/admin/settings",
            get(admin::get_settings).put(admin::put_settings),
        )
        .route(
            "/api/admin/registration",
            get(admin::get_registration).put(admin::put_registration),
        )
        .route("/api/admin/smtp/test", post(admin::smtp_test))
        .route("/api/admin/users", get(admin::list_users))
        .route(
            "/api/admin/users/{user_id}",
            get(admin::get_user)
                .patch(admin::update_user)
                .delete(admin::delete_user),
        )
        .route(
            "/api/admin/users/{user_id}/reset-password",
            post(admin::reset_user_password),
        )
        .route(
            "/api/admin/invites",
            get(admin::list_invites).post(admin::create_invite),
        )
        .route("/api/admin/invites/{code}", delete(admin::revoke_invite))
        .route("/api/admin/attachments", get(admin::list_attachments))
        .route(
            "/api/admin/attachments/cleanup",
            post(admin::cleanup_attachments),
        )
        .route("/api/admin/overview", get(admin::overview))
        .route("/api/admin/system", get(admin::system_status))
        .route("/api/admin/activity", get(admin::list_activity))
        .route("/api/admin/maintenance", post(admin::maintenance))
        // Browser device authorization (OAuth device-flow style): the desktop
        // opens /authorize?code=… in the browser; the browser approves with
        // its account bearer token; the desktop polls for its token pair.
        .route("/api/auth/device/start", post(device_auth::start))
        .route("/api/auth/device/poll", post(device_auth::poll))
        .route("/api/auth/device/request", get(device_auth::request))
        .route("/api/auth/device/approve", post(device_auth::approve))
        .route("/api/devices", get(device::list_devices))
        .route("/api/devices/{device_id}", delete(device::revoke_device))
        // Browser client bridge (N70): one JSON command endpoint speaking the
        // generated IPC command names, anonymous share read/write and a textual
        // realtime socket. Static serving of the built client is attached below.
        // Anonymous temporary single-document shares: no account needed; the
        // one-time owner token authorises read/push/revoke of that one document.
        .route("/api/temp-shares", post(temp_share::create_temp_share))
        .route(
            "/api/temp-shares/{doc_id}",
            get(temp_share::get_temp_share)
                .put(temp_share::update_temp_share)
                .delete(temp_share::revoke_temp_share),
        )
        // Server-side AI assistant proxy (Phase 2): browser chat streams the
        // desktop-compatible `ai:event` payloads as Server-Sent Events.
        .route(
            "/api/ai/chat",
            post(ai::chat_handler)
                .layer(axum::extract::DefaultBodyLimit::max(ai::MAX_CHAT_BODY_BYTES)),
        )
        .route("/api/web/rpc/{command}", post(web::rpc))
        .route("/api/web/share", get(web::share_json))
        .route("/api/web/share/update", post(web::share_update))
        .route(
            "/api/web/share/attachment/{name}",
            get(attachments::get_share_attachment),
        )
        .route("/api/web/sync", get(web::sync_route))
        // Account-level whole-vault snapshots (plaintext JSON) and their
        // realtime socket.
        .route(
            "/api/vault",
            get(vault::get_vault).layer(upload_limit),
        )
        .route(
            "/api/vault/snapshot",
            get(vault::get_snapshot)
                .put(vault::put_snapshot)
                .layer(upload_limit),
        )
        .route(
            "/api/vault/merge",
            post(vault::merge_snapshot).layer(upload_limit),
        )
        // Account-scoped attachment bytes (pasted images/files). The upload
        // route gets its own body limit (50 MiB + a small metadata margin);
        // GET accepts the access token in a query string for media tags.
        .route(
            "/api/vault/attachments",
            get(attachments::list_attachments)
                .post(attachments::create_attachment)
                .layer(axum::extract::DefaultBodyLimit::max(
                    attachments::MAX_ATTACHMENT_BYTES + 4096,
                )),
        )
        .route(
            "/api/vault/attachments/{name}",
            get(attachments::get_attachment)
                .put(attachments::put_attachment)
                .layer(axum::extract::DefaultBodyLimit::max(
                    attachments::MAX_ATTACHMENT_BYTES + 4096,
                )),
        )
        // Note revision history, block attribution and rollback (account
        // bearer tokens only; anonymous share tokens are rejected).
        .route(
            "/api/vault/notes/{note_uid}/history",
            get(history::note_history),
        )
        .route(
            "/api/vault/notes/{note_uid}/versions/{version_id}",
            get(history::note_version),
        )
        .route(
            "/api/vault/notes/{note_uid}/rollback",
            post(history::rollback_note),
        )
        .route("/api/web/vault", get(vault::vault_ws_route))
        .route("/share", get(web::share_page))
        // Encrypted whole-vault snapshots (N69). Raw envelope bytes in, raw
        // envelope bytes out; the server never has the key.
        .route(
            "/api/archive",
            get(archive::list_snapshots)
                .post(archive::upload_snapshot)
                .layer(upload_limit),
        )
        .route(
            "/api/archive/{device_id}/{version}",
            get(archive::download_snapshot),
        )
        // One-time wrapped master-key envelopes for new devices.
        .route(
            "/api/key-envelopes",
            get(archive::fetch_key_envelope)
                .post(archive::deposit_key_envelope)
                .layer(upload_limit),
        )
        // Ownership-checked document read/write (HTTP counterpart of `/sync`).
        .route(
            "/api/documents/{doc_id}",
            get(archive::read_document)
                .put(archive::write_document)
                .layer(upload_limit),
        )
        .with_state(Arc::clone(&state))
        .layer(axum::middleware::from_fn_with_state(
            Arc::clone(&state),
            metrics::traffic_middleware,
        ))
        .layer(axum::middleware::from_fn(desktop_cors));

    // The browser client's single-page app is the last resort: any path not
    // claimed by an API route serves `index.html` so `/share?token=…` and the
    // root work on a plain browser navigation.
    match state.web_dir() {
        Some(dir) => app.fallback_service(web::static_service(dir)),
        None => app,
    }
}

/// Runtime configuration, read from the environment.
#[derive(Debug, Clone)]
pub struct Config {
    pub bind: String,
    pub database: String,
    pub admin_token: Option<String>,
    pub max_message_bytes: usize,
    /// Whether forwarded client-IP headers are trusted (set when running behind
    /// a trusted reverse proxy). Defaults to `false`.
    pub trusted_proxy: bool,
    /// Directory of the built browser client (`ZNOTES_WEB_DIR`, default
    /// `apps/web/dist` when it exists). Missing means no static serving.
    pub web_dir: Option<PathBuf>,
}

impl Config {
    /// Read `ZNOTES_*` environment variables, applying defaults.
    pub fn from_env() -> Result<Self, String> {
        let bind = std::env::var("ZNOTES_BIND").unwrap_or_else(|_| DEFAULT_BIND.to_string());
        bind.parse::<SocketAddr>()
            .map_err(|e| format!("ZNOTES_BIND must be an ip:port address ({e})"))?;
        let database = std::env::var("ZNOTES_DB").unwrap_or_else(|_| DEFAULT_DATABASE.to_string());
        let admin_token = std::env::var("ZNOTES_ADMIN_TOKEN")
            .ok()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        let max_message_bytes = match std::env::var("ZNOTES_MAX_MESSAGE_BYTES") {
            Ok(raw) => raw
                .trim()
                .parse::<usize>()
                .map_err(|e| format!("ZNOTES_MAX_MESSAGE_BYTES must be an integer ({e})"))?,
            Err(_) => DEFAULT_MAX_MESSAGE_BYTES,
        };
        let trusted_proxy = parse_bool_env("ZNOTES_TRUSTED_PROXY")?;
        let web_dir = match std::env::var("ZNOTES_WEB_DIR") {
            Ok(raw) if !raw.trim().is_empty() => Some(PathBuf::from(raw.trim())),
            _ => {
                let default = PathBuf::from("apps/web/dist");
                default.is_dir().then_some(default)
            }
        };
        Ok(Self {
            bind,
            database,
            admin_token,
            max_message_bytes: max_message_bytes.clamp(1024, MAX_MESSAGE_BYTES_LIMIT),
            trusted_proxy,
            web_dir,
        })
    }
}

/// Parse a boolean-ish environment variable: `1`/`true`/`yes`/`on` (any case)
/// enable it; `0`/`false`/`no`/`off` and an unset variable disable it. Any
/// other value is a configuration error rather than a silent default, so a typo
/// cannot leave forwarded headers trusted.
fn parse_bool_env(name: &str) -> Result<bool, String> {
    match std::env::var(name) {
        Ok(raw) => match raw.trim().to_ascii_lowercase().as_str() {
            "1" | "true" | "yes" | "on" => Ok(true),
            "0" | "false" | "no" | "off" | "" => Ok(false),
            other => Err(format!(
                "{name} must be one of true/false, 1/0, yes/no, on/off (got `{other}`)"
            )),
        },
        Err(_) => Ok(false),
    }
}

/// Initialise tracing from `RUST_LOG`, defaulting to `info`.
pub fn init_tracing() {
    let filter = tracing_subscriber::EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info"));
    let _ = tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_target(false)
        .try_init();
}

/// Resolve on Ctrl-C or SIGTERM.
pub async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut signal) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            signal.recv().await;
        } else {
            std::future::pending::<()>().await;
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
    tracing::info!("shutdown signal received");
}

/// `znotes-server --health-check`: probe the configured bind address and exit
/// non-zero on failure. Used by the container HEALTHCHECK.
pub async fn health_check_cli(config: &Config) -> ExitCode {
    let loopback = match config.bind.parse::<SocketAddr>() {
        Ok(addr) if addr.ip().is_unspecified() => {
            let ip = match addr.ip() {
                IpAddr::V4(_) => IpAddr::V4(std::net::Ipv4Addr::LOCALHOST),
                IpAddr::V6(_) => IpAddr::V6(std::net::Ipv6Addr::LOCALHOST),
            };
            SocketAddr::new(ip, addr.port())
        }
        Ok(addr) => addr,
        Err(_) => return ExitCode::from(2),
    };
    let probe = async {
        let mut stream = tokio::net::TcpStream::connect(loopback).await.ok()?;
        let request = "GET /healthz HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n";
        stream.write_all(request.as_bytes()).await.ok()?;
        let mut response = Vec::new();
        stream.read_to_end(&mut response).await.ok()?;
        let text = String::from_utf8_lossy(&response);
        Some(text.starts_with("HTTP/1.1 200") || text.starts_with("HTTP/1.0 200"))
    };
    match tokio::time::timeout(std::time::Duration::from_secs(3), probe).await {
        Ok(Some(true)) => ExitCode::SUCCESS,
        _ => ExitCode::FAILURE,
    }
}

/// Bind the configured address and serve until a shutdown signal arrives.
pub async fn serve(config: Config, state: Arc<AppState>) -> ExitCode {
    // The browser client is optional: when a build is present it is served from
    // the same origin as the API (no CORS, no second port).
    if state.web_dir().is_none() {
        state.set_web_dir(config.web_dir.clone());
    }
    // Reconcile attachment references and reap unreferenced blobs after the
    // 30-day retention window (runs once at startup, then hourly).
    attachment_gc::spawn_sweeper(Arc::clone(&state));
    let app = router(state);
    let listener = match TcpListener::bind(&config.bind).await {
        Ok(listener) => listener,
        Err(err) => {
            tracing::error!(bind = %config.bind, error = %err, "cannot bind");
            return ExitCode::FAILURE;
        }
    };
    let addr = listener
        .local_addr()
        .map(|addr| addr.to_string())
        .unwrap_or_else(|_| config.bind.clone());
    tracing::info!(
        bind = %addr,
        database = %config.database,
        "znotes-server listening"
    );

    if let Err(err) = axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown_signal())
    .await
    {
        tracing::error!(error = %err, "server error");
        return ExitCode::FAILURE;
    }
    ExitCode::SUCCESS
}

#[cfg(test)]
mod tests {
    use axum::body::Body;
    use axum::http::{Request, StatusCode};
    use http_body_util::BodyExt;
    use tower::ServiceExt;

    use super::*;
    use crate::share::mint;
    use crate::store::{now_unix, Permission};

    fn test_state() -> Arc<AppState> {
        Arc::new(AppState::new(
            Arc::new(Store::open_in_memory().unwrap()),
            Some("admin-secret".to_string()),
            8 * 1024 * 1024,
        ))
    }

    #[tokio::test]
    async fn healthz_reports_ok_and_schema_version() {
        let app = router(test_state());
        let response = app
            .oneshot(
                Request::builder()
                    .uri("/healthz")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body["status"], "ok");
        assert_eq!(body["schema_version"], crate::store::SCHEMA_VERSION);
    }

    #[tokio::test]
    async fn unknown_route_is_not_found() {
        let app = router(test_state());
        let response = app
            .oneshot(Request::builder().uri("/nope").body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
    }

    #[test]
    fn doc_ids_are_validated() {
        assert!(valid_doc_id("note-1"));
        assert!(valid_doc_id("vault:note_01.json"));
        assert!(!valid_doc_id(""));
        assert!(!valid_doc_id("with space"));
        assert!(!valid_doc_id("with/slash"));
        assert!(!valid_doc_id(&"a".repeat(129)));
    }

    #[test]
    fn persisted_document_survives_store_reopen() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("znotes.sqlite");
        let mut registry = DocRegistry::new();
        registry.create_with_client_id("note-1", 5);
        let update = registry.append_text("note-1", "persisted text").unwrap();
        let full = registry.full_update("note-1").unwrap();

        {
            let store = Arc::new(Store::open_sqlite(&path).unwrap());
            let state = Arc::new(AppState::new(Arc::clone(&store), None, 1024 * 1024));
            state.apply_update("note-1", &update).unwrap();
            let snapshot = state.doc_snapshot("note-1").unwrap();
            assert_eq!(snapshot, full);
        }

        let store = Arc::new(Store::open_sqlite(&path).unwrap());
        let state = Arc::new(AppState::new(store, None, 1024 * 1024));
        let (diff, state_vector) = state.sync_payload("note-1", &[]).unwrap();
        assert_eq!(diff, full);
        let mut replay = DocRegistry::new();
        replay.create_with_client_id("note-1", 77);
        replay.apply_update("note-1", &diff).unwrap();
        assert_eq!(replay.text("note-1").unwrap(), "persisted text");
        assert!(!state_vector.is_empty());
    }

    #[test]
    fn share_mint_rejects_bad_ttl() {
        let store = Store::open_in_memory().unwrap();
        assert!(matches!(
            mint(&store, "note-1", Permission::Read, Some(0), now_unix()),
            Err(crate::share::ShareError::InvalidTtl)
        ));
        assert!(matches!(
            mint(
                &store,
                "note-1",
                Permission::Read,
                Some(crate::share::MAX_TTL_SECS + 1),
                now_unix()
            ),
            Err(crate::share::ShareError::InvalidTtl)
        ));
    }
}
