//! Real-time collaboration endpoint (`GET /collab`).
//!
//! This is the realtime half of N32. It reuses the N29 sync rules for the
//! document: a document edit is an ordinary `yrs` update sent inside
//! [`CollabMessage::Sync`] as [`SyncMessage::Update`] (or as an identified
//! [`CollabMessage::Commit`]), acknowledged with a state vector, and catch-up is
//! a `missing_update` diff against the client's state vector. Authentication and
//! authorisation are the *same* rules as `/sync`:
//!
//! * an account access token (`za1.…`) grants write access to the document it
//!   names, and cross-user documents stay 404;
//! * a share token (`zs1.…`) grants exactly its stored permission and expiry;
//! * the administrator token grants any document.
//!
//! On top of that it adds the ephemeral presence channel: who is online, which
//! paragraph they are in and where their coloured cursor is. Presence is never
//! persisted; a room's online list is rebuilt on every reconnect and a heartbeat
//! older than [`collab::PRESENCE_TTL_MS`] is dropped.
//!
//! # Comments (N87)
//!
//! Comments do **not** ride the document CRDT. A client sends
//! [`CollabMessage::Comment`]; the server checks the caller's live permission,
//! writes the row into its own store and only then broadcasts the canonical
//! record to every socket in the room (author included). After `Welcome` — and
//! after every catch-up — the whole visible list follows as
//! [`CollabMessage::CommentSnapshot`], so a reconnecting client rebuilds the
//! panel from the server, not from a replay. A rejected operation closes the
//! socket with `1008`; the client sends each operation once and never queues it.
//!
//! # Enforced invariants (mirroring `/sync`)
//!
//! * A read-only share may join, watch, move its cursor and leave, but an
//!   `Update`, `Commit` or `Comment` frame closes the socket with `1008` and is
//!   never applied, acknowledged or broadcast. That covers comment creation,
//!   replies, resolution and deletion too.
//! * Every frame re-reads the share row / account token; revocation, expiry and
//!   a permission downgrade close the open socket (the same prompt paths as
//!   `/sync` are registered in [`crate::ws::Hub`]).
//! * A socket is scoped to one document and to the account that owns it; a
//!   replayed frame for another document is closed with `1008`.
//! * A comment snapshot is server-to-client only; a client that sends one is
//!   closed with `1008`.
//! * A comment's `author` is derived from the connection's own session — the
//!   account's email, a share session's `Join` display name, or the
//!   administrator label — and the `author` inside an incoming frame is
//!   ignored, so a client cannot post as somebody else.
//! * Only that same session may resolve or delete a comment (N89). The server
//!   keeps a stable, non-broadcast author key next to each row (account user
//!   id, share link id plus display name, or the administrator identity) and
//!   compares it with the sender before touching the row; anyone else is
//!   closed with `1008` and the row keeps its state and its author. Replying
//!   stays open to every writer in the room.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use futures_util::stream::SplitSink;
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use tokio::sync::mpsc;
use znotes_sync::collab::{
    self, CollabMessage, CollabRole, CommentChange, CommentOpKind, CommentRecord, Join, Leave,
    PresenceUpdate, Welcome, COLLAB_VERSION, PRESENCE_TTL_MS,
};
use znotes_sync::{SyncMessage, UpdateMessage};

use crate::share::{self, AuthFailure, ADMIN_TOKEN_HEADER, SHARE_TOKEN_HEADER};
use crate::store::{Permission, Store};
use crate::{valid_doc_id, ApiError, AppState};

/// How long a freshly upgraded socket may take to send `Join`.
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(15);
/// Author recorded for a comment posted over the administrator token (N87).
const ADMIN_AUTHOR: &str = "管理员";
/// Stable identity key of the administrator session (N89): the label itself,
/// exactly as the brief names it. Account keys are `account:<user id>` and
/// share keys `share:<share id>:<display name>`, so the three never collide.
const ADMIN_IDENTITY_KEY: &str = ADMIN_AUTHOR;
/// Rejection reason when a comment's author differs from the sender (N89).
const COMMENT_NOT_OWNER: &str = "comment belongs to its author";
/// Author recorded for a share participant that registered no display name.
const ANONYMOUS_AUTHOR: &str = "访客";
/// Broadcast buffer per document; a lagging subscriber is resynchronised from
/// its state vector instead of queueing forever.
const BROADCAST_CAPACITY: usize = 256;

/// Epoch assigned to a fresh process. A reconnecting client that stored a
/// different epoch knows its cached presence snapshot is stale.
pub fn new_epoch() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(1)
}

/// In-memory rooms: presence plus a broadcast channel per document.
///
/// Only ephemeral state lives here. Document state remains in [`AppState`] and
/// the store, so a server restart loses nothing durable.
pub struct CollabHub {
    rooms: Mutex<HashMap<String, Room>>,
    epoch: u64,
    next_session: AtomicU64,
    next_subscription: AtomicU64,
}

struct Room {
    presence: HashMap<u64, PresenceUpdate>,
    /// One channel per live socket. A broadcast channel cannot target a single
    /// subscriber, which is why the fan-out here is per subscriber: "skip the
    /// author" must drop the frame for *that one* connection only.
    subscribers: HashMap<u64, Subscriber>,
}

struct Subscriber {
    /// Set once the socket sends `Join`; the author of a frame is skipped by
    /// this id.
    client_id: Option<u64>,
    tx: mpsc::Sender<CollabMessage>,
    /// Set when the bounded queue overflowed; the socket then resynchronises
    /// from its state vector instead of queueing forever.
    lagged: Arc<AtomicBool>,
}

/// One socket's membership in a room.
pub struct Subscription {
    /// Hub-assigned handle, used to `identify` / `unsubscribe`.
    pub id: u64,
    pub receiver: mpsc::Receiver<CollabMessage>,
    /// Set when this subscriber overflowed and needs a catch-up.
    pub lagged: Arc<AtomicBool>,
}

impl CollabHub {
    pub fn new(epoch: u64) -> Self {
        Self {
            rooms: Mutex::new(HashMap::new()),
            epoch,
            next_session: AtomicU64::new(1),
            next_subscription: AtomicU64::new(1),
        }
    }

    /// Room generation. A client compares this with the epoch it last stored to
    /// decide whether its remote-cursor snapshot is still meaningful.
    pub fn epoch(&self) -> u64 {
        self.epoch
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, Room>> {
        self.rooms
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Subscribe to a document's collaboration stream, creating the room on
    /// first use. The socket `identify`s its subscription with its `client_id`
    /// once the `Join` frame validated, so the hub can skip only the author.
    pub fn subscribe(&self, doc_id: &str) -> Subscription {
        let id = self.next_subscription.fetch_add(1, Ordering::Relaxed);
        let (tx, receiver) = mpsc::channel(BROADCAST_CAPACITY);
        let lagged = Arc::new(AtomicBool::new(false));
        let mut rooms = self.lock();
        let room = rooms.entry(doc_id.to_string()).or_insert_with(|| Room {
            presence: HashMap::new(),
            subscribers: HashMap::new(),
        });
        room.subscribers.insert(
            id,
            Subscriber {
                client_id: None,
                tx,
                lagged: Arc::clone(&lagged),
            },
        );
        Subscription {
            id,
            receiver,
            lagged,
        }
    }

    /// Attach the collaboration `client_id` to a socket's subscription. Called
    /// after every successful `Join` (a rejoin updates it).
    pub fn identify(&self, doc_id: &str, subscription: u64, client_id: u64) {
        let mut rooms = self.lock();
        if let Some(room) = rooms.get_mut(doc_id) {
            if let Some(subscriber) = room.subscribers.get_mut(&subscription) {
                subscriber.client_id = Some(client_id);
            }
        }
    }

    /// Drop a socket's subscription when its connection ends.
    pub fn unsubscribe(&self, doc_id: &str, subscription: u64) {
        let mut rooms = self.lock();
        if let Some(room) = rooms.get_mut(doc_id) {
            room.subscribers.remove(&subscription);
        }
    }

    /// Register or refresh a collaborator. The server owns the colour: a client
    /// cannot impersonate someone else's cursor by claiming their hex value.
    pub fn join(&self, presence: PresenceUpdate, now_ms: u64) -> PresenceUpdate {
        let presence = presence.normalized(now_ms);
        let mut rooms = self.lock();
        let room = rooms
            .entry(presence.doc_id.clone())
            .or_insert_with(|| Room {
                presence: HashMap::new(),
                subscribers: HashMap::new(),
            });
        room.presence.insert(presence.client_id, presence.clone());
        presence
    }

    /// Remove a collaborator; returns its last state so callers can announce
    /// the departure.
    pub fn leave(&self, doc_id: &str, client_id: u64) -> Option<PresenceUpdate> {
        let mut rooms = self.lock();
        let room = rooms.get_mut(doc_id)?;
        let removed = room.presence.remove(&client_id);
        if room.presence.is_empty() {
            // Keep the channel until the last receiver drops; removing the room
            // here would orphan a subscriber that is still closing.
            room.presence.shrink_to_fit();
        }
        removed
    }

    /// Everyone currently online in `doc_id`, sorted by client id.
    pub fn online(&self, doc_id: &str) -> Vec<PresenceUpdate> {
        let rooms = self.lock();
        let Some(room) = rooms.get(doc_id) else {
            return Vec::new();
        };
        let mut online: Vec<_> = room.presence.values().cloned().collect();
        online.sort_by_key(|presence| presence.client_id);
        online
    }

    /// Who is editing which section, for server-side operational visibility.
    pub fn editors(&self, doc_id: &str) -> Vec<(u64, String)> {
        self.online(doc_id)
            .into_iter()
            .map(|presence| (presence.client_id, presence.section))
            .collect()
    }

    /// Publish one frame to every subscriber of `doc_id` **except** the one whose
    /// socket belongs to `skip_client`.
    ///
    /// The skip is per subscriber: the author itself does not receive an echo,
    /// while every other socket still does. (A `broadcast` channel cannot
    /// express this — it would drop the frame for everyone when the author's id
    /// matched, which is exactly the bug this replaced.)
    pub fn broadcast_except(&self, doc_id: &str, skip_client: Option<u64>, message: CollabMessage) {
        let mut rooms = self.lock();
        let Some(room) = rooms.get_mut(doc_id) else {
            return;
        };
        let mut dead = Vec::new();
        for (id, subscriber) in room.subscribers.iter() {
            if let Some(skip) = skip_client {
                if subscriber.client_id == Some(skip) {
                    continue;
                }
            }
            match subscriber.tx.try_send(message.clone()) {
                Ok(()) => {}
                Err(mpsc::error::TrySendError::Full(_)) => {
                    // Dropped frame: the socket notices the flag and catches up
                    // from its state vector rather than growing the queue.
                    subscriber.lagged.store(true, Ordering::SeqCst);
                }
                Err(mpsc::error::TrySendError::Closed(_)) => dead.push(*id),
            }
        }
        for id in dead {
            room.subscribers.remove(&id);
        }
    }

    /// Drop stale presence and return `(doc_id, client_id)` pairs so the caller
    /// can broadcast a `Leave` for each.
    pub fn prune(&self, now_ms: u64) -> Vec<(String, u64)> {
        let mut expired = Vec::new();
        let mut rooms = self.lock();
        for (doc_id, room) in rooms.iter_mut() {
            let ids: Vec<u64> = room
                .presence
                .iter()
                .filter(|(_, presence)| now_ms.saturating_sub(presence.at_ms) > PRESENCE_TTL_MS)
                .map(|(id, _)| *id)
                .collect();
            for id in ids {
                room.presence.remove(&id);
                expired.push((doc_id.clone(), id));
            }
        }
        expired.sort();
        expired
    }

    /// Allocate a process-unique connection id (tests and logs).
    pub fn next_session_id(&self) -> u64 {
        self.next_session.fetch_add(1, Ordering::Relaxed)
    }

    /// Number of live rooms (tests).
    pub fn room_count(&self) -> usize {
        self.lock().len()
    }
}

impl Default for CollabHub {
    fn default() -> Self {
        Self::new(new_epoch())
    }
}

#[derive(Debug, Deserialize)]
pub struct CollabQuery {
    /// Document to open (required for account/admin connections; a share token
    /// carries it).
    pub doc: Option<String>,
    /// Share or account token; alternatively an `X-Share-Token` /
    /// `Authorization: Bearer` header.
    pub token: Option<String>,
}

/// A connection's validated access scope, mirroring `ws::Access`.
struct Access {
    doc_id: String,
    /// Public share id for share connections; every frame re-reads its row.
    share_id: Option<String>,
    account: Option<AccountAuth>,
    expires_at: Option<i64>,
    permission: Permission,
}

impl Access {
    fn role(&self) -> CollabRole {
        CollabRole::from_can_write(self.permission.can_write())
    }

    fn owner(&self) -> Option<&str> {
        self.account.as_ref().map(|auth| auth.user_id.as_str())
    }
}

#[derive(Debug, Clone)]
struct AccountAuth {
    token_hash: String,
    session_id: String,
    user_id: String,
    expires_at: i64,
}

/// The comment identity of one live collaboration socket (N87).
///
/// The server never trusts the `author` field of an incoming `Comment` frame:
/// every create/reply is stored under the name of the *session that sent it*.
///
/// * an account session posts as the account's own display name (its email),
///   resolved from the session's user id;
/// * a share session posts as the display name it registered with `Join`
///   (`访客` when it registered none), i.e. the name peers already see on its
///   cursor;
/// * an administrator session posts as [`ADMIN_AUTHOR`].
#[derive(Debug, Clone, PartialEq, Eq)]
enum SessionAuthor {
    /// Account session, already resolved to the account's display name.
    Account(String),
    /// Share session; `None` until a `Join` names it.
    Share(Option<String>),
    /// Administrator session.
    Admin,
}

impl SessionAuthor {
    fn name(&self) -> &str {
        match self {
            Self::Account(email) => email,
            Self::Share(Some(name)) => name,
            Self::Share(None) => ANONYMOUS_AUTHOR,
            Self::Admin => ADMIN_AUTHOR,
        }
    }

    /// Adopt the display name a share session declared with `Join`.
    ///
    /// Account sessions keep their server-resolved name, and an administrator
    /// keeps its fixed label: whatever the frame says cannot rename them.
    fn register_join(&mut self, display_name: &str) {
        if let Self::Share(current) = self {
            *current = Some(clamp_display_name(display_name));
        }
    }

    /// The stable identity key this session's comments are stored under (N89).
    ///
    /// Chosen so a reconnecting session is recognised as the same author while
    /// no internal id ever reaches a client (it is a store column, never a
    /// protocol field):
    ///
    /// * an account session is its user id — logging out and back in on any
    ///   device still owns the same comments;
    /// * a share session is the share link id plus the display name it
    ///   registered with `Join`, so a guest that drops and rejoins under the
    ///   same name still manages its own comments, while another guest on the
    ///   same link (a different name) does not;
    /// * the administrator session is [`ADMIN_IDENTITY_KEY`].
    fn identity_key(&self, access: &Access) -> Option<String> {
        match self {
            Self::Account(_) => access
                .owner()
                .map(|user_id| format!("account:{user_id}")),
            Self::Share(_) => access
                .share_id
                .as_deref()
                .map(|share_id| format!("share:{share_id}:{}", self.name())),
            Self::Admin => Some(ADMIN_IDENTITY_KEY.to_string()),
        }
    }
}

/// Trim a declared display name and clamp it to the shared limit, falling back
/// to [`ANONYMOUS_AUTHOR`] when nothing usable was registered.
fn clamp_display_name(name: &str) -> String {
    let name: String = name.trim().chars().take(collab::MAX_DISPLAY_NAME).collect();
    if name.is_empty() {
        ANONYMOUS_AUTHOR.to_string()
    } else {
        name
    }
}

/// Resolve the comment identity of a freshly opened socket from its credential,
/// never from anything the client can send in a frame.
async fn resolve_session_author(
    state: &Arc<AppState>,
    access: &Access,
) -> Result<SessionAuthor, (u16, &'static str)> {
    if let Some(account) = access.account.as_ref() {
        let store = Arc::clone(&state.store);
        let user_id = account.user_id.clone();
        let session_id = account.session_id.clone();
        let looked_up = tokio::task::spawn_blocking(move || store.get_user_by_id(&user_id)).await;
        return match looked_up {
            Ok(Ok(Some(user))) => Ok(SessionAuthor::Account(user.email)),
            Ok(Ok(None)) => {
                // The session row is bound to an account by a foreign key, so
                // this means the account was removed under a live socket.
                tracing::warn!(session_id = %session_id, "collaboration session has no account");
                Err((1008, "session revoked"))
            }
            Ok(Err(err)) => {
                tracing::error!(error = %err, "collab account lookup failed");
                Err((1011, "session validation unavailable"))
            }
            Err(err) => {
                tracing::error!(error = %err, "collab account lookup task failed");
                Err((1011, "session validation unavailable"))
            }
        };
    }
    Ok(if access.share_id.is_some() {
        SessionAuthor::Share(None)
    } else {
        SessionAuthor::Admin
    })
}

fn presented_token<'a>(query: &'a CollabQuery, headers: &'a HeaderMap) -> Option<&'a str> {
    query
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
        })
}

/// Resolve the upgrade-time credential with exactly the precedence of `/sync`:
/// account token, then share token, then administrator token (only when no
/// token was presented).
async fn resolve_access(
    state: &Arc<AppState>,
    query: &CollabQuery,
    headers: &HeaderMap,
) -> Result<Access, Response> {
    let presented = presented_token(query, headers);

    if let Some(raw) = presented.filter(|token| crate::auth::is_access_token(token)) {
        let scope = crate::auth::authenticate_ws_token(state, raw, query.doc.as_deref())
            .map_err(IntoResponse::into_response)?;
        let session = match state.store.get_session(&scope.session_id) {
            Ok(Some(session)) => session,
            Ok(None) => {
                return Err(ApiError::new(
                    StatusCode::UNAUTHORIZED,
                    "session_revoked",
                    "the session has been revoked",
                )
                .into_response())
            }
            Err(err) => return Err(ApiError::from(err).into_response()),
        };
        let user_id = session.user_id;
        state
            .authorize_doc(Some(&user_id), &scope.doc_id)
            .map_err(IntoResponse::into_response)?;
        return Ok(Access {
            doc_id: scope.doc_id,
            share_id: None,
            account: Some(AccountAuth {
                token_hash: scope.token_hash,
                session_id: scope.session_id,
                user_id,
                expires_at: scope.token_expires_at,
            }),
            expires_at: Some(scope.token_expires_at),
            permission: Permission::Write,
        });
    }

    if let Some(raw) = presented {
        let store = Arc::clone(&state.store);
        let token = raw.to_string();
        let resolved = tokio::task::spawn_blocking(move || {
            share::resolve(&store, &token, crate::store::now_unix())
        })
        .await;
        let record = match resolved {
            Ok(Ok(record)) => record,
            Ok(Err(failure)) => return Err(failure.into_response()),
            Err(err) => {
                tracing::error!(error = %err, "collab share lookup task failed");
                return Err(ApiError::internal("share lookup failed").into_response());
            }
        };
        if let Some(requested) = query.doc.as_deref() {
            if requested != record.doc_id {
                return Err(ApiError::new(
                    StatusCode::FORBIDDEN,
                    "doc_mismatch",
                    "the share token does not grant access to this document",
                )
                .into_response());
            }
        }
        return Ok(Access {
            doc_id: record.doc_id,
            share_id: Some(record.share_id),
            account: None,
            expires_at: record.expires_at,
            permission: record.permission,
        });
    }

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
        return Err(AuthFailure::MissingToken.into_response());
    }
    let doc_id = query
        .doc
        .as_deref()
        .filter(|value| valid_doc_id(value))
        .ok_or_else(|| {
            ApiError::bad_request(
                "invalid_doc_id",
                "query parameter `doc` is required for administrator connections",
            )
            .into_response()
        })?;
    Ok(Access {
        doc_id: doc_id.to_string(),
        share_id: None,
        account: None,
        expires_at: None,
        permission: Permission::Write,
    })
}

/// Outcome of re-checking a live session.
enum Live {
    Granted(Permission),
    Rejected(&'static str),
    Unavailable,
}

/// The hard path: re-read the share row or account token straight from the
/// store. Used before every document frame (read or write) and before every
/// presence frame.
async fn live_permission(state: &Arc<AppState>, access: &Access) -> Live {
    if let Some(account) = &access.account {
        let store = Arc::clone(&state.store);
        let hash = account.token_hash.clone();
        let user_id = account.user_id.clone();
        let doc = access.doc_id.clone();
        let checked = tokio::task::spawn_blocking(
            move || -> Result<(crate::auth::LiveTokenCheck, bool), crate::store::StoreError> {
                let live = crate::auth::check_live_token(&store, &hash, crate::store::now_unix())?;
                if live != crate::auth::LiveTokenCheck::Active {
                    return Ok((live, true));
                }
                match store.doc_owner(&doc)? {
                    Some(owner) => Ok((live, owner == user_id)),
                    None => Ok((live, true)),
                }
            },
        )
        .await;
        return match checked {
            Ok(Ok((crate::auth::LiveTokenCheck::Active, true))) => Live::Granted(Permission::Write),
            Ok(Ok((crate::auth::LiveTokenCheck::Active, false))) => {
                Live::Rejected("document forbidden")
            }
            Ok(Ok((crate::auth::LiveTokenCheck::Revoked, _))) => Live::Rejected("session revoked"),
            Ok(Ok((crate::auth::LiveTokenCheck::Expired, _))) => Live::Rejected("token expired"),
            Ok(Ok((crate::auth::LiveTokenCheck::Unknown, _))) => Live::Rejected("session revoked"),
            Ok(Err(err)) => {
                tracing::error!(error = %err, "collab account revalidation failed");
                Live::Unavailable
            }
            Err(err) => {
                tracing::error!(error = %err, "collab account revalidation task failed");
                Live::Unavailable
            }
        };
    }

    let Some(share_id) = access.share_id.as_deref() else {
        // Administrator connection.
        return Live::Granted(Permission::Write);
    };
    let store = Arc::clone(&state.store);
    let id = share_id.to_string();
    let doc = access.doc_id.clone();
    let checked = tokio::task::spawn_blocking(move || {
        share::check_live(&store, &id, &doc, crate::store::now_unix())
    })
    .await;
    match checked {
        Ok(Ok(permission)) => Live::Granted(permission),
        Ok(Err(failure)) => {
            tracing::warn!(
                share_id = %share_id,
                doc_id = %access.doc_id,
                reason = failure.code(),
                "share is no longer valid for a collaboration session"
            );
            Live::Rejected(failure.message())
        }
        Err(err) => {
            tracing::error!(error = %err, "collab share revalidation task failed");
            Live::Unavailable
        }
    }
}

async fn gate(
    state: &Arc<AppState>,
    access: &Access,
    granted: Permission,
) -> Result<(), (u16, &'static str)> {
    match live_permission(state, access).await {
        Live::Granted(current) if still_covers(current, granted) => Ok(()),
        Live::Granted(_) => Err((1008, "share permission changed")),
        Live::Rejected(reason) => Err((1008, reason)),
        Live::Unavailable => Err((1011, "session validation unavailable")),
    }
}

/// Whether `current` still covers the scope the session was opened with.
fn still_covers(current: Permission, granted: Permission) -> bool {
    match granted {
        Permission::Read => true,
        Permission::Write => current.can_write(),
    }
}

async fn send_frame(
    sink: &mut SplitSink<WebSocket, Message>,
    message: &CollabMessage,
) -> Result<(), ()> {
    let bytes = collab::encode_message(message).map_err(|_| ())?;
    sink.send(Message::Binary(bytes.into()))
        .await
        .map_err(|_| ())
}

async fn close_with(sink: &mut SplitSink<WebSocket, Message>, code: u16, reason: &'static str) {
    let _ = sink
        .send(Message::Close(Some(CloseFrame {
            code,
            reason: reason.into(),
        })))
        .await;
}

/// Send the missing document diff and the server state vector, reusing the
/// exact N28 messages (no second document-sync format).
async fn send_catch_up(
    sink: &mut SplitSink<WebSocket, Message>,
    state: &Arc<AppState>,
    access: &Access,
    remote_state_vector: &[u8],
) -> Result<(), ()> {
    let app = Arc::clone(state);
    let owner = access.owner().map(str::to_string);
    let doc = access.doc_id.clone();
    let vector = remote_state_vector.to_vec();
    let result =
        tokio::task::spawn_blocking(move || app.sync_payload_as(owner.as_deref(), &doc, &vector))
            .await
            .map_err(|_| ())?
            .map_err(|err| {
                tracing::error!(error = %err, "collab sync payload failed");
            })?;
    let (update, server_state_vector) = result;
    send_frame(sink, &CollabMessage::update(access.doc_id.clone(), update)).await?;
    send_frame(
        sink,
        &CollabMessage::ack(access.doc_id.clone(), server_state_vector),
    )
    .await
}

/// Send the visible comment list of the document (N87).
///
/// Sent after `Welcome` and after every catch-up. The client replaces its local
/// mirror with it, so a reconnect never has to replay operations and a lost
/// broadcast cannot leave a permanent hole.
async fn send_comment_snapshot(
    sink: &mut SplitSink<WebSocket, Message>,
    state: &Arc<AppState>,
    access: &Access,
) -> Result<(), ()> {
    let store = Arc::clone(&state.store);
    let doc = access.doc_id.clone();
    let comments = tokio::task::spawn_blocking(move || store.list_comments(&doc))
        .await
        .map_err(|_| ())?
        .map_err(|err| {
            tracing::error!(error = %err, "collab comment snapshot failed");
        })?;
    send_frame(
        sink,
        &CollabMessage::comment_snapshot(access.doc_id.clone(), comments),
    )
    .await
}

/// The server-side identity of the socket performing one comment operation
/// (N89).
///
/// [`Self::key`] is persisted next to the comment and never leaves the server;
/// [`Self::author`] is the display name the session posts as and is used only
/// to recognise rows written before the key column existed.
#[derive(Debug, Clone, PartialEq, Eq)]
struct CommentIdentity {
    key: String,
    author: String,
}

/// Validate one incoming comment operation before it reaches the store.
///
/// Only the fields the operation actually uses are checked: a create needs an
/// anchor, a reply needs a parent, and resolve/delete address an existing id.
///
/// `author` is the identity of the sending session ([`SessionAuthor::name`]);
/// for create/reply it replaces whatever the frame claimed, so the stored and
/// broadcast record always names the real author. The assignment happens after
/// [`CommentRecord::sanitized`] because the identity is server-derived, not user
/// input: it is not clamped by the frame limits and never falls back to `匿名`.
fn prepare_comment_change(
    change: &CommentChange,
    author: &str,
) -> Result<CommentChange, (u16, &'static str)> {
    let mut record = change.record.clone();
    match change.kind {
        CommentOpKind::Create => {
            if record.parent_id.is_some() || record.anchor.is_empty() {
                return Err((1008, "invalid comment anchor"));
            }
            record = record
                .sanitized()
                .map_err(|_| (1008, "invalid comment payload"))?;
        }
        CommentOpKind::Reply => {
            if record.parent_id.is_none() {
                return Err((1008, "invalid comment parent"));
            }
            record = record
                .sanitized()
                .map_err(|_| (1008, "invalid comment payload"))?;
            // A reply inherits its root's anchor; nothing of its own is stored.
            record.anchor = Vec::new();
        }
        CommentOpKind::Resolve | CommentOpKind::Delete => {
            if !collab::valid_comment_id(&record.id) {
                return Err((1008, "invalid comment id"));
            }
        }
    }
    if matches!(change.kind, CommentOpKind::Create | CommentOpKind::Reply) {
        record.author = author.to_string();
    }
    Ok(CommentChange::new(
        change.doc_id.clone(),
        change.op_id,
        change.kind,
        record,
    ))
}

/// Check that `identity` is the author of the comment at `id` (N89).
///
/// Only the session that wrote a comment may resolve or delete it. The stored
/// key is compared byte-for-byte; a row written before migration 5 (no key at
/// all) falls back to comparing the stored author name with the sending
/// session's own name, because that name was the only identity such a row
/// carried. `Ok(Err(reason))` is a policy rejection, `Ok(Ok(()))` allows the
/// operation; a missing row is reported the same way the mutation would.
fn authorize_comment_owner(
    store: &Store,
    doc_id: &str,
    id: &str,
    identity: &CommentIdentity,
) -> Result<Result<(), &'static str>, crate::store::StoreError> {
    match store.comment_author(doc_id, id)? {
        None => Ok(Err("comment not found")),
        Some(stored) => match stored.key {
            Some(key) if key == identity.key => Ok(Ok(())),
            Some(_) => Ok(Err(COMMENT_NOT_OWNER)),
            // Legacy row: the author string is the only identity it has, and
            // it was written by exactly the session that posted under that
            // name.
            None if stored.author == identity.author => Ok(Ok(())),
            None => Ok(Err(COMMENT_NOT_OWNER)),
        },
    }
}

/// Apply one validated operation to the store, returning the canonical row.
///
/// Blocking: runs on the blocking pool. `Ok(Err(reason))` is a legitimate
/// rejection (missing parent / target / not the author); `Err` is a store
/// failure. Creating and replying store `identity.key` beside the row; resolve
/// and delete require the caller's key to match the stored one (N89) and never
/// rewrite either the state or the author of somebody else's comment.
fn store_comment_op(
    store: &Store,
    doc_id: &str,
    change: &CommentChange,
    identity: &CommentIdentity,
    now_ms: u64,
) -> Result<Result<CommentRecord, &'static str>, crate::store::StoreError> {
    let mut record = change.record.clone();
    if matches!(change.kind, CommentOpKind::Resolve | CommentOpKind::Delete) {
        match authorize_comment_owner(store, doc_id, &record.id, identity)? {
            Ok(()) => {}
            Err(reason) => return Ok(Err(reason)),
        }
    }
    match change.kind {
        CommentOpKind::Create | CommentOpKind::Reply => {
            if change.kind == CommentOpKind::Reply {
                let parent_id = record.parent_id.clone().unwrap_or_default();
                match store.get_comment(doc_id, &parent_id)? {
                    Some(parent) if !parent.deleted => {}
                    _ => return Ok(Err("comment parent not found")),
                }
            }
            record.created_at_ms = now_ms;
            record.updated_at_ms = now_ms;
            record.deleted = false;
            record.resolved = false;
            if store.insert_comment(doc_id, &record, Some(&identity.key))? {
                Ok(Ok(record))
            } else {
                // A replayed operation (same id) is idempotent: broadcast the
                // already stored row so every replica converges on it.
                match store.get_comment(doc_id, &record.id)? {
                    Some(existing) => Ok(Ok(existing)),
                    None => Ok(Err("comment id collision")),
                }
            }
        }
        CommentOpKind::Resolve => match store.set_comment_resolved(
            doc_id,
            &record.id,
            record.resolved,
            now_ms,
        )? {
            Some(updated) => Ok(Ok(updated)),
            None => Ok(Err("comment not found")),
        },
        CommentOpKind::Delete => {
            match store.delete_comment(doc_id, &record.id, now_ms)? {
                Some(updated) => Ok(Ok(updated)),
                None => match store.get_comment(doc_id, &record.id)? {
                    // Deleting an already deleted comment is idempotent.
                    Some(existing) if existing.deleted => Ok(Ok(existing)),
                    _ => Ok(Err("comment not found")),
                },
            }
        }
    }
}

/// Accept one comment operation from a writer, persist it and broadcast the
/// canonical record to every room member (including the author).
///
/// `author` is the live session identity: its name fills a create/reply's
/// `author`, and its stable [`SessionAuthor::identity_key`] is stored beside
/// the row (N89) so a later resolve/delete can prove the sender owns it.
async fn handle_comment(
    state: &Arc<AppState>,
    hub: &CollabHub,
    access: &Access,
    change: CommentChange,
    author: &SessionAuthor,
) -> Result<(), (u16, &'static str)> {
    if change.doc_id != access.doc_id {
        return Err((1008, "document mismatch"));
    }
    // Read-only sessions may never write: no comment creation, reply,
    // resolution or deletion.
    if !access.permission.can_write() {
        tracing::warn!(
            doc_id = %access.doc_id,
            share_id = ?access.share_id,
            "read-only collaboration session attempted a comment operation"
        );
        return Err((1008, "read-only session cannot write"));
    }
    let Some(identity_key) = author.identity_key(access) else {
        // Only an account session can lack a key here (its owner vanished);
        // treat it like any other revoked session.
        return Err((1008, "session revoked"));
    };
    match live_permission(state, access).await {
        Live::Granted(Permission::Write) => {}
        Live::Granted(_) => return Err((1008, "share permission changed")),
        Live::Rejected(reason) => return Err((1008, reason)),
        Live::Unavailable => return Err((1011, "session validation unavailable")),
    }
    let change = prepare_comment_change(&change, author.name())?;
    let identity = CommentIdentity {
        key: identity_key,
        author: author.name().to_string(),
    };
    let store = Arc::clone(&state.store);
    let doc = access.doc_id.clone();
    let applied = tokio::task::spawn_blocking(move || {
        store_comment_op(&store, &doc, &change, &identity, now_ms())
            .map(|outcome| (change, outcome))
    })
    .await;
    let (change, record) = match applied {
        Ok(Ok((change, Ok(record)))) => (change, record),
        Ok(Ok((_, Err(reason)))) => {
            tracing::warn!(doc_id = %access.doc_id, reason, "collab comment rejected");
            return Err((1008, reason));
        }
        Ok(Err(err)) => {
            tracing::error!(error = %err, "collab comment store failed");
            return Err((1011, "comment store failed"));
        }
        Err(err) => {
            tracing::error!(error = %err, "collab comment task failed");
            return Err((1011, "comment failed"));
        }
    };
    // The author receives its own canonical record: the broadcast is the
    // acknowledgement, carrying the server timestamp and state.
    hub.broadcast_except(
        &access.doc_id,
        None,
        CollabMessage::Comment(CommentChange::new(
            access.doc_id.clone(),
            change.op_id,
            change.kind,
            record,
        )),
    );
    Ok(())
}

/// Wait for the prompt-close notification of a share/account session.
async fn wait_for_close(
    receiver: &mut Option<mpsc::UnboundedReceiver<&'static str>>,
) -> &'static str {
    match receiver {
        Some(receiver) => receiver.recv().await.unwrap_or("session revoked"),
        None => std::future::pending::<&'static str>().await,
    }
}

/// Decode one client frame, answering protocol errors with the appropriate
/// close code.
fn decode_client_frame(bytes: &[u8]) -> Result<CollabMessage, (u16, &'static str)> {
    collab::decode_message(bytes).map_err(|_| (1002, "invalid postcard frame"))
}

/// Accept one document update from a writer, acknowledge it and fan it out.
///
/// `update_id` is `Some` for a [`CollabMessage::Commit`] frame: the reply is a
/// `CommitAck` naming exactly that id, so the client can drop only the matching
/// outbox entry. A legacy `SyncMessage::Update` (`None`) is answered with the
/// plain state-vector ack, unchanged from N28/N29.
#[allow(clippy::too_many_arguments)]
async fn handle_document_update(
    sink: &mut SplitSink<WebSocket, Message>,
    state: &Arc<AppState>,
    hub: &CollabHub,
    access: &Access,
    client_id: u64,
    update: UpdateMessage,
    update_id: Option<u64>,
) -> Result<(), (u16, &'static str)> {
    if update.doc_id != access.doc_id {
        return Err((1008, "document mismatch"));
    }
    // Read-only sessions may never write: no comment creation, reply or
    // resolution.
    if !access.permission.can_write() {
        tracing::warn!(
            doc_id = %access.doc_id,
            share_id = ?access.share_id,
            "read-only collaboration session attempted an update"
        );
        return Err((1008, "read-only session cannot write"));
    }
    match live_permission(state, access).await {
        Live::Granted(Permission::Write) => {}
        Live::Granted(_) => return Err((1008, "share permission changed")),
        Live::Rejected(reason) => return Err((1008, reason)),
        Live::Unavailable => return Err((1011, "session validation unavailable")),
    }
    let app = Arc::clone(state);
    let owner = access.owner().map(str::to_string);
    let doc = access.doc_id.clone();
    let payload = update.update.clone();
    let applied =
        tokio::task::spawn_blocking(move || app.apply_update_as(owner.as_deref(), &doc, &payload))
            .await;
    match applied {
        Ok(Ok(state_vector)) => {
            let ack = match update_id {
                Some(id) => CollabMessage::commit_ack(access.doc_id.clone(), id, state_vector),
                None => CollabMessage::ack(access.doc_id.clone(), state_vector),
            };
            send_frame(sink, &ack)
                .await
                .map_err(|_| (1011, "send failed"))?;
            hub.broadcast_except(
                &access.doc_id,
                Some(client_id),
                CollabMessage::Sync(SyncMessage::Update(UpdateMessage::new(
                    &access.doc_id,
                    update.update,
                ))),
            );
            Ok(())
        }
        Ok(Err(err)) => {
            tracing::warn!(error = %err, "collaboration update rejected");
            Err((1008, "update rejected"))
        }
        Err(err) => {
            tracing::error!(error = %err, "collaboration apply task failed");
            Err((1011, "update failed"))
        }
    }
}

/// Accept a `Join` (or a repeated `Join`) and send `Welcome` plus catch-up.
async fn handle_join(
    sink: &mut SplitSink<WebSocket, Message>,
    state: &Arc<AppState>,
    hub: &CollabHub,
    access: &Access,
    subscription: u64,
    join: &Join,
) -> Result<(), (u16, &'static str)> {
    if !join.is_compatible() {
        return Err((1002, "unsupported collaboration protocol version"));
    }
    if join.doc_id != access.doc_id {
        return Err((1008, "document mismatch"));
    }
    gate(state, access, Permission::Read).await?;
    let now_ms = now_ms();
    let me = hub.join(
        PresenceUpdate::new(
            access.doc_id.clone(),
            join.client_id,
            join.display_name.clone(),
            collab::cursor_color(join.client_id),
            None,
            String::new(),
            now_ms,
        ),
        now_ms,
    );
    // From here on the author of a frame can be identified; every fan-out skips
    // exactly that socket and still reaches all the others.
    hub.identify(&access.doc_id, subscription, join.client_id);
    let online: Vec<PresenceUpdate> = hub
        .online(&access.doc_id)
        .into_iter()
        .filter(|presence| presence.client_id != join.client_id)
        .collect();
    let (_, state_vector) = {
        let app = Arc::clone(state);
        let owner = access.owner().map(str::to_string);
        let doc = access.doc_id.clone();
        tokio::task::spawn_blocking(move || app.sync_payload_as(owner.as_deref(), &doc, &[]))
            .await
            .map_err(|_| (1011, "document load failed"))?
            .map_err(|_| (1011, "document load failed"))?
    };
    send_frame(
        sink,
        &CollabMessage::Welcome(Welcome::new(
            access.doc_id.clone(),
            hub.epoch(),
            online,
            state_vector,
        )),
    )
    .await
    .map_err(|_| (1011, "send failed"))?;
    // Presence for everyone else; the newcomer is included in the room already.
    hub.broadcast_except(
        &access.doc_id,
        Some(join.client_id),
        CollabMessage::Presence(me),
    );
    send_catch_up(sink, state, access, &join.state_vector)
        .await
        .map_err(|_| (1011, "catch-up failed"))?;
    // The comment list follows the document catch-up: a client that just joined
    // (or reconnected) rebuilds its panel from the server, never from replay.
    send_comment_snapshot(sink, state, access)
        .await
        .map_err(|_| (1011, "comment snapshot failed"))?;
    Ok(())
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

/// `GET /collab` — collaboration WebSocket upgrade.
pub async fn collab_route(
    State(state): State<Arc<AppState>>,
    Query(query): Query<CollabQuery>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    let access = match resolve_access(&state, &query, &headers).await {
        Ok(access) => access,
        Err(response) => return response,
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

async fn handle_socket(socket: WebSocket, state: Arc<AppState>, access: Access) {
    let doc_id = access.doc_id.clone();
    let hub = Arc::clone(&state.collab_hub);
    let (mut sink, mut stream) = socket.split();
    // Subscribe before the first diff so no fan-out slips between the snapshot
    // and joining the room.
    let Subscription {
        id: subscription,
        receiver: mut updates,
        lagged,
    } = hub.subscribe(&doc_id);

    // The comment author of this socket comes from its credential, never from a
    // frame; a share session only gets its name once `Join` registers one.
    let mut author = match resolve_session_author(&state, &access).await {
        Ok(author) => author,
        Err((code, reason)) => {
            close_with(&mut sink, code, reason).await;
            hub.unsubscribe(&doc_id, subscription);
            return;
        }
    };

    let first = tokio::time::timeout(HANDSHAKE_TIMEOUT, stream.next()).await;
    let join = match first {
        Ok(Some(Ok(Message::Binary(bytes)))) => match decode_client_frame(&bytes) {
            Ok(CollabMessage::Join(join)) => join,
            Ok(_) => {
                close_with(&mut sink, 1008, "join required before other messages").await;
                hub.unsubscribe(&doc_id, subscription);
                return;
            }
            Err((code, reason)) => {
                close_with(&mut sink, code, reason).await;
                hub.unsubscribe(&doc_id, subscription);
                return;
            }
        },
        Ok(Some(Ok(Message::Close(_)))) | Ok(None) | Ok(Some(Err(_))) => {
            hub.unsubscribe(&doc_id, subscription);
            return;
        }
        Ok(Some(Ok(_))) => {
            close_with(&mut sink, 1003, "binary frames only").await;
            hub.unsubscribe(&doc_id, subscription);
            return;
        }
        Err(_) => {
            close_with(&mut sink, 1008, "join timeout").await;
            hub.unsubscribe(&doc_id, subscription);
            return;
        }
    };

    // Register the prompt teardown paths shared with `/sync` before the first
    // diff, so revocation or a device kick closes this socket too.
    let mut share_registration = None;
    let mut account_registration = None;
    let mut close_rx = None;
    if let Some(id) = access.share_id.as_deref() {
        let (socket_id, receiver) = state.hub.register_share_session(id, access.expires_at);
        share_registration = Some((id.to_string(), socket_id));
        close_rx = Some(receiver);
    } else if let Some(auth) = access.account.as_ref() {
        let (socket_id, receiver) = state
            .hub
            .register_account_session(&auth.session_id, Some(auth.expires_at));
        account_registration = Some((auth.session_id.clone(), socket_id));
        close_rx = Some(receiver);
    }

    let mut client_id = join.client_id;
    author.register_join(&join.display_name);
    if let Err((code, reason)) =
        handle_join(&mut sink, &state, &hub, &access, subscription, &join).await
    {
        close_with(&mut sink, code, reason).await;
        unregister(
            &state,
            &share_registration,
            &account_registration,
            &hub,
            &doc_id,
            subscription,
            client_id,
        );
        return;
    }
    tracing::debug!(doc_id = %doc_id, client_id, "collaboration session started");

    loop {
        tokio::select! {
            reason = wait_for_close(&mut close_rx) => {
                tracing::info!(doc_id = %doc_id, reason, "closing collaboration session");
                close_with(&mut sink, 1008, reason).await;
                break;
            }
            fanout = updates.recv() => {
                match fanout {
                    Some(message) => {
                        if lagged.swap(false, Ordering::SeqCst) {
                            tracing::warn!(doc_id = %doc_id, "collaboration subscriber lagged; resyncing");
                            if let Err((code, reason)) = gate(&state, &access, Permission::Read).await {
                                close_with(&mut sink, code, reason).await;
                                break;
                            }
                            if send_catch_up(&mut sink, &state, &access, &[]).await.is_err() {
                                break;
                            }
                            if send_comment_snapshot(&mut sink, &state, &access).await.is_err() {
                                break;
                            }
                            continue;
                        }
                        // A read delivery is sent only while the session is
                        // still live and the permission still covers its scope.
                        if let Err((code, reason)) =
                            gate(&state, &access, Permission::Read).await
                        {
                            close_with(&mut sink, code, reason).await;
                            break;
                        }
                        if send_frame(&mut sink, &message).await.is_err() {
                            break;
                        }
                    }
                    None => break,
                }
            }
            incoming = stream.next() => {
                let Some(frame) = incoming else { break };
                let Ok(message) = frame else { break };
                match message {
                    Message::Binary(bytes) => {
                        let decoded = match decode_client_frame(&bytes) {
                            Ok(decoded) => decoded,
                            Err((code, reason)) => {
                                close_with(&mut sink, code, reason).await;
                                break;
                            }
                        };
                        match decoded {
                            CollabMessage::Join(join) => {
                                if !join.is_compatible() {
                                    close_with(&mut sink, 1002, "unsupported collaboration protocol version").await;
                                    break;
                                }
                                if join.doc_id != access.doc_id {
                                    close_with(&mut sink, 1008, "document mismatch").await;
                                    break;
                                }
                                if join.client_id != client_id {
                                    // A rejoin with a new replica id must not
                                    // leave the old cursor behind.
                                    hub.leave(&access.doc_id, client_id);
                                    hub.broadcast_except(
                                        &access.doc_id,
                                        Some(client_id),
                                        CollabMessage::Leave(Leave::new(&access.doc_id, client_id)),
                                    );
                                }
                                client_id = join.client_id;
                                author.register_join(&join.display_name);
                                if let Err((code, reason)) = handle_join(
                                    &mut sink,
                                    &state,
                                    &hub,
                                    &access,
                                    subscription,
                                    &join,
                                )
                                .await
                                {
                                    close_with(&mut sink, code, reason).await;
                                    break;
                                }
                            }
                            CollabMessage::Presence(mut presence) => {
                                if presence.doc_id != access.doc_id {
                                    close_with(&mut sink, 1008, "document mismatch").await;
                                    break;
                                }
                                if !collab::frame_allowed(access.role(), &CollabMessage::Presence(presence.clone())) {
                                    close_with(&mut sink, 1008, "forbidden frame").await;
                                    break;
                                }
                                if let Err((code, reason)) = gate(&state, &access, Permission::Read).await {
                                    close_with(&mut sink, code, reason).await;
                                    break;
                                }
                                presence.client_id = client_id;
                                let normalised = hub.join(presence, now_ms());
                                hub.broadcast_except(
                                    &access.doc_id,
                                    Some(client_id),
                                    CollabMessage::Presence(normalised),
                                );
                            }
                            CollabMessage::Leave(leave) => {
                                if leave.doc_id != access.doc_id {
                                    close_with(&mut sink, 1008, "document mismatch").await;
                                    break;
                                }
                                hub.leave(&access.doc_id, leave.client_id);
                                hub.broadcast_except(
                                    &access.doc_id,
                                    Some(leave.client_id),
                                    CollabMessage::Leave(leave),
                                );
                                break;
                            }
                            CollabMessage::Sync(sync) => {
                                match sync {
                                    SyncMessage::Update(update) => {
                                        if let Err((code, reason)) = handle_document_update(
                                            &mut sink,
                                            &state,
                                            &hub,
                                            &access,
                                            client_id,
                                            update,
                                            None,
                                        )
                                        .await
                                        {
                                            close_with(&mut sink, code, reason).await;
                                            break;
                                        }
                                    }
                                    SyncMessage::Hello(hello) => {
                                        if hello.doc_id != access.doc_id {
                                            close_with(&mut sink, 1008, "document mismatch").await;
                                            break;
                                        }
                                        if let Err((code, reason)) = gate(&state, &access, Permission::Read).await {
                                            close_with(&mut sink, code, reason).await;
                                            break;
                                        }
                                        if send_catch_up(&mut sink, &state, &access, &hello.state_vector).await.is_err() {
                                            break;
                                        }
                                        if send_comment_snapshot(&mut sink, &state, &access).await.is_err() {
                                            break;
                                        }
                                    }
                                    SyncMessage::Subscribe(subscribe) => {
                                        if subscribe.doc_id != access.doc_id {
                                            close_with(&mut sink, 1008, "document mismatch").await;
                                            break;
                                        }
                                        if let Err((code, reason)) = gate(&state, &access, Permission::Read).await {
                                            close_with(&mut sink, code, reason).await;
                                            break;
                                        }
                                        if send_catch_up(&mut sink, &state, &access, &[]).await.is_err() {
                                            break;
                                        }
                                        if send_comment_snapshot(&mut sink, &state, &access).await.is_err() {
                                            break;
                                        }
                                    }
                                    SyncMessage::Ping { nonce } => {
                                        if send_frame(&mut sink, &CollabMessage::Sync(SyncMessage::Pong { nonce }))
                                            .await
                                            .is_err()
                                        {
                                            break;
                                        }
                                    }
                                    SyncMessage::Pong { .. } | SyncMessage::Ack(_) => {}
                                }
                            }
                            CollabMessage::Welcome(_) => {
                                close_with(&mut sink, 1008, "welcome is server-to-client only").await;
                                break;
                            }
                            CollabMessage::Commit(commit) => {
                                if let Err((code, reason)) = handle_document_update(
                                    &mut sink,
                                    &state,
                                    &hub,
                                    &access,
                                    client_id,
                                    UpdateMessage::new(commit.doc_id, commit.update),
                                    Some(commit.update_id),
                                )
                                .await
                                {
                                    close_with(&mut sink, code, reason).await;
                                    break;
                                }
                            }
                            CollabMessage::CommitAck(_) => {
                                close_with(&mut sink, 1008, "commit ack is server-to-client only").await;
                                break;
                            }
                            CollabMessage::Comment(change) => {
                                if let Err((code, reason)) =
                                    handle_comment(&state, &hub, &access, change, &author).await
                                {
                                    close_with(&mut sink, code, reason).await;
                                    break;
                                }
                            }
                            CollabMessage::CommentSnapshot(_) => {
                                close_with(&mut sink, 1008, "comment snapshot is server-to-client only")
                                    .await;
                                break;
                            }
                        }
                    }
                    Message::Close(_) => break,
                    Message::Ping(payload) => {
                        if sink.send(Message::Pong(payload)).await.is_err() {
                            break;
                        }
                    }
                    _ => {}
                }
            }
        }
    }

    unregister(
        &state,
        &share_registration,
        &account_registration,
        &hub,
        &doc_id,
        subscription,
        client_id,
    );
}

fn unregister(
    state: &Arc<AppState>,
    share_registration: &Option<(String, u64)>,
    account_registration: &Option<(String, u64)>,
    hub: &CollabHub,
    doc_id: &str,
    subscription: u64,
    client_id: u64,
) {
    if let Some((share_id, socket_id)) = share_registration {
        state.hub.unregister_share_session(share_id, *socket_id);
    }
    if let Some((session_id, socket_id)) = account_registration {
        state.hub.unregister_account_session(session_id, *socket_id);
    }
    // Stop the fan-out before announcing the departure so the closing socket
    // cannot receive its own `Leave` through a half-open queue.
    hub.unsubscribe(doc_id, subscription);
    if hub.leave(doc_id, client_id).is_some() {
        hub.broadcast_except(
            doc_id,
            Some(client_id),
            CollabMessage::Leave(Leave::new(doc_id, client_id)),
        );
    }
}

/// Periodically drop presence that stopped heartbeating. Cheap: in-memory
/// timestamps only. Started by `main`; a no-op outside a Tokio runtime.
pub fn spawn_presence_sweeper(hub: Arc<CollabHub>) {
    if tokio::runtime::Handle::try_current().is_err() {
        return;
    }
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(Duration::from_millis(PRESENCE_TTL_MS / 2));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            ticker.tick().await;
            for (doc_id, client_id) in hub.prune(now_ms()) {
                hub.broadcast_except(
                    &doc_id,
                    None,
                    CollabMessage::Leave(Leave::new(&doc_id, client_id)),
                );
            }
        }
    });
}

// Keep the crate-level contract explicit: every collaboration frame is a
// postcard-encoded `CollabMessage`; document traffic inside it is the untouched
// N28 `SyncMessage`.
#[allow(dead_code)]
const _: fn(&CollabMessage) -> Option<&str> = CollabMessage::doc_id;
#[allow(dead_code)]
const _: u16 = COLLAB_VERSION;

#[cfg(test)]
mod tests {
    use super::*;
    use znotes_sync::collab::CursorPosition;
    use znotes_sync::Ack;

    fn presence(client_id: u64, section: &str) -> PresenceUpdate {
        PresenceUpdate::new(
            "note-1",
            client_id,
            format!("user-{client_id}"),
            "#000000",
            Some(CursorPosition::new(vec![1], vec![1])),
            section,
            1_000,
        )
    }

    #[test]
    fn hub_tracks_online_collaborators_and_their_sections() {
        let hub = CollabHub::new(42);
        assert_eq!(hub.epoch(), 42);
        hub.join(presence(1, "开头"), 1_000);
        hub.join(presence(2, "正文"), 1_000);
        assert_eq!(
            hub.online("note-1")
                .iter()
                .map(|p| p.client_id)
                .collect::<Vec<_>>(),
            vec![1, 2]
        );
        assert_eq!(
            hub.editors("note-1"),
            vec![(1, "开头".to_string()), (2, "正文".to_string())]
        );
        // Server-derived colour, unaffected by the claimed value.
        assert_eq!(hub.online("note-1")[0].color, collab::cursor_color(1));
        assert!(hub.online("other").is_empty());
    }

    #[test]
    fn hub_leave_and_prune_report_departures() {
        let hub = CollabHub::new(1);
        hub.join(presence(1, "a"), 1_000);
        hub.join(presence(2, "b"), 1_000);
        assert_eq!(hub.leave("note-1", 1).map(|p| p.client_id), Some(1));
        assert!(hub.leave("note-1", 1).is_none());
        assert_eq!(
            hub.prune(1_001 + PRESENCE_TTL_MS),
            vec![("note-1".to_string(), 2)]
        );
        assert!(hub.online("note-1").is_empty());
        assert_eq!(hub.room_count(), 1);
        assert!(hub.next_session_id() < hub.next_session_id());
    }

    #[test]
    fn room_broadcast_reaches_other_subscribers_and_skips_only_the_author() {
        // Production shape: two live sockets joined the room; the author (1)
        // publishes its own presence with `skip = 1`. The peer must still
        // receive it — the old implementation dropped the frame for everyone.
        let hub = CollabHub::new(1);
        let author = hub.subscribe("note-1");
        let peer = hub.subscribe("note-1");
        hub.identify("note-1", author.id, 1);
        hub.identify("note-1", peer.id, 2);
        let mut author_rx = author.receiver;
        let mut peer_rx = peer.receiver;
        hub.join(presence(1, "a"), 1_000);
        hub.join(presence(2, "b"), 1_000);

        let me = hub.join(presence(1, "a"), 1_001);
        hub.broadcast_except("note-1", Some(1), CollabMessage::Presence(me));
        let received = peer_rx
            .try_recv()
            .expect("the peer receives the author's presence");
        assert!(matches!(
            received,
            CollabMessage::Presence(PresenceUpdate { client_id: 1, .. })
        ));
        assert!(
            author_rx.try_recv().is_err(),
            "the author does not receive its own echo"
        );

        // A peer's presence reaches the author and not its own author.
        hub.broadcast_except(
            "note-1",
            Some(2),
            CollabMessage::Presence(presence(2, "b")),
        );
        assert!(matches!(
            author_rx.try_recv().expect("author sees peer presence"),
            CollabMessage::Presence(PresenceUpdate { client_id: 2, .. })
        ));
        assert!(peer_rx.try_recv().is_err());
    }

    #[test]
    fn subscription_needs_identify_to_skip_the_author_and_skips_nobody_by_default() {
        let hub = CollabHub::new(1);
        let mut unjoined = hub.subscribe("note-1");
        // Before `Join` there is no author identity, so the frame is delivered.
        hub.broadcast_except(
            "note-1",
            Some(1),
            CollabMessage::Leave(Leave::new("note-1", 1)),
        );
        assert!(unjoined.receiver.try_recv().is_ok());
        // `None` (the sweeper) never skips anyone.
        hub.broadcast_except(
            "note-1",
            None,
            CollabMessage::Leave(Leave::new("note-1", 2)),
        );
        assert!(unjoined.receiver.try_recv().is_ok());
    }

    #[test]
    fn read_only_role_is_the_same_gate_as_the_document_sync() {
        let read_only = CollabRole::from_can_write(Permission::Read.can_write());
        let writer = CollabRole::from_can_write(Permission::Write.can_write());
        assert!(!read_only.can_write());
        assert!(writer.can_write());
        assert!(!collab::frame_allowed(
            read_only,
            &CollabMessage::update("note-1", vec![1, 2, 3])
        ));
        assert!(collab::frame_allowed(
            read_only,
            &CollabMessage::Presence(presence(1, "a"))
        ));
        assert!(collab::frame_allowed(
            writer,
            &CollabMessage::update("note-1", vec![1, 2, 3])
        ));
    }

    #[test]
    fn update_and_ack_inside_the_envelope_are_unmodified_sync_messages() {
        let update = CollabMessage::update("note-1", vec![7, 8]);
        let bytes = collab::encode_message(&update).unwrap();
        assert_eq!(collab::decode_message(&bytes).unwrap(), update);
        let ack = CollabMessage::ack("note-1", vec![9]);
        let bytes = collab::encode_message(&ack).unwrap();
        assert_eq!(collab::decode_message(&bytes).unwrap(), ack);
        assert!(matches!(
            collab::decode_message(&bytes).unwrap(),
            CollabMessage::Sync(SyncMessage::Ack(Ack { ref doc_id, .. })) if doc_id == "note-1"
        ));
        // The identified commit envelope round-trips too; the frozen
        // `SyncMessage` is untouched next to it.
        let commit = CollabMessage::commit("note-1", 42, vec![1, 2, 3]);
        let bytes = collab::encode_message(&commit).unwrap();
        assert_eq!(collab::decode_message(&bytes).unwrap(), commit);
        let commit_ack = CollabMessage::commit_ack("note-1", 42, vec![4]);
        let bytes = collab::encode_message(&commit_ack).unwrap();
        assert_eq!(collab::decode_message(&bytes).unwrap(), commit_ack);
    }

    // -----------------------------------------------------------------------
    // Two real WebSocket connections over TCP: the production path, not a
    // synthetic hub call.
    // -----------------------------------------------------------------------

    type WsStream = tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >;

    async fn connect_admin(base: &str, doc: &str) -> WsStream {
        use tokio_tungstenite::tungstenite::client::IntoClientRequest;
        use tokio_tungstenite::tungstenite::http::HeaderValue;
        // `IntoClientRequest` on the URL supplies the WebSocket handshake
        // headers (Sec-WebSocket-Key/Version); the admin credential rides as a
        // header because the query token is resolved as a share token.
        let mut request = format!("{base}/collab?doc={doc}")
            .into_client_request()
            .expect("websocket request");
        request.headers_mut().insert(
            crate::share::ADMIN_TOKEN_HEADER,
            HeaderValue::from_static("admin-secret"),
        );
        let (socket, _) = tokio_tungstenite::connect_async(request)
            .await
            .expect("connect collaboration socket");
        socket
    }

    async fn send_collab(socket: &mut WsStream, message: CollabMessage) {
        let bytes = collab::encode_message(&message).expect("encode");
        socket
            .send(tokio_tungstenite::tungstenite::Message::binary(bytes))
            .await
            .expect("send collaboration frame");
    }

    async fn next_collab(socket: &mut WsStream) -> CollabMessage {
        loop {
            match socket.next().await.expect("stream open").expect("frame") {
                tokio_tungstenite::tungstenite::Message::Binary(bytes) => {
                    return collab::decode_message(&bytes).expect("collab frame")
                }
                tokio_tungstenite::tungstenite::Message::Ping(_)
                | tokio_tungstenite::tungstenite::Message::Pong(_) => continue,
                other => panic!("unexpected frame: {other:?}"),
            }
        }
    }

    /// Read `Welcome`, the catch-up diff, its ack and the comment snapshot.
async fn expect_join_flow(socket: &mut WsStream) -> Welcome {
        let welcome = match next_collab(socket).await {
            CollabMessage::Welcome(welcome) => welcome,
            other => panic!("expected Welcome, got {other:?}"),
        };
        assert!(matches!(
            next_collab(socket).await,
            CollabMessage::Sync(SyncMessage::Update(_))
        ));
        assert!(matches!(
            next_collab(socket).await,
            CollabMessage::Sync(SyncMessage::Ack(_))
        ));
        assert!(
            matches!(
                next_collab(socket).await,
                CollabMessage::CommentSnapshot(_)
            ),
            "the join flow ends with the comment snapshot"
        );
        welcome
    }

    #[tokio::test]
    async fn two_live_sockets_deliver_presence_and_cursor_without_echoing_the_author() {
        let doc = "note-live";
        let store = Arc::new(crate::store::Store::open_in_memory().unwrap());
        let state = Arc::new(AppState::new(store, Some("admin-secret".into()), 8 * 1024 * 1024));
        let app = crate::router(Arc::clone(&state));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let base = format!("ws://{addr}");

        // Alice joins; the join broadcast is skipped for her own socket.
        let mut alice = connect_admin(&base, doc).await;
        send_collab(
            &mut alice,
            CollabMessage::Join(Join::new(doc, 11, "alice", vec![], None)),
        )
        .await;
        let alice_welcome = expect_join_flow(&mut alice).await;
        assert!(alice_welcome.online.is_empty());

        // Alice reports a cursor; the hub stores it before Bob ever arrives.
        let alice_cursor = CursorPosition::new(vec![7, 0], vec![7, 0]);
        send_collab(
            &mut alice,
            CollabMessage::Presence(PresenceUpdate::new(
                doc,
                11,
                "alice",
                "#000000",
                Some(alice_cursor.clone()),
                "开头",
                0,
            )),
        )
        .await;
        let deadline = std::time::Instant::now() + Duration::from_secs(1);
        loop {
            let stored = state
                .collab_hub
                .online(doc)
                .into_iter()
                .find(|presence| presence.client_id == 11);
            if let Some(stored) = stored {
                if stored.cursor.as_ref() == Some(&alice_cursor) {
                    break;
                }
            }
            assert!(
                std::time::Instant::now() < deadline,
                "alice's presence never reached the hub"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        // No echo on the author's own socket.
        assert!(
            tokio::time::timeout(Duration::from_millis(250), next_collab(&mut alice))
                .await
                .is_err(),
            "the author received its own presence echo"
        );

        // Bob joins: Welcome.online carries Alice's last cursor, not a blank.
        let mut bob = connect_admin(&base, doc).await;
        send_collab(
            &mut bob,
            CollabMessage::Join(Join::new(doc, 12, "bob", vec![], None)),
        )
        .await;
        let bob_welcome = expect_join_flow(&mut bob).await;
        let alice_in_welcome = bob_welcome
            .online
            .iter()
            .find(|presence| presence.client_id == 11)
            .expect("welcome lists alice");
        assert_eq!(
            alice_in_welcome.cursor.as_ref(),
            Some(&alice_cursor),
            "Welcome must carry each peer's last cursor"
        );

        // Within one second Alice sees Bob's presence, through the real
        // per-subscriber fan-out.
        let bob_presence =
            tokio::time::timeout(Duration::from_secs(1), next_collab(&mut alice))
                .await
                .expect("bob's join presence within 1s");
        assert!(
            matches!(
                bob_presence,
                CollabMessage::Presence(PresenceUpdate { client_id: 12, .. })
            ),
            "expected bob's presence, got {bob_presence:?}"
        );

        // Bob moves his cursor; Alice receives the move.
        let bob_cursor = CursorPosition::new(vec![9, 0], vec![9, 0]);
        send_collab(
            &mut bob,
            CollabMessage::Presence(PresenceUpdate::new(
                doc,
                12,
                "bob",
                "#000000",
                Some(bob_cursor.clone()),
                "正文",
                0,
            )),
        )
        .await;
        let moved = tokio::time::timeout(Duration::from_secs(1), next_collab(&mut alice))
            .await
            .expect("cursor move within 1s");
        match moved {
            CollabMessage::Presence(PresenceUpdate {
                client_id: 12,
                cursor: Some(cursor),
                ..
            }) => assert_eq!(cursor, bob_cursor),
            other => panic!("expected bob's cursor move, got {other:?}"),
        }

        // And Bob's own socket never sees its own presence echoed back.
        assert!(
            tokio::time::timeout(Duration::from_millis(250), next_collab(&mut bob))
                .await
                .is_err(),
            "the author received its own cursor echo"
        );

        // An identified commit is acknowledged by id on the writer's own socket
        // and fanned out to the peer as the unmodified sync update.
        let mut local = znotes_sync::DocRegistry::new();
        local.create_with_client_id(doc, 12);
        let update = local.append_text(doc, "hello").unwrap();
        send_collab(&mut bob, CollabMessage::commit(doc, 99, update)).await;
        match tokio::time::timeout(Duration::from_secs(1), next_collab(&mut bob))
            .await
            .expect("commit acknowledgement within 1s")
        {
            CollabMessage::CommitAck(ack) => assert_eq!(ack.update_id, 99),
            other => panic!("expected commit ack, got {other:?}"),
        }
        match tokio::time::timeout(Duration::from_secs(1), next_collab(&mut alice))
            .await
            .expect("peer update within 1s")
        {
            CollabMessage::Sync(SyncMessage::Update(update)) => {
                assert_eq!(update.doc_id, doc)
            }
            other => panic!("expected the fanned-out update, got {other:?}"),
        }
    }

    #[test]
    fn session_author_comes_from_the_credential_and_the_join_name() {
        // An account session keeps the account's display name even when the
        // frame's Join claims another one.
        let mut account = SessionAuthor::Account("bob@example.com".to_string());
        account.register_join("alice");
        assert_eq!(account.name(), "bob@example.com");

        // An administrator keeps its fixed label.
        let mut admin = SessionAuthor::Admin;
        admin.register_join("alice");
        assert_eq!(admin.name(), ADMIN_AUTHOR);

        // A share session takes the name it registered with Join, falling back
        // to the anonymous label when it registered none, and clamped to the
        // shared display-name limit.
        let mut share = SessionAuthor::Share(None);
        assert_eq!(share.name(), ANONYMOUS_AUTHOR);
        share.register_join("   ");
        assert_eq!(share.name(), ANONYMOUS_AUTHOR);
        share.register_join("  bob  ");
        assert_eq!(share.name(), "bob");
        share.register_join(&"名".repeat(collab::MAX_DISPLAY_NAME + 5));
        assert_eq!(share.name().chars().count(), collab::MAX_DISPLAY_NAME);
    }

    #[test]
    fn a_forged_frame_author_is_replaced_by_the_session_identity() {
        let store = Store::open_in_memory().unwrap();
        // The frame claims to be alice; the socket belongs to bob's account.
        let forged = CommentChange::create(
            "note-1",
            1,
            CommentRecord::root("c1", vec![1], "正文", "hi", "alice", 0),
        );
        let change = prepare_comment_change(&forged, "bob@example.com").unwrap();
        let ident = CommentIdentity {
            key: "account:u-bob".to_string(),
            author: "bob@example.com".to_string(),
        };
        let stored = store_comment_op(&store, "note-1", &change, &ident, 10)
            .unwrap()
            .unwrap();
        assert_eq!(stored.author, "bob@example.com");
        let row = store.get_comment("note-1", "c1").unwrap().unwrap();
        assert_eq!(row.author, "bob@example.com");
        assert_eq!(
            store
                .comment_author("note-1", "c1")
                .unwrap()
                .unwrap()
                .key
                .as_deref(),
            Some("account:u-bob")
        );

        // The same holds for a reply.
        let reply = CommentChange::reply(
            "note-1",
            2,
            CommentRecord::reply("c2", "c1", "reply", "alice", 0),
        );
        let change = prepare_comment_change(&reply, "bob@example.com").unwrap();
        let stored = store_comment_op(&store, "note-1", &change, &ident, 11)
            .unwrap()
            .unwrap();
        assert_eq!(stored.author, "bob@example.com");
        assert_eq!(
            store.get_comment("note-1", "c2").unwrap().unwrap().author,
            "bob@example.com"
        );
    }

    /// N89: a resolve/delete from another identity is refused and never
    /// rewrites the row; the author's own operation goes through, and replying
    /// to somebody else's thread is still fine.
    #[test]
    fn only_the_author_may_resolve_or_delete_but_anyone_may_reply() {
        let store = Store::open_in_memory().unwrap();
        let alice = CommentIdentity {
            key: "share:s1:alice".to_string(),
            author: "alice".to_string(),
        };
        let bob = CommentIdentity {
            key: "share:s1:bob".to_string(),
            author: "bob".to_string(),
        };
        let created = CommentChange::create(
            "note-1",
            1,
            CommentRecord::root("c1", vec![1], "正文", "alice 的评论", "alice", 0),
        );
        store_comment_op(&store, "note-1", &created, &alice, 10)
            .unwrap()
            .unwrap();

        // bob may reply to alice's thread…
        let reply = CommentChange::reply(
            "note-1",
            2,
            CommentRecord::reply("c2", "c1", "收到", "bob", 0),
        );
        store_comment_op(&store, "note-1", &reply, &bob, 11)
            .unwrap()
            .unwrap();
        assert_eq!(
            store.get_comment("note-1", "c2").unwrap().unwrap().author,
            "bob"
        );

        // …but may neither resolve nor delete alice's comment.
        let refused_resolve = store_comment_op(
            &store,
            "note-1",
            &CommentChange::resolve("note-1", 3, "c1", true),
            &bob,
            12,
        )
        .unwrap();
        assert_eq!(refused_resolve, Err(COMMENT_NOT_OWNER));
        let refused_delete = store_comment_op(
            &store,
            "note-1",
            &CommentChange::delete("note-1", 4, "c1"),
            &bob,
            13,
        )
        .unwrap();
        assert_eq!(refused_delete, Err(COMMENT_NOT_OWNER));

        // Nothing changed and the author is still alice.
        let untouched = store.get_comment("note-1", "c1").unwrap().unwrap();
        assert!(!untouched.resolved);
        assert!(!untouched.deleted);
        assert_eq!(untouched.author, "alice");
        assert_eq!(untouched.updated_at_ms, 10);

        // The author herself may resolve and then delete it.
        let own_resolve = store_comment_op(
            &store,
            "note-1",
            &CommentChange::resolve("note-1", 5, "c1", true),
            &alice,
            14,
        )
        .unwrap()
        .unwrap();
        assert!(own_resolve.resolved);
        let own_delete = store_comment_op(
            &store,
            "note-1",
            &CommentChange::delete("note-1", 6, "c1"),
            &alice,
            15,
        )
        .unwrap()
        .unwrap();
        assert!(own_delete.deleted);
        assert_eq!(own_delete.author, "alice");
    }

    /// N89 migration path: a row stored before the identity column existed has
    /// no key, so ownership falls back to the author name the session posts as.
    #[test]
    fn a_legacy_row_without_a_key_falls_back_to_the_author_name() {
        let store = Store::open_in_memory().unwrap();
        let legacy = CommentRecord::root("old", vec![1], "正文", "旧评论", "alice", 5);
        assert!(store.insert_comment("note-1", &legacy, None).unwrap());
        let impostor = CommentIdentity {
            key: "account:u-bob".to_string(),
            author: "bob@example.com".to_string(),
        };
        // The account's stored author name is its email, not the key.
        assert_eq!(
            store_comment_op(
                &store,
                "note-1",
                &CommentChange::resolve("note-1", 1, "old", true),
                &impostor,
                6,
            )
            .unwrap(),
            Err(COMMENT_NOT_OWNER)
        );
        // A session whose display name matches the legacy author is accepted.
        let legacy_author = CommentIdentity {
            key: "share:s9:alice".to_string(),
            author: "alice".to_string(),
        };
        let resolved = store_comment_op(
            &store,
            "note-1",
            &CommentChange::resolve("note-1", 2, "old", true),
            &legacy_author,
            7,
        )
        .unwrap()
        .unwrap();
        assert!(resolved.resolved);
        // The fallback never writes the key: the row stays legacy.
        assert_eq!(
            store.comment_author("note-1", "old").unwrap().unwrap().key,
            None
        );
    }
}
