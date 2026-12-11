//! axum WebSocket endpoint speaking the `znotes-sync` postcard protocol.
//!
//! One binary WebSocket message carries exactly one [`SyncMessage`] encoded by
//! `znotes_sync::encode` / decoded by `znotes_sync::decode`. No extra framing is
//! invented: WebSocket already delimits messages, and the `encode_frame`
//! length-prefix in `znotes-sync` is meant for byte streams.
//!
//! # Session
//!
//! ```text
//! client → Hello(doc_id, client_id, state_vector)
//! server → Update(diff the client is missing) ; Ack(server state vector)
//! client → Subscribe(doc_id)          # join the live broadcast room
//! server → Update(diff) ; Ack
//! client ↔ Update(...)                # read-only shares may only receive
//! server → Ack(new state vector)      # to the writer
//! server → Update(...)                # fan-out to the other subscribers
//! client → Ping{n} ; server → Pong{n}
//! ```
//!
//! A connection is scoped to one document. Authentication happens at the HTTP
//! upgrade: a share token grants its document and permission, the administrator
//! token grants any document with write access, and an account access token
//! (`za1.…`, from [`crate::auth`]) grants write access to the `doc` it names.
//! Precedence for a presented token is: account access token, then share token.
//! Read-only share connections
//! that attempt to send an `Update` are closed with WebSocket code 1008
//! (`policy violation`); expiry and revocation surface as 410/401 before the
//! upgrade. A share that is revoked, expires or loses write permission *after*
//! the upgrade is re-checked before every `Update`, so the open socket is closed
//! with 1008 without persisting or acknowledging the write; revoking also
//! actively closes the share's live sessions.
//!
//! The read path is held to the same rule: a share session's diff (`Hello` /
//! `Subscribe` catch-up) and every fan-out `Update` are only delivered while the
//! share row is still live. Read checks reuse an answer for at most
//! [`share::LIVENESS_TTL_SECS`] so a fan-out to many subscribers does not queue
//! on the store's single connection; expiry is re-judged against the clock on
//! every hit, revocation drops the cached answer, and the per-write check never
//! uses the cache. Revoked, expired or retargeted shares are closed with 1008
//! instead of receiving data. A lightweight sweeper closes sessions whose share
//! expiry has passed without waiting for a client frame or a broadcast.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use futures_util::stream::SplitSink;
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use tokio::sync::{broadcast, mpsc};
use znotes_sync::{decode, encode, Ack, SyncMessage, UpdateMessage};

use crate::share::{
    self, AuthFailure, CachedLiveness, Liveness, ADMIN_TOKEN_HEADER, SHARE_TOKEN_HEADER,
};
use crate::store::{Permission, ShareRecord};
use crate::{valid_doc_id, ApiError, AppState};

/// How long a freshly upgraded socket may take to send `Hello`.
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(15);
/// Broadcast buffer per document; a slow subscriber that falls further behind
/// is resynchronised with a full diff instead of buffering forever.
const BROADCAST_CAPACITY: usize = 256;

/// How often live share sessions are scanned for expiry. The scan only reads
/// in-memory deadlines; the database is not touched. Deliberately the same
/// period as [`share::LIVENESS_TTL_SECS`]: an out-of-band change to a share row
/// is noticed by reads within one sweep.
const EXPIRY_SWEEP_INTERVAL: Duration = Duration::from_secs(share::LIVENESS_TTL_SECS as u64);

/// A live session bound to a share.
struct ShareSession {
    /// Absolute Unix expiry of the share as seen at upgrade time. `None` means
    /// the share never expires. This copy is only a prompt-close hint: the
    /// per-frame revalidation against the stored row remains the hard guarantee.
    expires_at: Option<i64>,
    /// Fires once with a close reason when the share is revoked or expires.
    notify: mpsc::UnboundedSender<&'static str>,
}

/// A live socket bound to an account login session.
struct AccountSession {
    /// Absolute Unix expiry of the access token at upgrade time. Only a
    /// prompt-close hint: the per-frame revalidation against the stored token
    /// row is the hard guarantee.
    expires_at: Option<i64>,
    /// Fires once with a close reason when the session is revoked (logout /
    /// device kick) or the token expires.
    notify: mpsc::UnboundedSender<&'static str>,
}

/// Fan-out channels, one per document, shared by every live connection.
///
/// Also tracks which live sessions belong to each share so revoking a share can
/// close those sockets immediately (the per-frame revalidation in
/// [`handle_socket`] is the hard guarantee; this is the prompt path), and so a
/// periodic sweep can close sessions whose share expiry has passed.
#[derive(Default)]
pub struct Hub {
    channels: Mutex<HashMap<String, broadcast::Sender<Vec<u8>>>>,
    share_sessions: Mutex<HashMap<String, HashMap<u64, ShareSession>>>,
    /// Live sockets bound to an account login session, keyed by session id so
    /// logout / device kick can close every socket of the session at once, and
    /// so a sweep can close sockets whose access token has expired.
    account_sessions: Mutex<HashMap<String, HashMap<u64, AccountSession>>>,
    /// Read-path liveness answers, reused for at most one TTL. The write path
    /// never consults this; see [`revalidate_share`].
    share_liveness: share::LivenessCache,
    next_session_id: AtomicU64,
    /// Ordered log of the prompt-path teardown calls, test builds only. Lets a
    /// test assert that revocation invalidates the read-path cache *before* it
    /// closes the live sockets, without racing the socket close itself.
    #[cfg(test)]
    events: Mutex<Vec<&'static str>>,
}

impl Hub {
    pub fn new() -> Self {
        Self::default()
    }

    /// Cached liveness answer for `share_id`, if it was checked less than one
    /// TTL ago.
    pub fn cached_share_liveness(&self, share_id: &str, now: i64) -> Option<CachedLiveness> {
        self.share_liveness.get(share_id, now)
    }

    /// Remember the row fields returned by a read-path lookup.
    pub fn remember_share_liveness(&self, share_id: &str, record: &ShareRecord, checked_at: i64) {
        self.share_liveness.insert(
            share_id,
            CachedLiveness {
                doc_id: record.doc_id.clone(),
                permission: record.permission,
                revoked: record.revoked,
                expires_at: record.expires_at,
                checked_at,
            },
        );
    }

    /// Drop any cached answer for `share_id`; the next read re-checks the
    /// store. Called by revocation so a revoked share closes immediately.
    pub fn invalidate_share_liveness(&self, share_id: &str) {
        #[cfg(test)]
        self.record_event("invalidate");
        self.share_liveness.invalidate(share_id);
    }

    /// Test access to the cache without a freshness cut-off.
    #[cfg(test)]
    pub fn raw_share_liveness(&self, share_id: &str) -> Option<CachedLiveness> {
        self.share_liveness.raw(share_id)
    }

    /// Append one prompt-path event to the ordered test log.
    #[cfg(test)]
    fn record_event(&self, name: &'static str) {
        self.events
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .push(name);
    }

    /// Ordered prompt-path events observed so far (tests only).
    #[cfg(test)]
    pub fn event_log(&self) -> Vec<&'static str> {
        self.events
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    /// Subscribe to a document's update stream, creating the channel lazily.
    pub fn subscribe(&self, doc_id: &str) -> broadcast::Receiver<Vec<u8>> {
        let mut channels = self
            .channels
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        channels
            .entry(doc_id.to_string())
            .or_insert_with(|| broadcast::channel(BROADCAST_CAPACITY).0)
            .subscribe()
    }

    /// Publish one encoded `Update` frame to every current subscriber.
    pub fn publish(&self, doc_id: &str, payload: Vec<u8>) {
        let channels = self
            .channels
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(sender) = channels.get(doc_id) {
            // `send` only fails when there are no receivers; that is fine.
            let _ = sender.send(payload);
        }
    }

    /// Register a live session for `share_id`. The receiver fires with a reason
    /// once if the share is revoked while the socket is open, or when the
    /// periodic sweep notices that `expires_at` has passed.
    pub fn register_share_session(
        &self,
        share_id: &str,
        expires_at: Option<i64>,
    ) -> (u64, mpsc::UnboundedReceiver<&'static str>) {
        let session_id = self.next_session_id.fetch_add(1, Ordering::Relaxed);
        let (sender, receiver) = mpsc::unbounded_channel();
        self.share_sessions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .entry(share_id.to_string())
            .or_default()
            .insert(
                session_id,
                ShareSession {
                    expires_at,
                    notify: sender,
                },
            );
        (session_id, receiver)
    }

    /// Drop a session registration once the socket is gone.
    pub fn unregister_share_session(&self, share_id: &str, session_id: u64) {
        let mut sessions = self
            .share_sessions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(shares) = sessions.get_mut(share_id) {
            shares.remove(&session_id);
            if shares.is_empty() {
                sessions.remove(share_id);
            }
        }
    }

    /// Notify every live session of `share_id` that the share is gone.
    pub fn close_share_sessions(&self, share_id: &str) {
        #[cfg(test)]
        self.record_event("close");
        let sessions = self
            .share_sessions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(share_id);
        if let Some(sessions) = sessions {
            for (_, session) in sessions {
                let _ = session.notify.send("share revoked");
            }
        }
    }

    /// Close every live session whose share expiry is at or before `now`.
    ///
    /// Only in-memory deadlines are compared, so this is cheap enough to run
    /// every second. Sessions whose share was minted without a TTL are left
    /// alone; they are still covered by the per-frame revalidation.
    pub fn expire_share_sessions(&self, now: i64) {
        let expired = {
            let mut sessions = self
                .share_sessions
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let mut expired = Vec::new();
            sessions.retain(|share_id, live| {
                live.retain(|_, session| {
                    let dead = session.expires_at.is_some_and(|at| now >= at);
                    if dead {
                        expired.push((share_id.clone(), session.notify.clone()));
                    }
                    !dead
                });
                !live.is_empty()
            });
            expired
        };
        for (share_id, notify) in expired {
            tracing::info!(share_id = %share_id, "share expired; closing live session");
            let _ = notify.send("share expired");
        }
    }

    /// Register a live socket for an account login session. The receiver fires
    /// once when the session is revoked (logout / device kick) or the access
    /// token expires.
    pub fn register_account_session(
        &self,
        session_id: &str,
        expires_at: Option<i64>,
    ) -> (u64, mpsc::UnboundedReceiver<&'static str>) {
        let socket_id = self.next_session_id.fetch_add(1, Ordering::Relaxed);
        let (sender, receiver) = mpsc::unbounded_channel();
        self.account_sessions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .entry(session_id.to_string())
            .or_default()
            .insert(
                socket_id,
                AccountSession {
                    expires_at,
                    notify: sender,
                },
            );
        (socket_id, receiver)
    }

    /// Drop an account socket registration once the socket is gone.
    pub fn unregister_account_session(&self, session_id: &str, socket_id: u64) {
        let mut sessions = self
            .account_sessions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(live) = sessions.get_mut(session_id) {
            live.remove(&socket_id);
            if live.is_empty() {
                sessions.remove(session_id);
            }
        }
    }

    /// Notify every live socket bound to `session_id` that the session is gone.
    /// Called by logout and by device revocation, mirroring
    /// [`Hub::close_share_sessions`].
    pub fn close_account_session(&self, session_id: &str) {
        #[cfg(test)]
        self.record_event("close-account");
        let sessions = self
            .account_sessions
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .remove(session_id);
        if let Some(sessions) = sessions {
            for (_, session) in sessions {
                let _ = session.notify.send("session revoked");
            }
        }
    }

    /// Close every account socket whose access token expired at or before
    /// `now`. Compares only in-memory deadlines, so it is cheap to run from the
    /// same sweep as share expiry; the per-frame revalidation remains the hard
    /// guarantee.
    pub fn expire_account_sessions(&self, now: i64) {
        let expired = {
            let mut sessions = self
                .account_sessions
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let mut expired = Vec::new();
            sessions.retain(|session_id, live| {
                live.retain(|_, session| {
                    let dead = session.expires_at.is_some_and(|at| now >= at);
                    if dead {
                        expired.push((session_id.clone(), session.notify.clone()));
                    }
                    !dead
                });
                !live.is_empty()
            });
            expired
        };
        for (session_id, notify) in expired {
            tracing::info!(session_id = %session_id, "access token expired; closing live session");
            let _ = notify.send("token expired");
        }
    }
}

#[derive(Debug, Deserialize)]
pub struct WsQuery {
    /// Document to open for administrator connections (share tokens carry it).
    pub doc: Option<String>,
    /// Share token; alternatively supplied via `X-Share-Token`/`Authorization`.
    pub token: Option<String>,
}

/// Periodically close live share sessions whose TTL has lapsed.
///
/// The sweep compares in-memory deadlines only (no database access), so it is
/// cheap to run every [`EXPIRY_SWEEP_INTERVAL`]. It is a prompt-close path, not
/// the security boundary: reads and writes still revalidate against the stored
/// share row. Started once from `main`; outside a Tokio runtime there is nothing
/// to schedule, so it is skipped.
pub fn spawn_expiry_sweeper(hub: Arc<Hub>) {
    if tokio::runtime::Handle::try_current().is_err() {
        return;
    }
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(EXPIRY_SWEEP_INTERVAL);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            ticker.tick().await;
            let now = crate::store::now_unix();
            hub.expire_share_sessions(now);
            hub.expire_account_sessions(now);
        }
    });
}

/// A connection's validated access scope.
struct Access {
    doc_id: String,
    /// `None` for administrator and account connections; share sessions keep the
    /// public id so every read and write can re-check the stored share row.
    share_id: Option<String>,
    /// Set for account connections: the access token to re-check on every frame
    /// and the session to close on logout / device kick.
    account: Option<AccountAuth>,
    /// Expiry recorded when the share was resolved at upgrade time. Drives the
    /// prompt close on natural expiry; the per-frame check is authoritative.
    expires_at: Option<i64>,
    /// Permission granted at upgrade. A later downgrade invalidates the session
    /// for the read path too, not just for writes.
    permission: Permission,
}

/// Account binding carried by a live socket.
#[derive(Debug, Clone)]
struct AccountAuth {
    /// SHA-256 hash of the access token the socket was opened with.
    token_hash: String,
    /// Login session the token belongs to.
    session_id: String,
    /// Account the session belongs to. Every document read/write re-checks that
    /// this account owns the document, so a cross-user socket cannot read or
    /// write another account's notes.
    user_id: String,
    /// Access-token expiry captured at upgrade (prompt-close hint for the sweep).
    expires_at: Option<i64>,
}

/// `GET /sync` — WebSocket upgrade with share-token or admin authentication.
pub async fn ws_route(
    State(state): State<Arc<AppState>>,
    Query(query): Query<WsQuery>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    let presented_token = query
        .token
        .as_deref()
        .filter(|value| !value.is_empty())
        .or_else(|| {
            headers
                .get(SHARE_TOKEN_HEADER)
                .and_then(|value| value.to_str().ok())
                .map(str::trim)
                .filter(|value| !value.is_empty())
        })
        .or_else(|| {
            headers
                .get(axum::http::header::AUTHORIZATION)
                .and_then(|value| value.to_str().ok())
                .and_then(|value| value.strip_prefix("Bearer "))
                .map(str::trim)
                .filter(|value| !value.is_empty())
        });

    // Precedence for a presented token (query `token`, `X-Share-Token`, then
    // `Authorization: Bearer`): an account access token (prefix `za1`) is
    // validated as an account session; any other presented token is treated as
    // a share token exactly as before. The administrator credential is only
    // consulted when no token was presented at all. Bad or expired account
    // tokens fail with 401 `invalid_token` / `session_revoked`; the document id
    // is still required (`invalid_doc_id`, 400).
    if let Some(raw_token) = presented_token.filter(|token| crate::auth::is_access_token(token)) {
        let scope = match crate::auth::authenticate_ws_token(&state, raw_token, query.doc.as_deref())
        {
            Ok(scope) => scope,
            Err(err) => return err.into_response(),
        };
        // Resolve the account behind the session and enforce document ownership
        // at upgrade time: another user's document is answered as `404`, exactly
        // like a document that does not exist.
        let session = match state.store.get_session(&scope.session_id) {
            Ok(Some(session)) => session,
            Ok(None) => {
                return ApiError::new(
                    StatusCode::UNAUTHORIZED,
                    "session_revoked",
                    "the session has been revoked",
                )
                .into_response();
            }
            Err(err) => return ApiError::from(err).into_response(),
        };
        let user_id = session.user_id;
        if let Err(err) = state.authorize_doc(Some(&user_id), &scope.doc_id) {
            return err.into_response();
        }
        let crate::auth::WsAccountScope {
            doc_id,
            session_id,
            token_hash,
            token_expires_at,
        } = scope;
        let max_message_bytes = state.max_message_bytes;
        return ws
            .max_message_size(max_message_bytes)
            .max_frame_size(max_message_bytes)
            .on_upgrade(move |socket| {
                handle_socket(
                    socket,
                    state,
                    Access {
                        doc_id,
                        share_id: None,
                        account: Some(AccountAuth {
                            token_hash,
                            session_id,
                            user_id,
                            expires_at: Some(token_expires_at),
                        }),
                        expires_at: None,
                        permission: Permission::Write,
                    },
                )
            });
    }

    let access = if let Some(raw_token) = presented_token {
        let store = Arc::clone(&state.store);
        let raw = raw_token.to_string();
        let resolved = tokio::task::spawn_blocking(move || {
            share::resolve(&store, &raw, crate::store::now_unix())
        })
        .await;
        let record = match resolved {
            Ok(Ok(record)) => record,
            Ok(Err(failure)) => return failure.into_response(),
            Err(err) => {
                tracing::error!(error = %err, "share lookup task failed");
                return ApiError::internal("share lookup failed").into_response();
            }
        };
        if let Some(requested) = query.doc.as_deref() {
            if requested != record.doc_id {
                return ApiError::new(
                    StatusCode::FORBIDDEN,
                    "doc_mismatch",
                    "the share token does not grant access to this document",
                )
                .into_response();
            }
        }
        Access {
            doc_id: record.doc_id,
            share_id: Some(record.share_id),
            account: None,
            expires_at: record.expires_at,
            permission: record.permission,
        }
    } else {
        // No share token: fall back to the administrator credential.
        let authorized = match state.admin.as_ref() {
            Some(admin) => headers
                .get(ADMIN_TOKEN_HEADER)
                .and_then(|value| value.to_str().ok())
                .or_else(|| {
                    headers
                        .get(axum::http::header::AUTHORIZATION)
                        .and_then(|value| value.to_str().ok())
                        .and_then(|value| value.strip_prefix("Bearer "))
                        .map(str::trim)
                })
                .map(|presented| !presented.is_empty() && admin.verify(presented))
                .unwrap_or(false),
            None => false,
        };
        if !authorized {
            return AuthFailure::MissingToken.into_response();
        }
        let Some(doc_id) = query.doc.as_deref().filter(|value| valid_doc_id(value)) else {
            return ApiError::bad_request(
                "invalid_doc_id",
                "query parameter `doc` is required for administrator connections",
            )
            .into_response();
        };
        Access {
            doc_id: doc_id.to_string(),
            share_id: None,
            account: None,
            expires_at: None,
            permission: Permission::Write,
        }
    };

    if !valid_doc_id(&access.doc_id) {
        return ApiError::bad_request("invalid_doc_id", "the document id is not acceptable")
            .into_response();
    }

    let max_message_bytes = state.max_message_bytes;
    ws.max_message_size(max_message_bytes)
        .max_frame_size(max_message_bytes)
        .on_upgrade(move |socket| handle_socket(socket, state, access))
}

async fn send_message(
    sink: &mut SplitSink<WebSocket, Message>,
    message: &SyncMessage,
) -> Result<(), ()> {
    let bytes = encode(message).map_err(|_| ())?;
    sink.send(Message::Binary(bytes.into())).await.map_err(|_| ())
}

async fn close_with(sink: &mut SplitSink<WebSocket, Message>, code: u16, reason: &'static str) {
    let _ = sink
        .send(Message::Close(Some(CloseFrame {
            code,
            reason: reason.into(),
        })))
        .await;
}

/// Send the diff the client is missing, followed by the server state vector.
async fn send_catch_up(
    sink: &mut SplitSink<WebSocket, Message>,
    state: &Arc<AppState>,
    owner: Option<&str>,
    doc_id: &str,
    remote_state_vector: &[u8],
) -> Result<(), ()> {
    let app = Arc::clone(state);
    let owner = owner.map(str::to_string);
    let doc = doc_id.to_string();
    let vector = remote_state_vector.to_vec();
    let result =
        tokio::task::spawn_blocking(move || app.sync_payload_as(owner.as_deref(), &doc, &vector))
            .await
            .map_err(|_| ())?
            .map_err(|err| {
                tracing::error!(error = %err, doc_id = %doc_id, "sync payload failed");
            })?;
    let (update, server_state_vector) = result;
    send_message(
        sink,
        &SyncMessage::Update(UpdateMessage::new(doc_id, update)),
    )
    .await?;
    send_message(
        sink,
        &SyncMessage::Ack(Ack::new(doc_id, server_state_vector)),
    )
    .await
}

/// Outcome of re-checking the share behind a live session.
enum LiveShare {
    /// The share is still valid; carries its *current* permission.
    Granted(Permission),
    /// The share is gone (revoked, expired, unknown or belongs to another doc).
    Rejected(&'static str),
    /// The store could not be reached; do not treat that as a policy decision.
    Unavailable,
}

/// Outcome of re-checking the account session behind a live socket.
enum LiveAccount {
    /// The token and its session are still valid.
    Granted,
    /// The session was revoked or the token expired; carries a close reason.
    Rejected(&'static str),
    /// The store could not be reached; not a policy decision.
    Unavailable,
}

/// Re-read the access token of an account socket straight from the store and
/// re-check that the account still owns the document.
///
/// This is the hard path used before every read delivery and every `Update`:
/// logout, device kick and natural token expiry must all tear down an
/// already-established socket, not only reject new upgrades. Ownership is
/// checked in the same blocking task so a document claimed by another account
/// after the upgrade cannot be read or written.
async fn revalidate_account(
    state: &Arc<AppState>,
    account: &AccountAuth,
    doc_id: &str,
) -> LiveAccount {
    let store = Arc::clone(&state.store);
    let hash = account.token_hash.clone();
    let user_id = account.user_id.clone();
    let doc = doc_id.to_string();
    let checked = tokio::task::spawn_blocking(
        move || -> Result<(crate::auth::LiveTokenCheck, bool), crate::store::StoreError> {
            let live = crate::auth::check_live_token(&store, &hash, crate::store::now_unix())?;
            if live != crate::auth::LiveTokenCheck::Active {
                return Ok((live, true));
            }
            let owned = match store.doc_owner(&doc)? {
                Some(owner) => owner == user_id,
                None => true,
            };
            Ok((live, owned))
        },
    )
    .await;
    match checked {
        Ok(Ok((crate::auth::LiveTokenCheck::Active, true))) => LiveAccount::Granted,
        Ok(Ok((crate::auth::LiveTokenCheck::Active, false))) => {
            tracing::warn!(
                session_id = %account.session_id,
                doc_id = %doc_id,
                reason = "document_forbidden",
                "account no longer owns the live document"
            );
            LiveAccount::Rejected("document forbidden")
        }
        Ok(Ok((crate::auth::LiveTokenCheck::Revoked, _))) => {
            tracing::warn!(
                session_id = %account.session_id,
                reason = "session_revoked",
                "account session is no longer valid for a live socket"
            );
            LiveAccount::Rejected("session revoked")
        }
        Ok(Ok((crate::auth::LiveTokenCheck::Expired, _))) => {
            tracing::warn!(
                session_id = %account.session_id,
                reason = "token_expired",
                "account access token expired for a live socket"
            );
            LiveAccount::Rejected("token expired")
        }
        Ok(Ok((crate::auth::LiveTokenCheck::Unknown, _))) => {
            LiveAccount::Rejected("session revoked")
        }
        Ok(Err(err)) => {
            tracing::error!(error = %err, "account revalidation failed");
            LiveAccount::Unavailable
        }
        Err(err) => {
            tracing::error!(error = %err, "account revalidation task failed");
            LiveAccount::Unavailable
        }
    }
}

/// Re-read the share (or account session) behind a live connection, straight
/// from the store.
///
/// This is the hard path used before every `Update` is applied: it never
/// consults [`Hub::cached_share_liveness`], so a cached answer can never widen
/// the permission a write is checked against. Read deliveries use
/// [`revalidate_share_cached`]. Account sockets are re-checked through
/// [`revalidate_account`] instead of a share row.
async fn revalidate_share(
    state: &Arc<AppState>,
    share_id: Option<&str>,
    account: Option<&AccountAuth>,
    doc_id: &str,
) -> LiveShare {
    if let Some(account) = account {
        return match revalidate_account(state, account, doc_id).await {
            LiveAccount::Granted => LiveShare::Granted(Permission::Write),
            LiveAccount::Rejected(reason) => LiveShare::Rejected(reason),
            LiveAccount::Unavailable => LiveShare::Unavailable,
        };
    }
    let Some(share_id) = share_id else {
        return LiveShare::Granted(Permission::Write);
    };
    let store = Arc::clone(&state.store);
    let id = share_id.to_string();
    let doc = doc_id.to_string();
    let checked = tokio::task::spawn_blocking(move || {
        share::check_live(&store, &id, &doc, crate::store::now_unix())
    })
    .await;
    match checked {
        Ok(Ok(permission)) => LiveShare::Granted(permission),
        Ok(Err(failure)) => {
            tracing::warn!(
                share_id = %share_id,
                doc_id = %doc_id,
                reason = failure.code(),
                "share is no longer valid for a live session"
            );
            LiveShare::Rejected(failure.message())
        }
        Err(err) => {
            tracing::error!(error = %err, "share revalidation task failed");
            LiveShare::Unavailable
        }
    }
}

/// Re-read the share behind a session for a *read* delivery, reusing a cached
/// answer for at most one TTL.
///
/// A hit needs no blocking task and no store lock, which is what keeps a
/// fan-out to many subscribers from queueing behind the writer that produced
/// the frame. Expiry is re-judged against the clock on every hit, and
/// revocation drops the entry, so the answer is never more than one second
/// behind changes this process did not make itself.
async fn revalidate_share_cached(
    state: &Arc<AppState>,
    share_id: Option<&str>,
    doc_id: &str,
) -> LiveShare {
    let Some(share_id) = share_id else {
        return LiveShare::Granted(Permission::Write);
    };
    let now = crate::store::now_unix();
    if let Some(entry) = state.hub.cached_share_liveness(share_id, now) {
        if entry.doc_id == doc_id {
            return match entry.verdict(now) {
                Liveness::Valid(permission) => LiveShare::Granted(permission),
                Liveness::Revoked => LiveShare::Rejected(AuthFailure::Revoked.message()),
                Liveness::Expired => LiveShare::Rejected(AuthFailure::Expired.message()),
            };
        }
    }

    let store = Arc::clone(&state.store);
    let id = share_id.to_string();
    let doc = doc_id.to_string();
    let checked =
        tokio::task::spawn_blocking(move || share::load_live_row(&store, &id, &doc)).await;
    match checked {
        Ok(Ok(record)) => {
            let now = crate::store::now_unix();
            state.hub.remember_share_liveness(share_id, &record, now);
            match share::liveness(record.permission, record.revoked, record.expires_at, now) {
                Liveness::Valid(permission) => LiveShare::Granted(permission),
                Liveness::Revoked => {
                    tracing::warn!(
                        share_id = %share_id,
                        doc_id = %doc_id,
                        reason = "share_revoked",
                        "share is no longer valid for a live session"
                    );
                    LiveShare::Rejected(AuthFailure::Revoked.message())
                }
                Liveness::Expired => {
                    tracing::warn!(
                        share_id = %share_id,
                        doc_id = %doc_id,
                        reason = "share_expired",
                        "share is no longer valid for a live session"
                    );
                    LiveShare::Rejected(AuthFailure::Expired.message())
                }
            }
        }
        Ok(Err(failure)) => {
            tracing::warn!(
                share_id = %share_id,
                doc_id = %doc_id,
                reason = failure.code(),
                "share is no longer valid for a live session"
            );
            LiveShare::Rejected(failure.message())
        }
        Err(err) => {
            tracing::error!(error = %err, "share revalidation task failed");
            LiveShare::Unavailable
        }
    }
}

/// Wait for a close notification for this session. Sessions that are not
/// backed by a share (administrator connections) never resolve.
async fn wait_for_close(
    receiver: &mut Option<mpsc::UnboundedReceiver<&'static str>>,
) -> &'static str {
    match receiver {
        Some(receiver) => receiver.recv().await.unwrap_or("share revoked"),
        None => std::future::pending::<&'static str>().await,
    }
}

/// Whether `current` still covers the scope the session was opened with.
/// Permissions only ever narrow, so a write session whose share became
/// read-only has lost its scope; a read session is covered by both.
fn still_covers(current: Permission, granted: Permission) -> bool {
    match granted {
        Permission::Read => true,
        Permission::Write => current.can_write(),
    }
}

/// Gate a read-side delivery (catch-up diff or fan-out frame) on the share or
/// account session still being live. Administrator sessions always pass. On
/// rejection the caller closes with 1008 (or 1011 when the store is unreachable)
/// and sends no document data.
async fn check_read_access(
    state: &Arc<AppState>,
    share_id: Option<&str>,
    account: Option<&AccountAuth>,
    doc_id: &str,
    granted: Permission,
) -> Result<(), (u16, &'static str)> {
    if let Some(account) = account {
        return match revalidate_account(state, account, doc_id).await {
            LiveAccount::Granted => Ok(()),
            LiveAccount::Rejected(reason) => Err((1008, reason)),
            LiveAccount::Unavailable => Err((1011, "session validation unavailable")),
        };
    }
    match revalidate_share_cached(state, share_id, doc_id).await {
        LiveShare::Granted(permission) if still_covers(permission, granted) => Ok(()),
        LiveShare::Granted(_) => Err((1008, "share permission changed")),
        LiveShare::Rejected(reason) => Err((1008, reason)),
        LiveShare::Unavailable => Err((1011, "share validation unavailable")),
    }
}

async fn handle_socket(socket: WebSocket, state: Arc<AppState>, access: Access) {
    let Access {
        doc_id,
        share_id,
        account,
        expires_at,
        permission,
    } = access;
    // Account sockets are constrained by document ownership on every read and
    // write; administrator and share-token sockets are not (their own
    // credential is the authorisation).
    let owner = account.as_ref().map(|auth| auth.user_id.clone());
    let (mut sink, mut stream) = socket.split();
    // Subscribe before the first diff so no broadcast slips between the
    // snapshot and joining the room.
    let mut updates = state.hub.subscribe(&doc_id);

    let first = tokio::time::timeout(HANDSHAKE_TIMEOUT, stream.next()).await;
    let hello = match first {
        Ok(Some(Ok(Message::Binary(bytes)))) => match decode(&bytes) {
            Ok(SyncMessage::Hello(hello)) => hello,
            Ok(_) => {
                close_with(&mut sink, 1008, "hello required before other messages").await;
                return;
            }
            Err(_) => {
                close_with(&mut sink, 1002, "invalid postcard frame").await;
                return;
            }
        },
        Ok(Some(Ok(Message::Close(_)))) | Ok(None) | Ok(Some(Err(_))) => return,
        Ok(Some(Ok(_))) => {
            close_with(&mut sink, 1003, "binary frames only").await;
            return;
        }
        Err(_) => {
            close_with(&mut sink, 1008, "hello timeout").await;
            return;
        }
    };

    if !hello.is_compatible() {
        close_with(&mut sink, 1002, "unsupported protocol version").await;
        return;
    }
    if hello.doc_id != doc_id {
        close_with(&mut sink, 1008, "document mismatch").await;
        return;
    }

    // Register before the first diff so revocation, a device kick and token
    // expiry can close this socket from that point on. Correctness does not
    // depend on the prompt paths: every read and write revalidates the share row
    // or the account token as well.
    let mut share_registration = None;
    let mut account_registration = None;
    let mut close_rx = None;
    if let Some(id) = share_id.as_deref() {
        let (socket_id, receiver) = state.hub.register_share_session(id, expires_at);
        share_registration = Some((id.to_string(), socket_id));
        close_rx = Some(receiver);
    } else if let Some(auth) = account.as_ref() {
        let (socket_id, receiver) =
            state.hub.register_account_session(&auth.session_id, auth.expires_at);
        account_registration = Some((auth.session_id.clone(), socket_id));
        close_rx = Some(receiver);
    }

    // The first diff is a read: a share/account that lapsed between the upgrade
    // and the Hello must not receive it.
    if let Err((code, reason)) =
        check_read_access(&state, share_id.as_deref(), account.as_ref(), &doc_id, permission).await
    {
        close_with(&mut sink, code, reason).await;
        if let Some((share_id, socket_id)) = share_registration {
            state.hub.unregister_share_session(&share_id, socket_id);
        }
        if let Some((session_id, socket_id)) = account_registration {
            state.hub.unregister_account_session(&session_id, socket_id);
        }
        return;
    }
    if send_catch_up(&mut sink, &state, owner.as_deref(), &doc_id, &hello.state_vector)
        .await
        .is_err()
    {
        if let Some((share_id, socket_id)) = share_registration {
            state.hub.unregister_share_session(&share_id, socket_id);
        }
        if let Some((session_id, socket_id)) = account_registration {
            state.hub.unregister_account_session(&session_id, socket_id);
        }
        return;
    }
    tracing::debug!(doc_id = %doc_id, client_id = hello.client_id, "sync session started");

    loop {
        tokio::select! {
            // The share backing this session was revoked or expired.
            reason = wait_for_close(&mut close_rx) => {
                tracing::info!(doc_id = %doc_id, reason, "closing live session");
                close_with(&mut sink, 1008, reason).await;
                break;
            }
            // Live updates from other writers.
            fanout = updates.recv() => {
                match fanout {
                    Ok(payload) => {
                        // A read is delivered only while the share behind the
                        // session is still live.
                        if let Err((code, reason)) = check_read_access(&state, share_id.as_deref(), account.as_ref(), &doc_id, permission).await {
                            tracing::warn!(doc_id = %doc_id, reason, "fan-out rejected: share no longer valid");
                            close_with(&mut sink, code, reason).await;
                            break;
                        }
                        if sink.send(Message::Binary(payload.into())).await.is_err() {
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(skipped)) => {
                        tracing::warn!(doc_id = %doc_id, skipped, "subscriber lagged; resyncing");
                        if let Err((code, reason)) = check_read_access(&state, share_id.as_deref(), account.as_ref(), &doc_id, permission).await {
                            close_with(&mut sink, code, reason).await;
                            break;
                        }
                        let app = Arc::clone(&state);
                        let resync_owner = owner.clone();
                        let doc = doc_id.clone();
                        let full = tokio::task::spawn_blocking(move || {
                            app.sync_payload_as(resync_owner.as_deref(), &doc, &[])
                        })
                        .await;
                        match full {
                            Ok(Ok((update, _))) => {
                                let message = SyncMessage::Update(UpdateMessage::new(&doc_id, update));
                                if send_message(&mut sink, &message).await.is_err() {
                                    break;
                                }
                            }
                            _ => break,
                        }
                    }
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
            // Frames from this client.
            incoming = stream.next() => {
                let Some(frame) = incoming else { break };
                let Ok(message) = frame else { break };
                match message {
                    Message::Binary(bytes) => {
                        let decoded = match decode(&bytes) {
                            Ok(decoded) => decoded,
                            Err(_) => {
                                close_with(&mut sink, 1002, "invalid postcard frame").await;
                                break;
                            }
                        };
                        match decoded {
                            SyncMessage::Hello(hello) => {
                                if !hello.is_compatible() {
                                    close_with(&mut sink, 1002, "unsupported protocol version").await;
                                    break;
                                }
                                if hello.doc_id != doc_id {
                                    close_with(&mut sink, 1008, "document mismatch").await;
                                    break;
                                }
                                if let Err((code, reason)) =
                                    check_read_access(&state, share_id.as_deref(), account.as_ref(), &doc_id, permission).await
                                {
                                    close_with(&mut sink, code, reason).await;
                                    break;
                                }
                                if send_catch_up(&mut sink, &state, owner.as_deref(), &doc_id, &hello.state_vector).await.is_err() {
                                    break;
                                }
                            }
                            SyncMessage::Subscribe(subscribe) => {
                                if subscribe.doc_id != doc_id {
                                    close_with(&mut sink, 1008, "document mismatch").await;
                                    break;
                                }
                                if let Err((code, reason)) =
                                    check_read_access(&state, share_id.as_deref(), account.as_ref(), &doc_id, permission).await
                                {
                                    close_with(&mut sink, code, reason).await;
                                    break;
                                }
                                if send_catch_up(&mut sink, &state, owner.as_deref(), &doc_id, &[]).await.is_err() {
                                    break;
                                }
                            }
                            SyncMessage::Update(update) => {
                                if update.doc_id != doc_id {
                                    close_with(&mut sink, 1008, "document mismatch").await;
                                    break;
                                }
                                // Re-read the share before every write: revocation,
                                // expiry and permission downgrades must apply to
                                // sessions opened earlier. Nothing is persisted and
                                // no Ack is sent when the share is stale.
                                match revalidate_share(&state, share_id.as_deref(), account.as_ref(), &doc_id).await {
                                    LiveShare::Granted(permission) if permission.can_write() => {}
                                    LiveShare::Granted(_) => {
                                        tracing::warn!(doc_id = %doc_id, "read-only share attempted a write");
                                        close_with(&mut sink, 1008, "read-only share").await;
                                        break;
                                    }
                                    LiveShare::Rejected(reason) => {
                                        tracing::warn!(doc_id = %doc_id, reason, "write rejected: share no longer valid");
                                        close_with(&mut sink, 1008, reason).await;
                                        break;
                                    }
                                    LiveShare::Unavailable => {
                                        close_with(&mut sink, 1011, "share validation unavailable").await;
                                        break;
                                    }
                                }
                                let app = Arc::clone(&state);
                                let doc = doc_id.clone();
                                let write_owner = owner.clone();
                                let payload = update.update.clone();
                                let applied = tokio::task::spawn_blocking(move || {
                                    app.apply_update_as(write_owner.as_deref(), &doc, &payload)
                                })
                                .await;
                                match applied {
                                    Ok(Ok(state_vector)) => {
                                        let ack = SyncMessage::Ack(Ack::new(&doc_id, state_vector));
                                        if send_message(&mut sink, &ack).await.is_err() {
                                            break;
                                        }
                                        // Fan out the exact bytes the writer sent.
                                        if let Ok(frame) = encode(&SyncMessage::Update(update)) {
                                            state.hub.publish(&doc_id, frame);
                                        }
                                    }
                                    Ok(Err(err)) => {
                                        tracing::error!(error = %err, doc_id = %doc_id, "applying update failed");
                                        close_with(&mut sink, 1011, "update could not be persisted").await;
                                        break;
                                    }
                                    Err(err) => {
                                        tracing::error!(error = %err, doc_id = %doc_id, "update task failed");
                                        close_with(&mut sink, 1011, "update task failed").await;
                                        break;
                                    }
                                }
                            }
                            SyncMessage::Ping { nonce } => {
                                if send_message(&mut sink, &SyncMessage::Pong { nonce }).await.is_err() {
                                    break;
                                }
                            }
                            // Ack/Pong from the client are informational.
                            SyncMessage::Ack(_) | SyncMessage::Pong { .. } => {}
                        }
                    }
                    Message::Text(_) => {
                        close_with(&mut sink, 1003, "binary frames only").await;
                        break;
                    }
                    Message::Ping(payload) => {
                        if sink.send(Message::Pong(payload)).await.is_err() {
                            break;
                        }
                    }
                    Message::Pong(_) => {}
                    Message::Close(_) => break,
                }
            }
        }
    }
    if let Some((share_id, socket_id)) = share_registration {
        state.hub.unregister_share_session(&share_id, socket_id);
    }
    if let Some((session_id, socket_id)) = account_registration {
        state.hub.unregister_account_session(&session_id, socket_id);
    }
    let _ = sink.close().await;
    tracing::debug!(doc_id = %doc_id, "sync session ended");
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::{SinkExt, StreamExt};
    use tokio::net::TcpListener;
    use tokio_tungstenite::tungstenite::Message as ClientMessage;
    use znotes_sync::{DocRegistry, SyncMessage};

    use crate::share::mint;
    use crate::store::{now_unix, Permission, Store};

    async fn spawn_server() -> (String, Arc<Store>, Arc<AppState>) {
        let store = Arc::new(Store::open_in_memory().unwrap());
        let state = Arc::new(AppState::new(
            Arc::clone(&store),
            Some("admin-secret".to_string()),
            8 * 1024 * 1024,
        ));
        let app = crate::router(Arc::clone(&state));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        (format!("ws://{addr}"), store, state)
    }

    async fn connect(
        base: &str,
        token: &str,
    ) -> tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>
    {
        let url = format!("{base}/sync?token={token}");
        let (socket, _response) = tokio_tungstenite::connect_async(url).await.unwrap();
        socket
    }

    fn client_update(doc_id: &str, text: &str) -> (Vec<u8>, Vec<u8>) {
        let mut registry = DocRegistry::new();
        registry.create_with_client_id(doc_id, 21);
        let update = registry.append_text(doc_id, text).unwrap();
        let state_vector = registry.state_vector(doc_id).unwrap();
        (update, state_vector)
    }

    async fn send_sync(
        socket: &mut tokio_tungstenite::WebSocketStream<
            tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
        >,
        message: SyncMessage,
    ) {
        let bytes = encode(&message).unwrap();
        socket
            .send(ClientMessage::binary(bytes))
            .await
            .expect("send frame");
    }

    async fn next_sync(
        socket: &mut tokio_tungstenite::WebSocketStream<
            tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
        >,
    ) -> SyncMessage {
        loop {
            let frame = socket.next().await.expect("stream open").expect("frame");
            match frame {
                ClientMessage::Binary(bytes) => return decode(&bytes).expect("postcard frame"),
                ClientMessage::Ping(_) | ClientMessage::Pong(_) => continue,
                other => panic!("unexpected frame: {other:?}"),
            }
        }
    }

    async fn expect_ack(
        socket: &mut tokio_tungstenite::WebSocketStream<
            tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
        >,
    ) -> Ack {
        loop {
            match next_sync(socket).await {
                SyncMessage::Ack(ack) => return ack,
                SyncMessage::Update(_) => continue,
                other => panic!("expected ack, got {other:?}"),
            }
        }
    }

    /// Read frames until the server closes the socket, returning the close code
    /// and reason.
    async fn expect_close(
        socket: &mut tokio_tungstenite::WebSocketStream<
            tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
        >,
    ) -> (u16, String) {
        loop {
            match socket.next().await.expect("stream open").expect("frame") {
                ClientMessage::Close(Some(frame)) => {
                    return (u16::from(frame.code), frame.reason.to_string());
                }
                ClientMessage::Close(None) => panic!("close frame without a code"),
                _ => continue,
            }
        }
    }

    /// Like [`expect_close`], but fails if any `Update` arrives before the close
    /// frame: a stale share must not receive document data.
    async fn expect_close_without_update(
        socket: &mut tokio_tungstenite::WebSocketStream<
            tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
        >,
    ) -> (u16, String) {
        loop {
            match socket.next().await.expect("stream open").expect("frame") {
                ClientMessage::Close(Some(frame)) => {
                    return (u16::from(frame.code), frame.reason.to_string());
                }
                ClientMessage::Close(None) => panic!("close frame without a code"),
                ClientMessage::Binary(bytes) => match decode(&bytes).expect("postcard frame") {
                    SyncMessage::Update(_) => {
                        panic!("stale share received an Update before the close")
                    }
                    _ => continue,
                },
                _ => continue,
            }
        }
    }

    #[tokio::test]
    async fn write_share_syncs_two_clients_and_persists() {
        let (base, store, _state) = spawn_server().await;
        let minted = mint(&store, "note-1", Permission::Write, None, now_unix()).unwrap();
        let token = minted.token.expose();

        let mut alice = connect(&base, &token).await;
        let mut bob = connect(&base, &token).await;

        send_sync(&mut alice, SyncMessage::hello("note-1", 1, vec![])).await;
        let initial = next_sync(&mut alice).await;
        assert!(matches!(initial, SyncMessage::Update(_)));
        let first_ack = expect_ack(&mut alice).await;
        assert_eq!(first_ack.doc_id, "note-1");

        send_sync(&mut bob, SyncMessage::hello("note-1", 2, vec![])).await;
        assert!(matches!(next_sync(&mut bob).await, SyncMessage::Update(_)));
        expect_ack(&mut bob).await;

        send_sync(&mut alice, SyncMessage::Subscribe(znotes_sync::Subscribe::new("note-1"))).await;
        // subscribe replies with a (possibly empty) diff + ack
        loop {
            if matches!(next_sync(&mut alice).await, SyncMessage::Ack(_)) {
                break;
            }
        }

        let (update, _client_sv) = client_update("note-1", "hello sync");
        send_sync(&mut alice, SyncMessage::update("note-1", update.clone())).await;
        let ack = expect_ack(&mut alice).await;
        assert_eq!(ack.doc_id, "note-1");
        assert!(!ack.state_vector.is_empty());

        // Bob receives the writer's exact update bytes.
        let echoed = next_sync(&mut bob).await;
        match echoed {
            SyncMessage::Update(message) => {
                assert_eq!(message.doc_id, "note-1");
                assert_eq!(message.update, update);
            }
            other => panic!("expected broadcast update, got {other:?}"),
        }

        // Ping/Pong round trip.
        send_sync(&mut bob, SyncMessage::Ping { nonce: 42 }).await;
        loop {
            match next_sync(&mut bob).await {
                SyncMessage::Pong { nonce } => {
                    assert_eq!(nonce, 42);
                    break;
                }
                SyncMessage::Update(_) => continue,
                other => panic!("expected pong, got {other:?}"),
            }
        }

        // The merged state was persisted: replay the stored blob into a fresh
        // registry and read the text back.
        let stored = store.load_doc("note-1").unwrap().expect("persisted doc");
        let mut replay = DocRegistry::new();
        replay.create_with_client_id("note-1", 99);
        replay.apply_update("note-1", &stored).unwrap();
        assert_eq!(replay.text("note-1").unwrap(), "hello sync");
    }

    #[tokio::test]
    async fn read_only_share_gets_updates_but_cannot_write() {
        let (base, store, _state) = spawn_server().await;
        let writer = mint(&store, "note-1", Permission::Write, None, now_unix()).unwrap();
        let reader = mint(&store, "note-1", Permission::Read, None, now_unix()).unwrap();

        let mut writer_socket = connect(&base, &writer.token.expose()).await;
        send_sync(&mut writer_socket, SyncMessage::hello("note-1", 1, vec![])).await;
        expect_ack(&mut writer_socket).await;

        let mut reader_socket = connect(&base, &reader.token.expose()).await;
        send_sync(&mut reader_socket, SyncMessage::hello("note-1", 2, vec![])).await;
        expect_ack(&mut reader_socket).await;
        send_sync(
            &mut reader_socket,
            SyncMessage::Subscribe(znotes_sync::Subscribe::new("note-1")),
        )
        .await;
        loop {
            if matches!(next_sync(&mut reader_socket).await, SyncMessage::Ack(_)) {
                break;
            }
        }

        // A read-only token cannot send updates: the server closes with 1008.
        let (update, _) = client_update("note-1", "intruder");
        send_sync(&mut reader_socket, SyncMessage::update("note-1", update)).await;
        let mut closed = None;
        while closed.is_none() {
            match reader_socket.next().await {
                Some(Ok(ClientMessage::Close(frame))) => closed = Some(frame),
                Some(Ok(_)) => continue,
                other => panic!("unexpected stream end: {other:?}"),
            }
        }
        let frame = closed.unwrap().expect("close frame");
        assert_eq!(u16::from(frame.code), 1008);

        // The write never landed.
        assert!(store.load_doc("note-1").unwrap().is_none());

        // A writer's update still reaches the read-only subscriber.
        let (update, _) = client_update("note-1", "real edit");
        send_sync(&mut writer_socket, SyncMessage::update("note-1", update.clone())).await;
        expect_ack(&mut writer_socket).await;
    }

    #[tokio::test]
    async fn unauthenticated_and_expired_upgrades_are_rejected() {
        let (base, store, _state) = spawn_server().await;

        let no_token = tokio_tungstenite::connect_async(format!("{base}/sync")).await;
        match no_token {
            Err(tokio_tungstenite::tungstenite::Error::Http(response)) => {
                assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
            }
            other => panic!("expected 401, got {other:?}"),
        }

        let expired = mint(&store, "note-1", Permission::Read, Some(1), now_unix()).unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(1100)).await;
        let url = format!("{base}/sync?token={}", expired.token.expose());
        match tokio_tungstenite::connect_async(url).await {
            Err(tokio_tungstenite::tungstenite::Error::Http(response)) => {
                assert_eq!(response.status(), StatusCode::GONE);
            }
            other => panic!("expected 410, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn hello_document_mismatch_is_rejected() {
        let (base, store, _state) = spawn_server().await;
        let share = mint(&store, "note-1", Permission::Write, None, now_unix()).unwrap();
        let mut socket = connect(&base, &share.token.expose()).await;
        send_sync(&mut socket, SyncMessage::hello("other-doc", 1, vec![])).await;
        match socket.next().await {
            Some(Ok(ClientMessage::Close(Some(frame)))) => {
                assert_eq!(u16::from(frame.code), 1008);
            }
            other => panic!("expected policy close, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn revoked_live_session_cannot_apply_updates() {
        let (base, store, _state) = spawn_server().await;
        let minted = mint(&store, "note-1", Permission::Write, None, now_unix()).unwrap();
        let mut socket = connect(&base, &minted.token.expose()).await;
        send_sync(&mut socket, SyncMessage::hello("note-1", 1, vec![])).await;
        expect_ack(&mut socket).await;

        // Revoke straight through the store: the session is *not* actively
        // closed, so this exercises the per-frame revalidation path.
        store.revoke_share(&minted.record.share_id).unwrap();

        let (update, _) = client_update("note-1", "revoked write");
        send_sync(&mut socket, SyncMessage::update("note-1", update)).await;

        let (code, reason) = expect_close(&mut socket).await;
        assert_eq!(code, 1008);
        assert!(reason.contains("revoked"), "unexpected reason: {reason}");
        // The rejected write never reached the database.
        assert!(store.load_doc("note-1").unwrap().is_none());
    }

    #[tokio::test]
    async fn expired_live_session_cannot_apply_updates() {
        let (base, store, _state) = spawn_server().await;
        let minted = mint(&store, "note-1", Permission::Write, Some(1), now_unix()).unwrap();
        let mut socket = connect(&base, &minted.token.expose()).await;
        send_sync(&mut socket, SyncMessage::hello("note-1", 1, vec![])).await;
        expect_ack(&mut socket).await;

        // Let the one-second TTL lapse after the socket was established.
        tokio::time::sleep(std::time::Duration::from_millis(1100)).await;

        let (update, _) = client_update("note-1", "expired write");
        send_sync(&mut socket, SyncMessage::update("note-1", update)).await;

        let (code, reason) = expect_close(&mut socket).await;
        assert_eq!(code, 1008);
        assert!(reason.contains("expired"), "unexpected reason: {reason}");
        assert!(store.load_doc("note-1").unwrap().is_none());
    }

    #[tokio::test]
    async fn revoking_share_closes_live_session_immediately() {
        use axum::extract::Path;
        use axum::http::{HeaderName, HeaderValue};

        let (base, store, state) = spawn_server().await;
        let minted = mint(&store, "note-1", Permission::Write, None, now_unix()).unwrap();
        let mut socket = connect(&base, &minted.token.expose()).await;
        send_sync(&mut socket, SyncMessage::hello("note-1", 1, vec![])).await;
        expect_ack(&mut socket).await;

        let mut headers = HeaderMap::new();
        headers.insert(
            HeaderName::from_static(ADMIN_TOKEN_HEADER),
            HeaderValue::from_static("admin-secret"),
        );
        let status = crate::share::revoke_share(
            State(Arc::clone(&state)),
            headers,
            Path(minted.record.share_id.clone()),
        )
        .await
        .unwrap();
        assert_eq!(status, StatusCode::NO_CONTENT);

        // No client frame needed: revocation itself closes the session.
        let (code, reason) = expect_close(&mut socket).await;
        assert_eq!(code, 1008);
        assert!(reason.contains("revoked"), "unexpected reason: {reason}");
    }

    #[test]
    fn hub_fanout_reaches_every_subscriber() {
        let hub = Hub::new();
        let mut a = hub.subscribe("doc");
        let mut b = hub.subscribe("doc");
        hub.publish("doc", vec![1, 2, 3]);
        assert_eq!(a.try_recv().unwrap(), vec![1, 2, 3]);
        assert_eq!(b.try_recv().unwrap(), vec![1, 2, 3]);
    }

    #[test]
    fn expiry_sweep_closes_only_lapsed_sessions() {
        let hub = Hub::new();
        let (_id, mut expiring) = hub.register_share_session("share-exp", Some(1_000));
        let (_id, mut forever) = hub.register_share_session("share-forever", None);

        hub.expire_share_sessions(999);
        assert!(expiring.try_recv().is_err(), "swept too early");

        hub.expire_share_sessions(1_000);
        assert_eq!(expiring.try_recv().unwrap(), "share expired");
        assert!(forever.try_recv().is_err(), "no-TTL share was swept");
    }

    #[tokio::test]
    async fn read_only_session_rejects_hello_after_ttl_expiry() {
        let (base, store, _state) = spawn_server().await;
        let reader = mint(&store, "note-1", Permission::Read, Some(1), now_unix()).unwrap();
        let mut socket = connect(&base, &reader.token.expose()).await;
        send_sync(&mut socket, SyncMessage::hello("note-1", 1, vec![])).await;
        expect_ack(&mut socket).await;

        // Let the share lapse, then ask for a fresh catch-up. The read path must
        // re-check the share and refuse to send any diff.
        tokio::time::sleep(std::time::Duration::from_millis(1100)).await;
        send_sync(&mut socket, SyncMessage::hello("note-1", 1, vec![])).await;

        let (code, reason) = expect_close_without_update(&mut socket).await;
        assert_eq!(code, 1008);
        assert!(reason.contains("expired"), "unexpected reason: {reason}");
    }

    #[tokio::test]
    async fn read_only_session_rejects_subscribe_after_ttl_expiry() {
        let (base, store, _state) = spawn_server().await;
        let reader = mint(&store, "note-1", Permission::Read, Some(1), now_unix()).unwrap();
        let mut socket = connect(&base, &reader.token.expose()).await;
        send_sync(&mut socket, SyncMessage::hello("note-1", 1, vec![])).await;
        expect_ack(&mut socket).await;

        tokio::time::sleep(std::time::Duration::from_millis(1100)).await;
        send_sync(
            &mut socket,
            SyncMessage::Subscribe(znotes_sync::Subscribe::new("note-1")),
        )
        .await;

        let (code, reason) = expect_close_without_update(&mut socket).await;
        assert_eq!(code, 1008);
        assert!(reason.contains("expired"), "unexpected reason: {reason}");
    }

    #[tokio::test]
    async fn read_only_session_does_not_receive_fanout_after_ttl_expiry() {
        let (base, store, _state) = spawn_server().await;
        let writer = mint(&store, "note-1", Permission::Write, None, now_unix()).unwrap();
        let reader = mint(&store, "note-1", Permission::Read, Some(1), now_unix()).unwrap();

        let mut writer_socket = connect(&base, &writer.token.expose()).await;
        send_sync(&mut writer_socket, SyncMessage::hello("note-1", 1, vec![])).await;
        expect_ack(&mut writer_socket).await;

        let mut reader_socket = connect(&base, &reader.token.expose()).await;
        send_sync(&mut reader_socket, SyncMessage::hello("note-1", 2, vec![])).await;
        expect_ack(&mut reader_socket).await;

        tokio::time::sleep(std::time::Duration::from_millis(1100)).await;

        // The writer is still valid and pushes an update; the read-only
        // subscriber's share has lapsed, so it must be closed instead of
        // receiving the frame.
        let (update, _) = client_update("note-1", "after expiry");
        send_sync(&mut writer_socket, SyncMessage::update("note-1", update)).await;
        expect_ack(&mut writer_socket).await;

        let (code, reason) = expect_close_without_update(&mut reader_socket).await;
        assert_eq!(code, 1008);
        assert!(reason.contains("expired"), "unexpected reason: {reason}");
    }

    #[tokio::test]
    async fn read_only_session_is_closed_when_share_row_is_revoked() {
        let (base, store, _state) = spawn_server().await;
        let reader = mint(&store, "note-1", Permission::Read, None, now_unix()).unwrap();
        let mut socket = connect(&base, &reader.token.expose()).await;
        send_sync(&mut socket, SyncMessage::hello("note-1", 1, vec![])).await;
        expect_ack(&mut socket).await;

        // Revoke straight through the store (bypassing the HTTP path, which
        // would also notify the Hub and drop the cached answer). A change the
        // process cannot observe may be served for up to one TTL, so wait it
        // out before expecting the read path to notice.
        store.revoke_share(&reader.record.share_id).unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(1100)).await;
        send_sync(&mut socket, SyncMessage::hello("note-1", 1, vec![])).await;

        let (code, reason) = expect_close_without_update(&mut socket).await;
        assert_eq!(code, 1008);
        assert!(reason.contains("revoked"), "unexpected reason: {reason}");
    }

    #[tokio::test]
    async fn read_path_rechecks_expiry_without_the_sweeper() {
        let (base, store, _state) = spawn_server().await;
        // No TTL at upgrade, so the Hub copy never triggers the sweeper: the
        // per-frame check against the stored row is what must catch this.
        let reader = mint(&store, "note-1", Permission::Read, None, now_unix()).unwrap();
        let mut socket = connect(&base, &reader.token.expose()).await;
        send_sync(&mut socket, SyncMessage::hello("note-1", 1, vec![])).await;
        expect_ack(&mut socket).await;

        assert!(store.expire_share_now(&reader.record.share_id).unwrap());
        // The read path's cached answer is reused for at most one TTL.
        tokio::time::sleep(std::time::Duration::from_millis(1100)).await;
        send_sync(&mut socket, SyncMessage::hello("note-1", 1, vec![])).await;

        let (code, reason) = expect_close_without_update(&mut socket).await;
        assert_eq!(code, 1008);
        assert!(reason.contains("expired"), "unexpected reason: {reason}");
    }

    #[tokio::test]
    async fn write_session_is_closed_when_share_downgrades_to_read() {
        let (base, store, _state) = spawn_server().await;
        let share = mint(&store, "note-1", Permission::Write, None, now_unix()).unwrap();
        let mut socket = connect(&base, &share.token.expose()).await;
        send_sync(&mut socket, SyncMessage::hello("note-1", 1, vec![])).await;
        expect_ack(&mut socket).await;

        store
            .set_share_permission(&share.record.share_id, Permission::Read)
            .unwrap();
        // The cached answer (write) may be served for up to one TTL.
        tokio::time::sleep(std::time::Duration::from_millis(1100)).await;
        send_sync(&mut socket, SyncMessage::hello("note-1", 1, vec![])).await;

        let (code, reason) = expect_close_without_update(&mut socket).await;
        assert_eq!(code, 1008);
        assert!(
            reason.contains("permission changed"),
            "unexpected reason: {reason}"
        );
    }

    #[tokio::test]
    async fn other_share_on_same_doc_survives_revocation() {
        use axum::extract::Path;
        use axum::http::{HeaderName, HeaderValue};

        let (base, store, state) = spawn_server().await;
        let doomed = mint(&store, "note-1", Permission::Read, None, now_unix()).unwrap();
        let survivor = mint(&store, "note-1", Permission::Read, None, now_unix()).unwrap();

        let mut doomed_socket = connect(&base, &doomed.token.expose()).await;
        send_sync(&mut doomed_socket, SyncMessage::hello("note-1", 1, vec![])).await;
        expect_ack(&mut doomed_socket).await;

        let mut survivor_socket = connect(&base, &survivor.token.expose()).await;
        send_sync(
            &mut survivor_socket,
            SyncMessage::hello("note-1", 2, vec![]),
        )
        .await;
        expect_ack(&mut survivor_socket).await;

        let mut headers = HeaderMap::new();
        headers.insert(
            HeaderName::from_static(ADMIN_TOKEN_HEADER),
            HeaderValue::from_static("admin-secret"),
        );
        let status = crate::share::revoke_share(
            State(Arc::clone(&state)),
            headers,
            Path(doomed.record.share_id.clone()),
        )
        .await
        .unwrap();
        assert_eq!(status, StatusCode::NO_CONTENT);

        let (code, _reason) = expect_close(&mut doomed_socket).await;
        assert_eq!(code, 1008);

        // The surviving share still serves a catch-up diff and an Ack.
        send_sync(
            &mut survivor_socket,
            SyncMessage::hello("note-1", 2, vec![]),
        )
        .await;
        loop {
            match next_sync(&mut survivor_socket).await {
                SyncMessage::Ack(_) => break,
                SyncMessage::Update(_) => continue,
                other => panic!("surviving share got {other:?}"),
            }
        }
    }

    #[tokio::test]
    async fn admin_session_is_unaffected_by_share_expiry() {
        use tokio_tungstenite::tungstenite::client::IntoClientRequest;
        use tokio_tungstenite::tungstenite::http::HeaderValue;

        let (base, store, _state) = spawn_server().await;
        // A live share session on the same doc lapses; the administrator session
        // must keep working throughout.
        let expiring = mint(&store, "note-1", Permission::Read, Some(1), now_unix()).unwrap();
        let mut share_socket = connect(&base, &expiring.token.expose()).await;
        send_sync(&mut share_socket, SyncMessage::hello("note-1", 2, vec![])).await;
        expect_ack(&mut share_socket).await;

        let mut request = format!("{base}/sync?doc=note-1")
            .into_client_request()
            .unwrap();
        request
            .headers_mut()
            .insert("x-admin-token", HeaderValue::from_static("admin-secret"));
        let (mut socket, _response) = tokio_tungstenite::connect_async(request).await.unwrap();

        send_sync(&mut socket, SyncMessage::hello("note-1", 1, vec![])).await;
        expect_ack(&mut socket).await;

        // Let the share lapse, then ask it for a catch-up. The share socket is
        // closed with 1008 and the administrator socket keeps working.
        tokio::time::sleep(std::time::Duration::from_millis(1100)).await;
        send_sync(&mut share_socket, SyncMessage::hello("note-1", 2, vec![])).await;
        let (code, reason) = expect_close_without_update(&mut share_socket).await;
        assert_eq!(code, 1008);
        assert!(reason.contains("expired"), "unexpected reason: {reason}");

        // Still fully usable: another catch-up succeeds.
        send_sync(&mut socket, SyncMessage::hello("note-1", 1, vec![])).await;
        loop {
            match next_sync(&mut socket).await {
                SyncMessage::Ack(_) => break,
                SyncMessage::Update(_) => continue,
                other => panic!("admin session got {other:?}"),
            }
        }
    }

    #[tokio::test]
    async fn fanout_reuses_cached_liveness_instead_of_querying_the_store() {
        use tokio_tungstenite::tungstenite::client::IntoClientRequest;
        use tokio_tungstenite::tungstenite::http::HeaderValue;

        let (base, store, _state) = spawn_server().await;
        let reader = mint(&store, "note-1", Permission::Read, None, now_unix()).unwrap();
        let mut reader_socket = connect(&base, &reader.token.expose()).await;
        send_sync(&mut reader_socket, SyncMessage::hello("note-1", 2, vec![])).await;
        expect_ack(&mut reader_socket).await;

        // Administrator writer: it never consults a share row, so every lookup
        // counted below belongs to the reader's read path.
        let mut request = format!("{base}/sync?doc=note-1")
            .into_client_request()
            .unwrap();
        request
            .headers_mut()
            .insert("x-admin-token", HeaderValue::from_static("admin-secret"));
        let (mut writer, _response) = tokio_tungstenite::connect_async(request).await.unwrap();
        send_sync(&mut writer, SyncMessage::hello("note-1", 1, vec![])).await;
        expect_ack(&mut writer).await;

        let baseline = store.share_lookup_count();
        for i in 1..=20 {
            let (update, _) = client_update("note-1", &format!("edit {i}"));
            send_sync(&mut writer, SyncMessage::update("note-1", update.clone())).await;
            expect_ack(&mut writer).await;
            loop {
                match next_sync(&mut reader_socket).await {
                    SyncMessage::Update(message) => {
                        assert_eq!(message.update, update);
                        break;
                    }
                    SyncMessage::Ack(_) => continue,
                    other => panic!("reader got {other:?}"),
                }
            }
        }

        let extra = store.share_lookup_count() - baseline;
        assert!(
            extra <= 1,
            "20 fan-out frames caused {extra} store lookups; the cache should serve them"
        );
    }

    #[tokio::test]
    async fn write_path_rechecks_the_store_even_when_a_cached_answer_exists() {
        let (base, store, state) = spawn_server().await;
        let share = mint(&store, "note-1", Permission::Write, None, now_unix()).unwrap();
        let mut socket = connect(&base, &share.token.expose()).await;
        send_sync(&mut socket, SyncMessage::hello("note-1", 1, vec![])).await;
        expect_ack(&mut socket).await;

        // The read check for the Hello above cached a write answer.
        let cached = state
            .hub
            .raw_share_liveness(&share.record.share_id)
            .expect("read path should have cached the share");
        assert_eq!(cached.permission, Permission::Write);

        // Downgrade the row behind the cache's back. A write must not be
        // carried by the cached permission.
        store
            .set_share_permission(&share.record.share_id, Permission::Read)
            .unwrap();
        let lookups_before = store.share_lookup_count();
        let (update, _) = client_update("note-1", "downgraded write");
        send_sync(&mut socket, SyncMessage::update("note-1", update)).await;

        let (code, reason) = expect_close(&mut socket).await;
        assert_eq!(code, 1008);
        assert!(reason.contains("read-only"), "unexpected reason: {reason}");
        assert!(
            store.share_lookup_count() > lookups_before,
            "the write path must re-read the share row"
        );
        assert!(store.load_doc("note-1").unwrap().is_none());
    }

    #[tokio::test]
    async fn revoking_a_share_drops_the_cached_answer_and_closes_within_one_second() {
        use axum::extract::Path;
        use axum::http::{HeaderName, HeaderValue};

        let (base, store, state) = spawn_server().await;
        let minted = mint(&store, "note-1", Permission::Read, None, now_unix()).unwrap();
        let mut socket = connect(&base, &minted.token.expose()).await;
        send_sync(&mut socket, SyncMessage::hello("note-1", 1, vec![])).await;
        expect_ack(&mut socket).await;
        assert!(
            state
                .hub
                .raw_share_liveness(&minted.record.share_id)
                .is_some(),
            "the read check should have cached the share"
        );

        let mut headers = HeaderMap::new();
        headers.insert(
            HeaderName::from_static(ADMIN_TOKEN_HEADER),
            HeaderValue::from_static("admin-secret"),
        );
        let status = crate::share::revoke_share(
            State(Arc::clone(&state)),
            headers,
            Path(minted.record.share_id.clone()),
        )
        .await
        .unwrap();
        assert_eq!(status, StatusCode::NO_CONTENT);

        // Revocation drops the cached answer; the socket close is immediate.
        assert!(
            state
                .hub
                .raw_share_liveness(&minted.record.share_id)
                .is_none(),
            "revocation must invalidate the cached liveness answer"
        );
        let (code, reason) =
            tokio::time::timeout(std::time::Duration::from_secs(1), expect_close(&mut socket))
                .await
                .expect("revocation should close the session within one second");
        assert_eq!(code, 1008);
        assert!(reason.contains("revoked"), "unexpected reason: {reason}");
    }

    #[tokio::test]
    async fn revoke_invalidates_liveness_before_closing_sessions() {
        use axum::extract::Path;
        use axum::http::{HeaderName, HeaderValue};

        let (base, store, state) = spawn_server().await;
        let minted = mint(&store, "note-1", Permission::Read, None, now_unix()).unwrap();
        let mut socket = connect(&base, &minted.token.expose()).await;
        send_sync(&mut socket, SyncMessage::hello("note-1", 1, vec![])).await;
        expect_ack(&mut socket).await;
        // The Hello's read check cached a live answer for this share.
        assert!(
            state
                .hub
                .raw_share_liveness(&minted.record.share_id)
                .is_some(),
            "the read check should have cached the share"
        );

        let mut headers = HeaderMap::new();
        headers.insert(
            HeaderName::from_static(ADMIN_TOKEN_HEADER),
            HeaderValue::from_static("admin-secret"),
        );
        let status = crate::share::revoke_share(
            State(Arc::clone(&state)),
            headers,
            Path(minted.record.share_id.clone()),
        )
        .await
        .unwrap();
        assert_eq!(status, StatusCode::NO_CONTENT);

        // The DELETE handler must drop the cached answer *before* it closes the
        // sockets: a read that is already past the close must re-check the store
        // (now revoked) instead of reusing an answer captured before the
        // revocation. The ordered hook makes that ordering an assertion rather
        // than a code-reading exercise.
        assert_eq!(
            state.hub.event_log(),
            vec!["invalidate", "close"],
            "revocation must invalidate the read-path cache before closing sessions"
        );
        assert!(
            state
                .hub
                .raw_share_liveness(&minted.record.share_id)
                .is_none(),
            "the cached liveness answer must be gone after revocation"
        );

        // The prompt path still closes the socket without waiting for a frame.
        let (code, reason) =
            tokio::time::timeout(std::time::Duration::from_secs(1), expect_close(&mut socket))
                .await
                .expect("revocation should close the session within one second");
        assert_eq!(code, 1008);
        assert!(reason.contains("revoked"), "unexpected reason: {reason}");
    }
}
