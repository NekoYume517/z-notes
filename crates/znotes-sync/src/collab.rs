//! Real-time collaboration on top of the N28/N29 sync protocol.
//!
//! This module is the pure-logic half of N32: presence and coloured cursors,
//! comment threads anchored into the document text, reconnect reconciliation
//! and the read-only gate. It deliberately contains **no network stack**; the
//! server (`apps/server/src/collab.rs`) and the desktop client layer above it
//! only move the bytes produced here.
//!
//! # Reusing the sync protocol
//!
//! Document updates are *not* re-invented. A comment edit is an ordinary `yrs`
//! update stored as a root map (`"comments"`) inside the same document as the
//! note body, so it travels as [`SyncMessage::Update`] and catches up with a
//! [`SyncMessage::Ack`] state vector — exactly the N28/N29 framing, state
//! vectors and `postcard` codec. What this module adds is a small envelope for
//! the *ephemeral* parts that must never be persisted (who is online, where
//! their cursor is):
//!
//! ```text
//! CollabMessage::Sync(SyncMessage)   // unmodified document sync
//! CollabMessage::Join / Welcome      // room membership + catch-up bootstrap
//! CollabMessage::Presence            // cursor / selection, never stored
//! CollabMessage::Leave               // departure notice
//! CollabMessage::Commit              // an identified document update (client → server)
//! CollabMessage::CommitAck           // the acknowledgement of exactly that update
//! CollabMessage::Comment             // one comment operation, server-arbitrated (N87)
//! CollabMessage::CommentSnapshot     // the stored comments after `Welcome` (N87)
//! ```
//!
//! The whole envelope is still `postcard`-encoded; no second document-sync
//! format exists.
//!
//! # Comments: the server-authoritative channel (N87)
//!
//! A comment is **not** a document update. Sending one as an application payload
//! inside [`CollabMessage::Commit`] makes the server try to parse it as a `yrs`
//! update, reject it (`1008 update rejected`) and close the socket. Comments
//! therefore have their own appended envelope variants:
//!
//! * a client sends [`CollabMessage::Comment`] with a [`CommentChange`] operation
//!   (create / reply / resolve / delete);
//! * the server validates it against the caller's live permission, writes the
//!   row into its own store and broadcasts the **canonical record** — including
//!   to the author, whose copy then carries the server timestamp;
//! * after `Welcome` (and after every catch-up) the server sends the whole
//!   visible comment list as [`CollabMessage::CommentSnapshot`], so a reconnected
//!   client rebuilds the panel without replaying operations.
//!
//! Comment operations are never queued for retry: a rejected operation closes
//! the socket with `1008`, and the client sends it exactly once. The local
//! comment replica is therefore a mirror of the server, not a CRDT that could
//! diverge.
//!
//! # Anchors
//!
//! [`CommentRecord::anchor`] is opaque bytes chosen by the author. The desktop
//! editor stores the ProseMirror document position of the commented text and
//! moves it through each local transaction mapping (and through the text-based
//! remap when a remote edit is folded in), so a thread follows its sentence
//! while the document changes. The server never interprets those bytes; the
//! [`CommentRecord::section`] label is the human context quoted in the panel and
//! stays meaningful even when the anchored text itself was deleted.
//!
//! The older in-document replica ([`create_comment`] and friends, rooted in the
//! `"comments"` map) is kept for the pure CRDT model and its tests; it is not
//! the transport the server accepts.
//!
//! # Read-only links
//!
//! [`CollabRole`] and [`frame_allowed`] are the client-side mirror of the
//! server rule: a read-only share may join, move its cursor and leave, but may
//! never send a [`SyncMessage::Update`] or a [`CollabMessage::Comment`] (and
//! therefore never create, reply to or resolve a comment).

use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use thiserror::Error;
use yrs::updates::decoder::Decode;
use yrs::updates::encoder::Encode;
use yrs::{Any, Assoc, Doc, IndexedSequence, Map, Out, ReadTxn, StickyIndex, Text, Transact};

use crate::doc::{DocError, DocRegistry, DEFAULT_TEXT_FIELD};
use crate::protocol::{Ack, SyncMessage, UpdateMessage};

/// Version of the collaboration envelope. Independent of the document sync
/// protocol version: the envelope may grow without breaking synchronisation,
/// which stays governed by [`crate::protocol::PROTOCOL_VERSION`].
pub const COLLAB_VERSION: u16 = 1;

/// How long a presence entry stays valid without a heartbeat, in milliseconds.
/// A live client refreshes its cursor while typing; a crashed tab disappears
/// from everyone else's view after this window.
pub const PRESENCE_TTL_MS: u64 = 30_000;

/// Root map inside the document that holds comment records. Keeping comments in
/// the note's own `yrs` document means they replicate, persist and merge with
/// exactly the same update pipeline as the body text.
pub const COMMENT_MAP: &str = "comments";

/// Stable palette for remote cursors. Colours are assigned from the client id
/// so every peer sees the same person in the same colour, on every device.
pub const CURSOR_COLORS: [&str; 8] = [
    "#e5484d", "#f76b15", "#ffb224", "#46a758", "#12a594", "#0091ff", "#6e56cf", "#d6409f",
];

/// Maximum accepted comment body length (characters).
pub const MAX_COMMENT_BODY: usize = 10_000;
/// Maximum accepted display name length (characters).
pub const MAX_DISPLAY_NAME: usize = 64;
/// Maximum accepted comment id length.
pub const MAX_COMMENT_ID: usize = 128;
/// Maximum accepted section label length (characters).
pub const MAX_SECTION_LABEL: usize = 120;

/// Errors raised by the collaboration model.
#[derive(Debug, Error)]
pub enum CollabError {
    /// A document operation failed.
    #[error(transparent)]
    Doc(#[from] DocError),
    /// A `postcard` (de)serialisation failure.
    #[error("collab codec error: {0}")]
    Codec(String),
    /// The addressed comment / document does not exist.
    #[error("not found: {0}")]
    NotFound(String),
    /// The message or comment payload is malformed or out of bounds.
    #[error("invalid collaboration payload: {0}")]
    Invalid(String),
    /// The caller tried to write with a read-only role.
    #[error("read-only collaboration sessions cannot write")]
    ReadOnly,
}

// ---------------------------------------------------------------------------
// Wire envelope
// ---------------------------------------------------------------------------

/// Cursor / selection of one collaborator.
///
/// Both ends are [`StickyIndex`] bytes so the position survives edits made by
/// other replicas between the cursor being sent and being rendered. An empty
/// `anchor`/`head` pair means "no cursor" (selection collapsed is still two
/// equal indices).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CursorPosition {
    pub anchor: Vec<u8>,
    pub head: Vec<u8>,
}

impl CursorPosition {
    pub fn new(anchor: Vec<u8>, head: Vec<u8>) -> Self {
        Self { anchor, head }
    }
}

/// Join a collaboration room. Carries the state vector the client already has,
/// so the server answers with the missing diff only — the same catch-up rule as
/// the document sync protocol.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Join {
    pub protocol_version: u16,
    pub doc_id: String,
    pub client_id: u64,
    pub display_name: String,
    pub state_vector: Vec<u8>,
    /// Presence epoch the client last observed. A changed epoch means the
    /// client must discard stale remote cursors and ask for a fresh snapshot.
    pub resume_epoch: Option<u64>,
}

impl Join {
    pub fn new(
        doc_id: impl Into<String>,
        client_id: u64,
        display_name: impl Into<String>,
        state_vector: Vec<u8>,
        resume_epoch: Option<u64>,
    ) -> Self {
        Self {
            protocol_version: COLLAB_VERSION,
            doc_id: doc_id.into(),
            client_id,
            display_name: display_name.into(),
            state_vector,
            resume_epoch,
        }
    }

    pub fn is_compatible(&self) -> bool {
        self.protocol_version == COLLAB_VERSION
    }
}

/// Server's answer to [`Join`]: the room epoch, everyone currently online and
/// the server state vector. The missing document diff follows as an ordinary
/// [`SyncMessage::Update`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Welcome {
    pub protocol_version: u16,
    pub doc_id: String,
    pub epoch: u64,
    pub online: Vec<PresenceUpdate>,
    pub state_vector: Vec<u8>,
}

impl Welcome {
    pub fn new(
        doc_id: impl Into<String>,
        epoch: u64,
        online: Vec<PresenceUpdate>,
        state_vector: Vec<u8>,
    ) -> Self {
        Self {
            protocol_version: COLLAB_VERSION,
            doc_id: doc_id.into(),
            epoch,
            online,
            state_vector,
        }
    }

    pub fn is_compatible(&self) -> bool {
        self.protocol_version == COLLAB_VERSION
    }
}

/// One collaborator's live state. `at_ms` is a wall clock used only for expiry;
/// presence is never stored in the document.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PresenceUpdate {
    pub doc_id: String,
    pub client_id: u64,
    pub display_name: String,
    /// Hex colour. The server re-derives this from `client_id` so peers cannot
    /// claim another person's colour.
    pub color: String,
    pub cursor: Option<CursorPosition>,
    /// Human-readable paragraph/section the user is editing, so the server can
    /// answer "who is editing which part" without inspecting the CRDT.
    pub section: String,
    pub at_ms: u64,
}

impl PresenceUpdate {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        doc_id: impl Into<String>,
        client_id: u64,
        display_name: impl Into<String>,
        color: impl Into<String>,
        cursor: Option<CursorPosition>,
        section: impl Into<String>,
        at_ms: u64,
    ) -> Self {
        Self {
            doc_id: doc_id.into(),
            client_id,
            display_name: display_name.into(),
            color: color.into(),
            cursor,
            section: section.into(),
            at_ms,
        }
    }

    /// Apply the server-authoritative colour and clamp the user-controlled
    /// strings. Idempotent; safe to call on both sides.
    #[must_use]
    pub fn normalized(mut self, now_ms: u64) -> Self {
        self.color = cursor_color(self.client_id);
        self.display_name = clamp_chars(&self.display_name, MAX_DISPLAY_NAME);
        self.section = clamp_chars(&self.section, MAX_SECTION_LABEL);
        self.at_ms = now_ms;
        self
    }
}

/// Departure notice for one client.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Leave {
    pub doc_id: String,
    pub client_id: u64,
}

impl Leave {
    pub fn new(doc_id: impl Into<String>, client_id: u64) -> Self {
        Self {
            doc_id: doc_id.into(),
            client_id,
        }
    }
}

/// One client update carrying a per-connection sequence number.
///
/// `SyncMessage::Update` has no field for "which update is this", so a
/// `SyncMessage::Ack` cannot tell a reconnecting client *which* queued entry was
/// applied. This envelope variant adds an identifier without touching the frozen
/// N28 message: the server echoes `update_id` in [`CommitAck`] and the client
/// removes exactly that entry from its outbox. Variant order is append-only:
/// `Join=0 Welcome=1 Presence=2 Leave=3 Sync=4 Commit=5 CommitAck=6`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CommitUpdate {
    pub doc_id: String,
    /// Client-chosen identifier, only meaningful to that client.
    pub update_id: u64,
    pub update: Vec<u8>,
}

impl CommitUpdate {
    pub fn new(doc_id: impl Into<String>, update_id: u64, update: impl Into<Vec<u8>>) -> Self {
        Self {
            doc_id: doc_id.into(),
            update_id,
            update: update.into(),
        }
    }
}

/// Acknowledgement for exactly one [`CommitUpdate`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CommitAck {
    pub doc_id: String,
    pub update_id: u64,
    pub state_vector: Vec<u8>,
}

impl CommitAck {
    pub fn new(
        doc_id: impl Into<String>,
        update_id: u64,
        state_vector: impl Into<Vec<u8>>,
    ) -> Self {
        Self {
            doc_id: doc_id.into(),
            update_id,
            state_vector: state_vector.into(),
        }
    }
}

/// What one comment operation does. Postcard encodes the variant index, so the
/// order is pinned with the desktop codec: `Create=0 Reply=1 Resolve=2 Delete=3`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum CommentOpKind {
    /// A new thread root anchored into the document text.
    Create,
    /// A reply under an existing root (or reply).
    Reply,
    /// Mark a thread resolved / open again.
    Resolve,
    /// Soft-delete a comment (the tombstone stays stored).
    Delete,
}

/// One stored comment. Field order is pinned with `collabProtocol.ts`.
///
/// The server owns `created_at_ms`/`updated_at_ms`; for create/reply the
/// client's values are ignored and replaced on the way in. `deleted` is a
/// tombstone, not a physical delete, so a membership snapshot can never
/// resurrect a removed thread.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CommentRecord {
    pub id: String,
    /// `None` for a thread root; the root's id for a reply.
    pub parent_id: Option<String>,
    /// Opaque anchor bytes chosen by the author (the desktop editor stores the
    /// ProseMirror document position of the commented text). Empty on replies,
    /// which inherit their root's anchor.
    pub anchor: Vec<u8>,
    /// Human-readable paragraph/section the thread was placed in, quoted in the
    /// panel so a thread stays identifiable even after its text was deleted.
    pub section: String,
    /// Who wrote it, **assigned by the server** from the sending session (N87);
    /// the value a client puts in a frame is ignored.
    pub author: String,
    pub body: String,
    pub resolved: bool,
    pub deleted: bool,
    pub created_at_ms: u64,
    pub updated_at_ms: u64,
}

impl CommentRecord {
    /// A fresh root record (times are filled by the server).
    pub fn root(
        id: impl Into<String>,
        anchor: Vec<u8>,
        section: impl Into<String>,
        body: impl Into<String>,
        author: impl Into<String>,
        created_at_ms: u64,
    ) -> Self {
        Self {
            id: id.into(),
            parent_id: None,
            anchor,
            section: section.into(),
            author: author.into(),
            body: body.into(),
            resolved: false,
            deleted: false,
            created_at_ms,
            updated_at_ms: created_at_ms,
        }
    }

    /// A reply record; `anchor` stays empty and is inherited from the root.
    pub fn reply(
        id: impl Into<String>,
        parent_id: impl Into<String>,
        body: impl Into<String>,
        author: impl Into<String>,
        created_at_ms: u64,
    ) -> Self {
        Self {
            id: id.into(),
            parent_id: Some(parent_id.into()),
            anchor: Vec::new(),
            section: String::new(),
            author: author.into(),
            body: body.into(),
            resolved: false,
            deleted: false,
            created_at_ms,
            updated_at_ms: created_at_ms,
        }
    }

    /// Clamp every user-controlled string and reject ids/bodies outside the
    /// shared limits. Idempotent; the server applies this before storing.
    pub fn sanitized(self) -> Result<Self, CollabError> {
        validate_id(&self.id)?;
        if let Some(parent) = &self.parent_id {
            validate_id(parent)?;
        }
        let body = self.body.trim().to_string();
        let length = body.chars().count();
        if length == 0 {
            return Err(CollabError::Invalid("comment body is empty".into()));
        }
        if length > MAX_COMMENT_BODY {
            return Err(CollabError::Invalid(format!(
                "comment body exceeds {MAX_COMMENT_BODY} characters"
            )));
        }
        let author = self.author.trim().to_string();
        Ok(Self {
            author: if author.is_empty() {
                "匿名".to_string()
            } else {
                clamp_chars(&author, MAX_DISPLAY_NAME)
            },
            section: clamp_chars(self.section.trim(), MAX_SECTION_LABEL),
            body,
            ..self
        })
    }

    /// Whether this record is a thread root.
    pub fn is_root(&self) -> bool {
        self.parent_id.is_none()
    }
}

/// One comment operation on the wire.
///
/// Client → server: `record` carries the fields the client chose (create/reply:
/// id, parent, anchor, section, body; resolve/delete: only `id` and the new
/// state). **`author` is never an input**: the server fills it from the
/// connection's own identity (an account's email, a share session's registered
/// display name, or the administrator label) and ignores whatever the frame
/// claims, so no client can post as somebody else. Server → client: `record` is
/// the **canonical stored row**, so every replica renders identical author,
/// timestamps and state.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CommentChange {
    pub doc_id: String,
    /// Client-chosen operation id; echoed so a test (or a log) can tell which
    /// send produced a broadcast. It is not an acknowledgement mechanism: the
    /// broadcast itself is the authoritative result.
    pub op_id: u64,
    pub kind: CommentOpKind,
    pub record: CommentRecord,
}

impl CommentChange {
    pub fn new(
        doc_id: impl Into<String>,
        op_id: u64,
        kind: CommentOpKind,
        record: CommentRecord,
    ) -> Self {
        Self {
            doc_id: doc_id.into(),
            op_id,
            kind,
            record,
        }
    }

    /// A create/root operation.
    pub fn create(doc_id: impl Into<String>, op_id: u64, record: CommentRecord) -> Self {
        Self::new(doc_id, op_id, CommentOpKind::Create, record)
    }

    /// A reply operation.
    pub fn reply(doc_id: impl Into<String>, op_id: u64, record: CommentRecord) -> Self {
        Self::new(doc_id, op_id, CommentOpKind::Reply, record)
    }

    /// A resolve (or reopen) operation addressing one existing comment.
    pub fn resolve(doc_id: impl Into<String>, op_id: u64, id: &str, resolved: bool) -> Self {
        Self::new(
            doc_id,
            op_id,
            CommentOpKind::Resolve,
            CommentRecord {
                resolved,
                ..CommentRecord::root(id, Vec::new(), "", "", "", 0)
            },
        )
    }

    /// A soft-delete operation addressing one existing comment.
    pub fn delete(doc_id: impl Into<String>, op_id: u64, id: &str) -> Self {
        Self::new(
            doc_id,
            op_id,
            CommentOpKind::Delete,
            CommentRecord {
                deleted: true,
                ..CommentRecord::root(id, Vec::new(), "", "", "", 0)
            },
        )
    }
}

/// The complete visible comment list of one document, sent after `Welcome` and
/// after every catch-up. Replacement semantics: the client drops its local
/// mirror and takes this list.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CommentSnapshot {
    pub doc_id: String,
    pub comments: Vec<CommentRecord>,
}

impl CommentSnapshot {
    pub fn new(doc_id: impl Into<String>, comments: Vec<CommentRecord>) -> Self {
        Self {
            doc_id: doc_id.into(),
            comments,
        }
    }
}

/// Collaboration envelope. Document traffic stays an unmodified
/// [`SyncMessage`] inside the `Sync` variant.
///
/// Variant order is append-only and pinned on both sides (`collabProtocol.ts`):
/// `Join=0 Welcome=1 Presence=2 Leave=3 Sync=4 Commit=5 CommitAck=6 Comment=7
/// CommentSnapshot=8`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum CollabMessage {
    Join(Join),
    Welcome(Welcome),
    Presence(PresenceUpdate),
    Leave(Leave),
    Sync(SyncMessage),
    /// Identified update (client → server); not part of the N28 `SyncMessage`.
    Commit(CommitUpdate),
    /// Acknowledgement of one [`CollabMessage::Commit`] by its `update_id`.
    CommitAck(CommitAck),
    /// One comment operation (client → server) or its canonical, stored result
    /// (server → every subscriber, author included).
    Comment(CommentChange),
    /// Every visible comment of the document, sent after `Welcome` so a
    /// reconnecting client can replace its local mirror.
    CommentSnapshot(CommentSnapshot),
}

impl CollabMessage {
    /// Convenience constructor for a document update.
    pub fn update(doc_id: impl Into<String>, update: impl Into<Vec<u8>>) -> Self {
        CollabMessage::Sync(SyncMessage::Update(UpdateMessage::new(
            doc_id,
            update.into(),
        )))
    }

    /// Convenience constructor for a state vector acknowledgement.
    pub fn ack(doc_id: impl Into<String>, state_vector: impl Into<Vec<u8>>) -> Self {
        CollabMessage::Sync(SyncMessage::Ack(Ack::new(doc_id, state_vector.into())))
    }

    /// Convenience constructor for an identified client update.
    pub fn commit(doc_id: impl Into<String>, update_id: u64, update: impl Into<Vec<u8>>) -> Self {
        CollabMessage::Commit(CommitUpdate::new(doc_id, update_id, update))
    }

    /// Convenience constructor for the acknowledgement of one identified update.
    pub fn commit_ack(
        doc_id: impl Into<String>,
        update_id: u64,
        state_vector: impl Into<Vec<u8>>,
    ) -> Self {
        CollabMessage::CommitAck(CommitAck::new(doc_id, update_id, state_vector))
    }

    /// Convenience constructor for one comment operation.
    pub fn comment(change: CommentChange) -> Self {
        CollabMessage::Comment(change)
    }

    /// Convenience constructor for the comment snapshot of `doc_id`.
    pub fn comment_snapshot(
        doc_id: impl Into<String>,
        comments: Vec<CommentRecord>,
    ) -> Self {
        CollabMessage::CommentSnapshot(CommentSnapshot::new(doc_id, comments))
    }

    /// The document this frame is about, if any.
    pub fn doc_id(&self) -> Option<&str> {
        match self {
            CollabMessage::Join(join) => Some(join.doc_id.as_str()),
            CollabMessage::Welcome(welcome) => Some(welcome.doc_id.as_str()),
            CollabMessage::Presence(presence) => Some(presence.doc_id.as_str()),
            CollabMessage::Leave(leave) => Some(leave.doc_id.as_str()),
            CollabMessage::Commit(commit) => Some(commit.doc_id.as_str()),
            CollabMessage::CommitAck(ack) => Some(ack.doc_id.as_str()),
            CollabMessage::Comment(change) => Some(change.doc_id.as_str()),
            CollabMessage::CommentSnapshot(snapshot) => Some(snapshot.doc_id.as_str()),
            CollabMessage::Sync(SyncMessage::Hello(hello)) => Some(hello.doc_id.as_str()),
            CollabMessage::Sync(SyncMessage::Subscribe(subscribe)) => {
                Some(subscribe.doc_id.as_str())
            }
            CollabMessage::Sync(SyncMessage::Update(update)) => Some(update.doc_id.as_str()),
            CollabMessage::Sync(SyncMessage::Ack(ack)) => Some(ack.doc_id.as_str()),
            CollabMessage::Sync(SyncMessage::Ping { .. } | SyncMessage::Pong { .. }) => None,
        }
    }
}

/// Encode a collaboration frame with the same `postcard` codec as the document
/// protocol.
pub fn encode_message(message: &CollabMessage) -> Result<Vec<u8>, CollabError> {
    postcard::to_allocvec(message).map_err(|e| CollabError::Codec(e.to_string()))
}

/// Decode a collaboration frame.
pub fn decode_message(bytes: &[u8]) -> Result<CollabMessage, CollabError> {
    postcard::from_bytes(bytes).map_err(|e| CollabError::Codec(e.to_string()))
}

// ---------------------------------------------------------------------------
// Roles
// ---------------------------------------------------------------------------

/// What a collaboration session may do. Derived from the share permission, or
/// `Writer` for an authenticated owner / administrator.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CollabRole {
    ReadOnly,
    Writer,
}

impl CollabRole {
    pub fn from_can_write(can_write: bool) -> Self {
        if can_write {
            CollabRole::Writer
        } else {
            CollabRole::ReadOnly
        }
    }

    pub fn can_write(self) -> bool {
        matches!(self, CollabRole::Writer)
    }
}

/// Whether `role` may send `message`.
///
/// Presence, join, leave, ping/pong and state-vector traffic are allowed to
/// everyone; an `Update`, an identified `Commit` and every comment operation
/// mutate the document and therefore require a writer. A comment *snapshot* is
/// server-to-client only, so no client — read-only or writer — may send one.
pub fn frame_allowed(role: CollabRole, message: &CollabMessage) -> bool {
    match message {
        CollabMessage::Sync(SyncMessage::Update(_)) | CollabMessage::Commit(_) => role.can_write(),
        CollabMessage::Comment(_) => role.can_write(),
        CollabMessage::CommentSnapshot(_) => false,
        _ => true,
    }
}

// ---------------------------------------------------------------------------
// Colours
// ---------------------------------------------------------------------------

/// Deterministic cursor colour for `client_id`.
///
/// Uses a splitmix64 finaliser so nearby client ids do not all land on the same
/// palette entry. The same function is implemented in
/// `apps/desktop/src/lib/features/collab/collabModel.ts`; both sides must agree
/// or a user would change colour between devices.
pub fn cursor_color(client_id: u64) -> String {
    let mut x = client_id.wrapping_add(0x9e37_79b9_7f4a_7c15);
    x = (x ^ (x >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
    x = (x ^ (x >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
    x ^= x >> 31;
    CURSOR_COLORS[(x % CURSOR_COLORS.len() as u64) as usize].to_string()
}

// ---------------------------------------------------------------------------
// Presence room
// ---------------------------------------------------------------------------

/// In-memory presence for one document. Nothing here is persisted; the server
/// keeps one room per live document and the client keeps a mirror of it.
#[derive(Debug)]
pub struct PresenceRoom {
    epoch: u64,
    clients: HashMap<u64, PresenceUpdate>,
}

impl PresenceRoom {
    pub fn new(epoch: u64) -> Self {
        Self {
            epoch,
            clients: HashMap::new(),
        }
    }

    pub fn epoch(&self) -> u64 {
        self.epoch
    }

    /// Register or refresh a client. Returns the normalised record (server
    /// colour, clamped strings, fresh timestamp).
    pub fn join(&mut self, presence: PresenceUpdate, now_ms: u64) -> PresenceUpdate {
        let presence = presence.normalized(now_ms);
        self.clients.insert(presence.client_id, presence.clone());
        presence
    }

    /// Remove a client; returns its last state so callers can announce it.
    pub fn leave(&mut self, client_id: u64) -> Option<PresenceUpdate> {
        self.clients.remove(&client_id)
    }

    /// Everyone currently online, sorted by client id for a stable UI order.
    pub fn online(&self) -> Vec<PresenceUpdate> {
        let mut all: Vec<_> = self.clients.values().cloned().collect();
        all.sort_by_key(|presence| presence.client_id);
        all
    }

    /// Who is editing which section: `(client_id, section)` for every someone.
    pub fn editors(&self) -> Vec<(u64, String)> {
        self.online()
            .into_iter()
            .map(|presence| (presence.client_id, presence.section))
            .collect()
    }

    /// Drop entries older than `ttl_ms`. Returns the client ids removed so the
    /// caller can broadcast a `Leave` for each.
    pub fn prune(&mut self, now_ms: u64, ttl_ms: u64) -> Vec<u64> {
        let mut expired: Vec<u64> = self
            .clients
            .iter()
            .filter(|(_, presence)| now_ms.saturating_sub(presence.at_ms) > ttl_ms)
            .map(|(id, _)| *id)
            .collect();
        expired.sort_unstable();
        for id in &expired {
            self.clients.remove(id);
        }
        expired
    }
}

// ---------------------------------------------------------------------------
// Anchors
// ---------------------------------------------------------------------------

fn text_of(doc: &Doc) -> yrs::TextRef {
    doc.get_or_insert_text(DEFAULT_TEXT_FIELD)
}

/// Encode the document position `index` as a sticky anchor.
///
/// `index` is a UTF-16 code-unit offset (the unit the editor uses). The caller
/// may anchor at the end of the text as well as between characters.
pub fn encode_anchor(
    registry: &DocRegistry,
    doc_id: &str,
    index: u32,
) -> Result<Vec<u8>, CollabError> {
    let doc = registry
        .get(doc_id)
        .ok_or_else(|| CollabError::NotFound(doc_id.to_string()))?;
    let text = text_of(doc);
    let txn = doc.transact();
    if index > text.len(&txn) {
        return Err(CollabError::Invalid(format!(
            "anchor index {index} is past the end of document `{doc_id}`"
        )));
    }
    let sticky = text
        .sticky_index(&txn, index, Assoc::After)
        .ok_or_else(|| CollabError::Invalid("could not create a sticky anchor".into()))?;
    Ok(sticky.encode_v1())
}

/// Resolve a sticky anchor against the **current** document text.
///
/// Returns `None` when the anchored character was deleted or the anchor is from
/// a document that no longer contains it; the comment then has no visible spot
/// but remains readable.
pub fn resolve_anchor(
    registry: &DocRegistry,
    doc_id: &str,
    anchor: &[u8],
) -> Result<Option<u32>, CollabError> {
    if anchor.is_empty() {
        return Ok(None);
    }
    let doc = registry
        .get(doc_id)
        .ok_or_else(|| CollabError::NotFound(doc_id.to_string()))?;
    let sticky = StickyIndex::decode_v1(anchor)
        .map_err(|e| CollabError::Invalid(format!("anchor decode failed: {e}")))?;
    let txn = doc.transact();
    Ok(sticky.get_offset(&txn).map(|offset| offset.index))
}

/// Two cursor ends encoded in one call, so a selection is anchored at one
/// document state.
pub fn encode_cursor(
    registry: &DocRegistry,
    doc_id: &str,
    anchor: u32,
    head: u32,
) -> Result<CursorPosition, CollabError> {
    Ok(CursorPosition::new(
        encode_anchor(registry, doc_id, anchor)?,
        encode_anchor(registry, doc_id, head)?,
    ))
}

/// Resolve both ends of a remote cursor.
pub fn resolve_cursor(
    registry: &DocRegistry,
    doc_id: &str,
    cursor: &CursorPosition,
) -> Result<Option<(u32, u32)>, CollabError> {
    let Some(anchor) = resolve_anchor(registry, doc_id, &cursor.anchor)? else {
        return Ok(None);
    };
    let Some(head) = resolve_anchor(registry, doc_id, &cursor.head)? else {
        return Ok(None);
    };
    Ok(Some((anchor, head)))
}

/// A short label for the paragraph containing `index`: the first non-empty line
/// around the position, clipped for display and to keep presence frames small.
pub fn section_label(text: &str, index: u32) -> String {
    let target = index as usize;
    let mut offset = 0usize;
    for line in text.split('\n') {
        let len = line.chars().count();
        if offset + len >= target {
            let label = line.trim();
            if label.is_empty() {
                return "正文".to_string();
            }
            return clamp_chars(label, 24);
        }
        offset += len + 1;
    }
    "正文".to_string()
}

// ---------------------------------------------------------------------------
// Comments
// ---------------------------------------------------------------------------

/// One comment or reply. `parent_id` is `None` for a thread root.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Comment {
    pub id: String,
    pub parent_id: Option<String>,
    /// Sticky anchor bytes of the thread root. Empty for replies, which inherit
    /// their parent's anchor.
    pub anchor: Vec<u8>,
    pub body: String,
    pub author: String,
    pub created_at_ms: u64,
    pub resolved: bool,
    pub deleted: bool,
}

impl Comment {
    /// A root comment attached at `anchor`.
    pub fn root(
        id: impl Into<String>,
        anchor: Vec<u8>,
        body: impl Into<String>,
        author: impl Into<String>,
        created_at_ms: u64,
    ) -> Self {
        Self {
            id: id.into(),
            parent_id: None,
            anchor,
            body: body.into(),
            author: author.into(),
            created_at_ms,
            resolved: false,
            deleted: false,
        }
    }

    /// A reply to `parent_id`; no anchor of its own.
    pub fn reply(
        id: impl Into<String>,
        parent_id: impl Into<String>,
        body: impl Into<String>,
        author: impl Into<String>,
        created_at_ms: u64,
    ) -> Self {
        Self {
            id: id.into(),
            parent_id: Some(parent_id.into()),
            anchor: Vec::new(),
            body: body.into(),
            author: author.into(),
            created_at_ms,
            resolved: false,
            deleted: false,
        }
    }

    fn validate(&self) -> Result<(), CollabError> {
        validate_id(&self.id)?;
        if let Some(parent) = &self.parent_id {
            validate_id(parent)?;
        }
        let body_len = self.body.chars().count();
        if body_len == 0 {
            return Err(CollabError::Invalid("comment body is empty".into()));
        }
        if body_len > MAX_COMMENT_BODY {
            return Err(CollabError::Invalid(format!(
                "comment body exceeds {MAX_COMMENT_BODY} characters"
            )));
        }
        if self.author.trim().is_empty() {
            return Err(CollabError::Invalid("comment author is empty".into()));
        }
        Ok(())
    }
}

/// The incremental document update produced by a comment operation. Send
/// [`CommentUpdate::sync_message`] through the existing sync session; apply
/// [`CommentUpdate::update`] to every other replica.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommentUpdate {
    pub doc_id: String,
    pub update: Vec<u8>,
    pub state_vector: Vec<u8>,
    pub comment: Comment,
}

impl CommentUpdate {
    /// The frame to hand to the sync transport.
    pub fn sync_message(&self) -> SyncMessage {
        SyncMessage::Update(UpdateMessage::new(&self.doc_id, self.update.clone()))
    }
}

fn comment_map(doc: &Doc) -> yrs::MapRef {
    doc.get_or_insert_map(COMMENT_MAP)
}

fn read_comments(doc: &Doc) -> Result<Vec<Comment>, CollabError> {
    let map = comment_map(doc);
    let txn = doc.transact();
    let mut out = Vec::new();
    for (key, value) in map.iter(&txn) {
        let Out::Any(Any::Buffer(bytes)) = value else {
            continue;
        };
        let comment: Comment = postcard::from_bytes(&bytes)
            .map_err(|e| CollabError::Invalid(format!("comment `{key}` decode failed: {e}")))?;
        out.push(comment);
    }
    out.sort_by(|a, b| {
        a.created_at_ms
            .cmp(&b.created_at_ms)
            .then_with(|| a.id.cmp(&b.id))
    });
    Ok(out)
}

fn read_comment(doc: &Doc, id: &str) -> Result<Option<Comment>, CollabError> {
    let map = comment_map(doc);
    let txn = doc.transact();
    match map.get(&txn, id) {
        Some(Out::Any(Any::Buffer(bytes))) => postcard::from_bytes(&bytes)
            .map(Some)
            .map_err(|e| CollabError::Invalid(format!("comment `{id}` decode failed: {e}"))),
        _ => Ok(None),
    }
}

fn write_comment(doc: &Doc, comment: &Comment) -> Result<(Vec<u8>, Vec<u8>), CollabError> {
    comment.validate()?;
    let map = comment_map(doc);
    let bytes = postcard::to_allocvec(comment).map_err(|e| CollabError::Codec(e.to_string()))?;
    let mut txn = doc.transact_mut();
    map.insert(&mut txn, comment.id.clone(), Any::Buffer(bytes.into()));
    let update = txn.encode_update_v1();
    let state_vector = txn.state_vector().encode_v1();
    Ok((update, state_vector))
}

fn require_doc<'a>(registry: &'a DocRegistry, doc_id: &str) -> Result<&'a Doc, CollabError> {
    registry
        .get(doc_id)
        .ok_or_else(|| CollabError::NotFound(doc_id.to_string()))
}

/// Every visible comment, oldest first. Deleted records are filtered out; their
/// tombstones stay in the document so deletion also replicates.
pub fn list_comments(registry: &DocRegistry, doc_id: &str) -> Result<Vec<Comment>, CollabError> {
    let doc = require_doc(registry, doc_id)?;
    Ok(read_comments(doc)?
        .into_iter()
        .filter(|comment| !comment.deleted)
        .collect())
}

/// All comments of one thread: the root followed by its replies.
pub fn thread(
    registry: &DocRegistry,
    doc_id: &str,
    root_id: &str,
) -> Result<Vec<Comment>, CollabError> {
    let all = list_comments(registry, doc_id)?;
    let mut replies: Vec<Comment> = all
        .iter()
        .filter(|comment| comment.parent_id.as_deref() == Some(root_id))
        .cloned()
        .collect();
    replies.sort_by(|a, b| {
        a.created_at_ms
            .cmp(&b.created_at_ms)
            .then_with(|| a.id.cmp(&b.id))
    });
    let root = all
        .into_iter()
        .find(|comment| comment.id == root_id && comment.parent_id.is_none())
        .ok_or_else(|| CollabError::NotFound(root_id.to_string()))?;
    let mut result = vec![root];
    result.extend(replies);
    Ok(result)
}

/// Create a root comment anchored at `anchor` (sticky bytes from
/// [`encode_anchor`]).
pub fn create_comment(
    registry: &DocRegistry,
    doc_id: &str,
    id: impl Into<String>,
    anchor: Vec<u8>,
    body: impl Into<String>,
    author: impl Into<String>,
    now_ms: u64,
) -> Result<CommentUpdate, CollabError> {
    let doc = require_doc(registry, doc_id)?;
    if anchor.is_empty() {
        return Err(CollabError::Invalid(
            "a root comment needs an anchor".into(),
        ));
    }
    // Reject malformed anchor bytes before they are persisted into the CRDT; an
    // anchor that no longer resolves (deleted character) is still accepted so a
    // thread survives the edit that removed its text.
    resolve_anchor(registry, doc_id, &anchor)?;
    let comment = Comment::root(id, anchor, body, author, now_ms);
    let (update, state_vector) = write_comment(doc, &comment)?;
    Ok(CommentUpdate {
        doc_id: doc_id.to_string(),
        update,
        state_vector,
        comment,
    })
}

/// Reply to an existing root or reply. Replies form a flat, time-ordered list
/// under the root; the parent must still exist.
pub fn reply_comment(
    registry: &DocRegistry,
    doc_id: &str,
    parent_id: &str,
    id: impl Into<String>,
    body: impl Into<String>,
    author: impl Into<String>,
    now_ms: u64,
) -> Result<CommentUpdate, CollabError> {
    let doc = require_doc(registry, doc_id)?;
    match read_comment(doc, parent_id)? {
        Some(parent) if !parent.deleted => {}
        _ => return Err(CollabError::NotFound(parent_id.to_string())),
    }
    let comment = Comment::reply(id, parent_id, body, author, now_ms);
    let (update, state_vector) = write_comment(doc, &comment)?;
    Ok(CommentUpdate {
        doc_id: doc_id.to_string(),
        update,
        state_vector,
        comment,
    })
}

/// Mark a thread resolved or open again. Resolution is stored on the thread
/// root and therefore replicates like any other field.
pub fn set_resolved(
    registry: &DocRegistry,
    doc_id: &str,
    id: &str,
    resolved: bool,
    now_ms: u64,
) -> Result<CommentUpdate, CollabError> {
    let doc = require_doc(registry, doc_id)?;
    let mut comment =
        read_comment(doc, id)?.ok_or_else(|| CollabError::NotFound(id.to_string()))?;
    if comment.deleted {
        return Err(CollabError::NotFound(id.to_string()));
    }
    comment.resolved = resolved;
    // Touch the timestamp only for tie-breaking; the creation order is kept by
    // `created_at_ms` on each individual record.
    let _ = now_ms;
    let (update, state_vector) = write_comment(doc, &comment)?;
    Ok(CommentUpdate {
        doc_id: doc_id.to_string(),
        update,
        state_vector,
        comment,
    })
}

/// Replace a comment's body (an edit, not a new comment).
pub fn edit_comment(
    registry: &DocRegistry,
    doc_id: &str,
    id: &str,
    body: impl Into<String>,
) -> Result<CommentUpdate, CollabError> {
    let doc = require_doc(registry, doc_id)?;
    let mut comment =
        read_comment(doc, id)?.ok_or_else(|| CollabError::NotFound(id.to_string()))?;
    if comment.deleted {
        return Err(CollabError::NotFound(id.to_string()));
    }
    comment.body = body.into();
    let (update, state_vector) = write_comment(doc, &comment)?;
    Ok(CommentUpdate {
        doc_id: doc_id.to_string(),
        update,
        state_vector,
        comment,
    })
}

/// Soft-delete a comment. Replies to a deleted parent remain readable but the
/// thread root stops being listed.
pub fn delete_comment(
    registry: &DocRegistry,
    doc_id: &str,
    id: &str,
) -> Result<CommentUpdate, CollabError> {
    let doc = require_doc(registry, doc_id)?;
    let mut comment =
        read_comment(doc, id)?.ok_or_else(|| CollabError::NotFound(id.to_string()))?;
    comment.deleted = true;
    let (update, state_vector) = write_comment(doc, &comment)?;
    Ok(CommentUpdate {
        doc_id: doc_id.to_string(),
        update,
        state_vector,
        comment,
    })
}

/// Deterministic comment id for a client: unique per replica and millisecond.
/// Two comments in the same millisecond need distinct ids, so callers that batch
/// should pass a monotonic `nonce` instead of `now_ms`.
pub fn comment_id(client_id: u64, nonce: u64) -> String {
    format!("c{client_id:x}-{nonce:x}")
}

fn validate_id(id: &str) -> Result<(), CollabError> {
    if id.is_empty() || id.len() > MAX_COMMENT_ID {
        return Err(CollabError::Invalid(format!(
            "comment id must be 1..={MAX_COMMENT_ID} characters"
        )));
    }
    if !id
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b':'))
    {
        return Err(CollabError::Invalid(
            "comment id may only contain letters, digits, '-', '_' and ':'".into(),
        ));
    }
    Ok(())
}

fn clamp_chars(value: &str, max: usize) -> String {
    let mut out = String::new();
    for ch in value.chars().take(max) {
        out.push(ch);
    }
    out
}

/// Whether a comment id is acceptable (letters, digits, `-`, `_`, `:`).
pub fn valid_comment_id(id: &str) -> bool {
    validate_id(id).is_ok()
}

// ---------------------------------------------------------------------------
// Reconnect
// ---------------------------------------------------------------------------

/// What a reconnecting client must do after the server's `Welcome`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReconnectPlan {
    /// Always send the local state vector so the server can reply with only the
    /// missing diff: no lost edits, and re-sending known updates is a no-op in
    /// the CRDT.
    pub state_vector: Vec<u8>,
    /// The presence epoch changed (server restart / new room): drop every stale
    /// remote cursor before rendering, then rebuild from `Welcome.online`.
    pub drop_presence: bool,
}

/// Decide how to resume a session. `last_epoch` is the epoch the client stored
/// with its last presence snapshot; `None` means "never seen one".
pub fn plan_reconnect(
    local_state_vector: Vec<u8>,
    last_epoch: Option<u64>,
    server_epoch: u64,
) -> ReconnectPlan {
    ReconnectPlan {
        state_vector: local_state_vector,
        drop_presence: last_epoch != Some(server_epoch),
    }
}

/// Merge the server's online snapshot with the presence a client already shows.
///
/// `Welcome.online` is authoritative: clients that are not in it are gone.
/// Locally known entries stay only when they are in the snapshot. The result is
/// sorted by client id.
pub fn merge_presence(
    local: &[PresenceUpdate],
    welcome: &[PresenceUpdate],
    self_client_id: u64,
) -> Vec<PresenceUpdate> {
    let _ = local; // kept in the signature for callers that diff for animation
    let mut merged: Vec<PresenceUpdate> = welcome
        .iter()
        .filter(|presence| presence.client_id != self_client_id)
        .cloned()
        .collect();
    merged.sort_by_key(|presence| presence.client_id);
    merged
}
#[cfg(test)]
mod tests {
    use super::*;

    fn seeded_doc(doc_id: &str, client_id: u64, text: &str) -> DocRegistry {
        let mut registry = DocRegistry::new();
        registry.create_with_client_id(doc_id, client_id);
        if !text.is_empty() {
            registry.append_text(doc_id, text).unwrap();
        }
        registry
    }

    fn catch_up(source: &DocRegistry, target: &DocRegistry, doc_id: &str) {
        target
            .apply_update(doc_id, &source.full_update(doc_id).unwrap())
            .unwrap();
    }

    fn presence(client_id: u64, section: &str) -> PresenceUpdate {
        PresenceUpdate::new(
            "note-1",
            client_id,
            format!("user-{client_id}"),
            "#000000",
            None,
            section,
            1_000,
        )
    }

    #[test]
    fn cursor_colour_is_stable_and_from_the_palette() {
        // Values pinned against the desktop counterpart
        // (`apps/desktop/src/lib/features/collab/collabModel.test.ts`).
        assert_eq!(cursor_color(0), "#d6409f");
        assert_eq!(cursor_color(1), "#f76b15");
        assert_eq!(cursor_color(2), "#6e56cf");
        assert_eq!(cursor_color(3), "#0091ff");
        assert_eq!(cursor_color(42), "#0091ff");
        assert_eq!(cursor_color(12345), "#e5484d");
        assert_eq!(cursor_color(999), "#12a594");
        for client_id in 0..2_000u64 {
            let colour = cursor_color(client_id);
            assert_eq!(colour, cursor_color(client_id));
            assert!(CURSOR_COLORS.contains(&colour.as_str()));
        }
        // The splitmix finaliser must not collapse consecutive ids onto one
        // palette slot.
        let distinct: std::collections::HashSet<_> = (0..16u64).map(cursor_color).collect();
        assert!(distinct.len() >= 4, "colours clump: {distinct:?}");
    }

    #[test]
    fn presence_join_update_leave_and_editor_map() {
        let mut room = PresenceRoom::new(7);
        assert_eq!(room.epoch(), 7);

        let joined = room.join(presence(1, "引言"), 1_500);
        assert_eq!(joined.color, cursor_color(1));
        assert_eq!(joined.at_ms, 1_500);
        room.join(presence(2, "正文"), 1_600);
        room.join(presence(3, "结论"), 1_700);

        let online = room.online();
        assert_eq!(
            online.iter().map(|p| p.client_id).collect::<Vec<_>>(),
            vec![1, 2, 3]
        );
        assert_eq!(
            room.editors(),
            vec![
                (1, "引言".to_string()),
                (2, "正文".to_string()),
                (3, "结论".to_string())
            ]
        );

        // A heartbeat updates the section in place instead of duplicating.
        room.join(presence(2, "正文第二段"), 2_000);
        assert_eq!(room.online().len(), 3);
        assert_eq!(room.editors()[1], (2, "正文第二段".to_string()));

        let left = room.leave(2).expect("client 2 was online");
        assert_eq!(left.client_id, 2);
        assert!(room.leave(2).is_none());
        assert_eq!(room.online().len(), 2);
    }

    #[test]
    fn presence_prunes_stale_clients() {
        let mut room = PresenceRoom::new(1);
        room.join(presence(1, "a"), 1_000);
        room.join(presence(2, "b"), 1_000);
        assert_eq!(
            room.prune(1_000 + PRESENCE_TTL_MS, PRESENCE_TTL_MS),
            Vec::<u64>::new()
        );
        assert_eq!(
            room.prune(1_001 + PRESENCE_TTL_MS, PRESENCE_TTL_MS),
            vec![1, 2]
        );
        assert!(room.online().is_empty());
    }

    #[test]
    fn section_label_reports_the_paragraph_being_edited() {
        let text = "# 标题\n\n第二段的内容\n末行";
        assert_eq!(section_label(text, 0), "# 标题");
        assert_eq!(section_label(text, 4), "# 标题");
        assert_eq!(section_label(text, 5), "正文");
        assert_eq!(section_label(text, 8), "第二段的内容");
        assert_eq!(section_label(text, 13), "末行");
        assert_eq!(section_label(text, 99), "正文");
        assert_eq!(section_label("", 0), "正文");
    }

    #[test]
    fn anchor_follows_text_when_another_replica_inserts_before_it() {
        let a = seeded_doc("note", 1, "hello world");
        let anchor = encode_anchor(&a, "note", 6).unwrap();
        assert_eq!(resolve_anchor(&a, "note", &anchor).unwrap(), Some(6));

        let b = seeded_doc("note", 2, "");
        catch_up(&a, &b, "note");
        let edit = b.insert_text("note", 0, "> ").unwrap();
        a.apply_update("note", &edit).unwrap();

        assert_eq!(resolve_anchor(&a, "note", &anchor).unwrap(), Some(8));
        assert_eq!(resolve_anchor(&b, "note", &anchor).unwrap(), Some(8));
    }

    #[test]
    fn anchor_at_end_stays_at_end_after_append() {
        let a = seeded_doc("note", 1, "abc");
        let anchor = encode_anchor(&a, "note", 3).unwrap();
        let edit = a.append_text("note", "def").unwrap();
        let b = seeded_doc("note", 2, "");
        catch_up(&a, &b, "note");
        b.apply_update("note", &edit).unwrap();
        assert_eq!(resolve_anchor(&b, "note", &anchor).unwrap(), Some(6));
    }

    #[test]
    fn anchor_out_of_bounds_is_rejected() {
        let a = seeded_doc("note", 1, "abc");
        let err = encode_anchor(&a, "note", 4).unwrap_err();
        assert!(matches!(err, CollabError::Invalid(_)));
        assert!(encode_anchor(&a, "does-not-exist", 0).is_err());
        // An empty anchor means "no position", not an error.
        assert_eq!(resolve_anchor(&a, "note", &[]).unwrap(), None);
    }

    #[test]
    fn cursor_ends_resolve_together_after_edits() {
        let a = seeded_doc("note", 1, "select this text");
        let cursor = encode_cursor(&a, "note", 0, 6).unwrap();
        assert_eq!(resolve_cursor(&a, "note", &cursor).unwrap(), Some((0, 6)));

        let b = seeded_doc("note", 2, "");
        catch_up(&a, &b, "note");
        let edit = b.insert_text("note", 0, ">> ").unwrap();
        a.apply_update("note", &edit).unwrap();
        assert_eq!(resolve_cursor(&a, "note", &cursor).unwrap(), Some((3, 9)));
    }

    #[test]
    fn comments_replicate_reply_and_resolve_across_devices() {
        let alice = seeded_doc("note", 1, "The launch is on Friday.");
        let bob = seeded_doc("note", 2, "");
        catch_up(&alice, &bob, "note");

        let anchor = encode_anchor(&alice, "note", 4).unwrap();
        let created = create_comment(
            &alice,
            "note",
            comment_id(1, 10),
            anchor,
            "Which timezone?",
            "alice",
            1_000,
        )
        .unwrap();
        assert_eq!(created.comment.parent_id, None);
        match created.sync_message() {
            SyncMessage::Update(update) => assert_eq!(update.doc_id, "note"),
            other => panic!("expected an update frame, got {other:?}"),
        }
        bob.apply_update("note", &created.update).unwrap();

        let on_bob = list_comments(&bob, "note").unwrap();
        assert_eq!(on_bob.len(), 1);
        assert_eq!(on_bob[0].body, "Which timezone?");
        assert_eq!(
            resolve_anchor(&bob, "note", &on_bob[0].anchor).unwrap(),
            Some(4)
        );

        let reply = reply_comment(
            &bob,
            "note",
            &on_bob[0].id,
            comment_id(2, 11),
            "CET, 10:00.",
            "bob",
            2_000,
        )
        .unwrap();
        alice.apply_update("note", &reply.update).unwrap();
        assert_eq!(thread(&alice, "note", &on_bob[0].id).unwrap().len(), 2);

        let resolved = set_resolved(&alice, "note", &on_bob[0].id, true, 3_000).unwrap();
        bob.apply_update("note", &resolved.update).unwrap();
        assert!(thread(&bob, "note", &on_bob[0].id).unwrap()[0].resolved);
    }

    #[test]
    fn concurrently_created_threads_merge_without_loss() {
        let base = seeded_doc("note", 1, "shared paragraph");
        let alice = seeded_doc("note", 2, "");
        let bob = seeded_doc("note", 3, "");
        catch_up(&base, &alice, "note");
        catch_up(&base, &bob, "note");

        let anchor = encode_anchor(&alice, "note", 0).unwrap();
        let from_alice = create_comment(
            &alice,
            "note",
            "c-alice",
            anchor.clone(),
            "A",
            "alice",
            1_000,
        )
        .unwrap();
        let from_bob = create_comment(&bob, "note", "c-bob", anchor, "B", "bob", 1_001).unwrap();

        alice.apply_update("note", &from_bob.update).unwrap();
        bob.apply_update("note", &from_alice.update).unwrap();

        for registry in [&alice, &bob] {
            let bodies: Vec<_> = list_comments(registry, "note")
                .unwrap()
                .into_iter()
                .map(|comment| comment.body)
                .collect();
            assert_eq!(bodies, vec!["A".to_string(), "B".to_string()]);
        }
    }

    #[test]
    fn resolution_and_edit_round_trip_after_catch_up() {
        let alice = seeded_doc("note", 1, "body");
        let anchor = encode_anchor(&alice, "note", 0).unwrap();
        create_comment(&alice, "note", "c1", anchor, "old", "alice", 10).unwrap();
        let edited = edit_comment(&alice, "note", "c1", "new").unwrap();
        assert_eq!(edited.comment.body, "new");

        let bob = seeded_doc("note", 2, "");
        catch_up(&alice, &bob, "note");
        assert_eq!(list_comments(&bob, "note").unwrap()[0].body, "new");
    }

    #[test]
    fn deleted_comments_disappear_but_replies_stay_readable() {
        let alice = seeded_doc("note", 1, "body");
        let anchor = encode_anchor(&alice, "note", 0).unwrap();
        create_comment(&alice, "note", "root", anchor, "root", "alice", 10).unwrap();
        reply_comment(&alice, "note", "root", "reply", "reply", "bob", 11).unwrap();
        let deleted = delete_comment(&alice, "note", "root").unwrap();
        assert!(deleted.comment.deleted);

        let visible = list_comments(&alice, "note").unwrap();
        assert_eq!(visible.len(), 1);
        assert_eq!(visible[0].id, "reply");
        assert!(thread(&alice, "note", "root").is_err());
        assert!(reply_comment(&alice, "note", "root", "late", "late", "bob", 12).is_err());
    }

    #[test]
    fn comment_validation_rejects_empty_and_oversized_payloads() {
        let alice = seeded_doc("note", 1, "body");
        let anchor = encode_anchor(&alice, "note", 0).unwrap();
        assert!(create_comment(&alice, "note", "ok", anchor.clone(), "", "alice", 1).is_err());
        let huge = "x".repeat(MAX_COMMENT_BODY + 1);
        assert!(create_comment(&alice, "note", "ok", anchor.clone(), huge, "alice", 1).is_err());
        assert!(
            create_comment(&alice, "note", "bad id", anchor.clone(), "hi", "alice", 1).is_err()
        );
        assert!(create_comment(&alice, "note", "ok", Vec::new(), "hi", "alice", 1).is_err());
        // Malformed sticky bytes must never reach the document.
        assert!(create_comment(
            &alice,
            "note",
            "bad-anchor",
            vec![3, 0, 0],
            "hi",
            "alice",
            1
        )
        .is_err());
        assert!(reply_comment(&alice, "note", "missing", "r1", "hi", "bob", 2).is_err());
    }

    #[test]
    fn read_only_sessions_can_watch_but_never_write() {
        let read_only = CollabRole::ReadOnly;
        let writer = CollabRole::Writer;

        assert!(!frame_allowed(
            read_only,
            &CollabMessage::update("note", vec![0u8])
        ));
        assert!(!frame_allowed(
            read_only,
            &CollabMessage::commit("note", 1, vec![0u8])
        ));
        assert!(frame_allowed(
            writer,
            &CollabMessage::commit("note", 1, vec![0u8])
        ));
        assert!(frame_allowed(
            read_only,
            &CollabMessage::Sync(SyncMessage::Hello(crate::protocol::Hello::new(
                "note",
                1,
                vec![]
            )))
        ));
        assert!(frame_allowed(
            read_only,
            &CollabMessage::Presence(presence(1, "body"))
        ));
        assert!(frame_allowed(
            read_only,
            &CollabMessage::Sync(SyncMessage::Ping { nonce: 9 })
        ));
        assert!(frame_allowed(
            read_only,
            &CollabMessage::Leave(Leave::new("note", 1))
        ));
        assert!(frame_allowed(
            read_only,
            &CollabMessage::Sync(SyncMessage::Ack(Ack::new("note", vec![])))
        ));
        assert!(frame_allowed(
            writer,
            &CollabMessage::update("note", vec![0u8])
        ));
        // N87: a comment operation is a writer-only frame; the snapshot is
        // server-to-client only, so nobody may send one.
        let comment = CollabMessage::comment(CommentChange::create(
            "note",
            1,
            CommentRecord::root("c1", vec![1], "正文", "hi", "alice", 1),
        ));
        assert!(!frame_allowed(read_only, &comment));
        assert!(frame_allowed(writer, &comment));
        assert!(!frame_allowed(
            read_only,
            &CollabMessage::comment(CommentChange::resolve(
                "note", 2, "c1", true
            ))
        ));
        assert!(!frame_allowed(
            writer,
            &CollabMessage::comment_snapshot("note", vec![])
        ));
        assert!(CollabRole::from_can_write(true).can_write());
        assert!(!CollabRole::from_can_write(false).can_write());
    }

    #[test]
    fn reconnect_uses_state_vectors_and_drops_stale_presence_on_new_epoch() {
        let state_vector = vec![1, 2, 3];
        let same = plan_reconnect(state_vector.clone(), Some(4), 4);
        assert_eq!(same.state_vector, state_vector);
        assert!(!same.drop_presence);

        let restarted = plan_reconnect(state_vector, Some(4), 5);
        assert!(restarted.drop_presence);
        let first_connect = plan_reconnect(Vec::new(), None, 9);
        assert!(first_connect.drop_presence);
    }

    #[test]
    fn welcome_snapshot_is_authoritative_and_excludes_self() {
        let local = vec![presence(1, "a"), presence(2, "b")];
        let welcome = vec![presence(2, "b"), presence(3, "c"), presence(1, "a")];
        let merged = merge_presence(&local, &welcome, 1);
        assert_eq!(
            merged.iter().map(|p| p.client_id).collect::<Vec<_>>(),
            vec![2, 3]
        );
    }

    #[test]
    fn collab_envelope_round_trips_through_postcard() {
        let frames = vec![
            CollabMessage::Join(Join::new("note", 1, "alice", vec![9], Some(3))),
            CollabMessage::Welcome(Welcome::new("note", 4, vec![presence(2, "b")], vec![7])),
            CollabMessage::Presence(PresenceUpdate::new(
                "note",
                2,
                "bob",
                "#fff",
                Some(CursorPosition::new(vec![1], vec![2])),
                "body",
                5,
            )),
            CollabMessage::Leave(Leave::new("note", 2)),
            CollabMessage::Sync(SyncMessage::Hello(crate::protocol::Hello::new(
                "note",
                3,
                vec![1],
            ))),
            CollabMessage::Sync(SyncMessage::Subscribe(crate::protocol::Subscribe::new(
                "note",
            ))),
            CollabMessage::update("note", vec![2, 3]),
            CollabMessage::ack("note", vec![4]),
            CollabMessage::commit("note", 17, vec![5, 6]),
            CollabMessage::commit_ack("note", 17, vec![7]),
            CollabMessage::comment(CommentChange::create(
                "note",
                3,
                CommentRecord::root(
                    "c1-1",
                    vec![0, 0, 0, 4],
                    "引言",
                    "这里需要补充",
                    "alice",
                    9,
                ),
            )),
            CollabMessage::comment_snapshot(
                "note",
                vec![CommentRecord::root("c1-1", vec![1], "引言", "hi", "alice", 9)],
            ),
            CollabMessage::Sync(SyncMessage::Ping { nonce: 8 }),
            CollabMessage::Sync(SyncMessage::Pong { nonce: 8 }),
        ];
        for frame in frames {
            let bytes = encode_message(&frame).unwrap();
            assert_eq!(decode_message(&bytes).unwrap(), frame);
        }
        assert!(decode_message(&[0xff, 0xff]).is_err());
    }

    #[test]
    fn envelope_variant_order_is_append_only_and_pinned() {
        // The desktop codec (`collabProtocol.ts`) decodes by these exact
        // indices; extending the enum may only append.
        let variant = |message: &CollabMessage| postcard::to_allocvec(message).unwrap()[0];
        assert_eq!(variant(&CollabMessage::Join(Join::new("n", 1, "a", vec![], None))), 0);
        assert_eq!(variant(&CollabMessage::Welcome(Welcome::new("n", 1, vec![], vec![]))), 1);
        assert_eq!(variant(&CollabMessage::Presence(presence(1, "a"))), 2);
        assert_eq!(variant(&CollabMessage::Leave(Leave::new("n", 1))), 3);
        assert_eq!(variant(&CollabMessage::Sync(SyncMessage::Ping { nonce: 1 })), 4);
        assert_eq!(variant(&CollabMessage::commit("n", 1, vec![])), 5);
        assert_eq!(variant(&CollabMessage::commit_ack("n", 1, vec![])), 6);
        // N87 appended the comment channel after every frozen variant.
        assert_eq!(
            variant(&CollabMessage::comment(CommentChange::resolve("n", 1, "c", true))),
            7
        );
        assert_eq!(
            variant(&CollabMessage::comment_snapshot("n", vec![])),
            8
        );
        // The operation kind is its own pinned append-only order.
        let kind = |kind: CommentOpKind| {
            postcard::to_allocvec(&CommentChange::new(
                "n",
                1,
                kind,
                CommentRecord::root("c", vec![], "", "hi", "a", 0),
            ))
            .unwrap()
        };
        assert_eq!(kind(CommentOpKind::Create)[3], 0);
        assert_eq!(kind(CommentOpKind::Reply)[3], 1);
        assert_eq!(kind(CommentOpKind::Resolve)[3], 2);
        assert_eq!(kind(CommentOpKind::Delete)[3], 3);
    }

    #[test]
    fn join_and_welcome_carry_the_envelope_version() {
        let join = Join::new("note", 1, "a", vec![], None);
        assert!(join.is_compatible());
        let mut welcome = Welcome::new("note", 1, vec![], vec![]);
        assert!(welcome.is_compatible());
        welcome.protocol_version = 99;
        assert!(!welcome.is_compatible());
        welcome.protocol_version = COLLAB_VERSION;
        assert!(welcome.is_compatible());
    }

    #[test]
    fn presence_strings_are_clamped_server_side() {
        let long_name = "名".repeat(MAX_DISPLAY_NAME + 10);
        let long_section = "段".repeat(MAX_SECTION_LABEL + 10);
        let normalized =
            PresenceUpdate::new("note", 9, long_name, "red", None, long_section, 1).normalized(42);
        assert_eq!(normalized.display_name.chars().count(), MAX_DISPLAY_NAME);
        assert_eq!(normalized.section.chars().count(), MAX_SECTION_LABEL);
        assert_eq!(normalized.color, cursor_color(9));
        assert_eq!(normalized.at_ms, 42);
    }

    #[test]
    fn comment_ids_are_unique_per_replica() {
        assert_ne!(comment_id(1, 10), comment_id(2, 10));
        assert_ne!(comment_id(1, 10), comment_id(1, 11));
        assert_eq!(comment_id(0xabc, 1), "cabc-1");
    }

    #[test]
    fn comment_records_are_sanitized_and_validated() {
        let ok = CommentRecord::root("c1", vec![0], "  正文  ", "  hi  ", "  ", 5)
            .sanitized()
            .unwrap();
        assert_eq!(ok.author, "匿名");
        assert_eq!(ok.body, "hi");
        assert_eq!(ok.section, "正文");
        assert_eq!(ok.updated_at_ms, 5);

        let reply = CommentRecord::reply("c2", "c1", "yes", "bob", 6).sanitized().unwrap();
        assert!(reply.parent_id.as_deref() == Some("c1"));
        assert!(reply.anchor.is_empty());
        assert!(!reply.is_root());

        assert!(CommentRecord::root("bad id", vec![], "", "hi", "a", 0)
            .sanitized()
            .is_err());
        assert!(CommentRecord::root("c1", vec![], "", "   ", "a", 0)
            .sanitized()
            .is_err());
        let huge = "x".repeat(MAX_COMMENT_BODY + 1);
        assert!(CommentRecord::root("c1", vec![], "", huge, "a", 0)
            .sanitized()
            .is_err());
        assert!(valid_comment_id("c1-2_3:x"));
        assert!(!valid_comment_id(""));
        assert!(!valid_comment_id("has space"));
    }
}
