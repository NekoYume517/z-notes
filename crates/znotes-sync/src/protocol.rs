//! Wire protocol for synchronising CRDT documents between Z-Notes peers.
//!
//! Messages are declared as plain `serde` types and encoded with `postcard`
//! (a compact, `no_std`-friendly binary format). This module deliberately has
//! **no network dependency** — it only turns [`SyncMessage`] values into bytes
//! and back. Transport (WebSocket, IPC, file relay, …) is layered on top by
//! callers that are free to pick whatever stack they need.
//!
//! The exchange is intentionally small:
//!
//! * [`Hello`] — a peer introduces itself with the document id, its client id
//!   and the state vector it already has.
//! * [`Subscribe`] — a peer asks to receive updates for a document.
//! * [`Update`](UpdateMessage) — an opaque years update payload (incremental or
//!   diff-based) for a document.
//! * [`Ack`] — the state vector a peer holds after applying updates.
//! * `Ping`/`Pong` — liveness / round-trip checks.
//!
//! A [`Hello`] carrying a state vector lets the other side reply with a
//! [`missing_update`](crate::DocRegistry::missing_update) containing exactly the
//! blocks the newcomer lacks, which is how a fresh or long-offline peer catches
//! up without shipping the whole document every time.

use serde::{Deserialize, Serialize};

/// Version tag embedded in [`Hello`] so peers can reject incompatible
/// implementations early.
pub const PROTOCOL_VERSION: u16 = 1;

/// The first message a peer sends when it opens a synchronisation channel.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Hello {
    /// Wire protocol version (see [`PROTOCOL_VERSION`]).
    pub protocol_version: u16,
    /// Logical document identifier this channel is about.
    pub doc_id: String,
    /// Stable client id of the sender (matches the CRDT replica id).
    pub client_id: u64,
    /// State vector the sender already holds, so the reply can be a diff.
    pub state_vector: Vec<u8>,
}

impl Hello {
    /// Build a `Hello` at the current [`PROTOCOL_VERSION`].
    pub fn new(doc_id: impl Into<String>, client_id: u64, state_vector: Vec<u8>) -> Self {
        Self {
            protocol_version: PROTOCOL_VERSION,
            doc_id: doc_id.into(),
            client_id,
            state_vector,
        }
    }

    /// Whether the sender speaks a protocol version this build understands.
    pub fn is_compatible(&self) -> bool {
        self.protocol_version == PROTOCOL_VERSION
    }
}

/// Ask to receive updates for a document.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Subscribe {
    pub doc_id: String,
}

impl Subscribe {
    pub fn new(doc_id: impl Into<String>) -> Self {
        Self {
            doc_id: doc_id.into(),
        }
    }
}

/// A CRDT update payload for a document.
///
/// `update` is the opaque `yrs` v1-encoded update produced by
/// [`DocRegistry::insert_text`](crate::DocRegistry::insert_text) or
/// [`DocRegistry::missing_update`](crate::DocRegistry::missing_update). The
/// protocol never inspects its contents.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpdateMessage {
    pub doc_id: String,
    pub update: Vec<u8>,
}

impl UpdateMessage {
    pub fn new(doc_id: impl Into<String>, update: Vec<u8>) -> Self {
        Self {
            doc_id: doc_id.into(),
            update,
        }
    }
}

/// Acknowledges receipt of updates and reports the resulting state vector.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Ack {
    pub doc_id: String,
    pub state_vector: Vec<u8>,
}

impl Ack {
    pub fn new(doc_id: impl Into<String>, state_vector: Vec<u8>) -> Self {
        Self {
            doc_id: doc_id.into(),
            state_vector,
        }
    }
}

/// Every message that can travel over the sync channel.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum SyncMessage {
    /// Peer introduction / handshake.
    Hello(Hello),
    /// Subscription request for a document.
    Subscribe(Subscribe),
    /// A document update payload.
    Update(UpdateMessage),
    /// Acknowledgement with the sender's current state vector.
    Ack(Ack),
    /// Liveness probe carrying an opaque nonce.
    Ping { nonce: u64 },
    /// Reply to a [`SyncMessage::Ping`].
    Pong { nonce: u64 },
}

impl SyncMessage {
    /// Convenience constructor for a [`SyncMessage::Hello`].
    pub fn hello(doc_id: impl Into<String>, client_id: u64, state_vector: Vec<u8>) -> Self {
        SyncMessage::Hello(Hello::new(doc_id, client_id, state_vector))
    }

    /// Convenience constructor for a [`SyncMessage::Update`].
    pub fn update(doc_id: impl Into<String>, update: Vec<u8>) -> Self {
        SyncMessage::Update(UpdateMessage::new(doc_id, update))
    }
}

/// Errors produced by protocol encoding / framing.
#[derive(Debug, thiserror::Error)]
pub enum ProtocolError {
    /// A `postcard` (de)serialisation failure.
    #[error("postcard codec error: {0}")]
    Codec(#[from] postcard::Error),
    /// The payload does not fit in a 32-bit length prefix.
    #[error("message payload too large to frame: {0} bytes")]
    TooLarge(usize),
    /// A frame buffer ended before a complete message could be read.
    #[error("incomplete frame: buffer shorter than declared length")]
    Incomplete,
}

/// Serialise a message to raw `postcard` bytes (no framing).
pub fn encode(message: &SyncMessage) -> Result<Vec<u8>, ProtocolError> {
    Ok(postcard::to_allocvec(message)?)
}

/// Deserialise a message from raw `postcard` bytes (no framing).
pub fn decode(bytes: &[u8]) -> Result<SyncMessage, ProtocolError> {
    Ok(postcard::from_bytes(bytes)?)
}

/// Serialise a message with a 4-byte little-endian length prefix.
///
/// The prefix lets a streaming transport (e.g. a byte stream or socket) know
/// how many bytes to read before the next message begins.
pub fn encode_frame(message: &SyncMessage) -> Result<Vec<u8>, ProtocolError> {
    let body = encode(message)?;
    let len = u32::try_from(body.len()).map_err(|_| ProtocolError::TooLarge(body.len()))?;
    let mut out = Vec::with_capacity(4 + body.len());
    out.extend_from_slice(&len.to_le_bytes());
    out.extend_from_slice(&body);
    Ok(out)
}

/// Read a single framed message from the front of `buf`.
///
/// Returns the decoded message and the number of bytes consumed, so callers can
/// advance their read cursor. Extra trailing bytes are left untouched.
pub fn decode_frame(buf: &[u8]) -> Result<(SyncMessage, usize), ProtocolError> {
    if buf.len() < 4 {
        return Err(ProtocolError::Incomplete);
    }
    let len = u32::from_le_bytes([buf[0], buf[1], buf[2], buf[3]]) as usize;
    let end = 4 + len;
    if buf.len() < end {
        return Err(ProtocolError::Incomplete);
    }
    let message = decode(&buf[4..end])?;
    Ok((message, end))
}
