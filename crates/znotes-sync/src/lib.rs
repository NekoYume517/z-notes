//! Z-Notes sync core: CRDT documents, incremental updates and the sync wire
//! protocol.
//!
//! This crate is the pure-logic foundation of Z-Notes synchronisation. It is
//! built on [`yrs`] (the Rust port of Yjs) and intentionally contains **no
//! network stack** — no async runtime, no WebSocket, no HTTP. Transport is a
//! layer above this crate; here we only model the state that must be
//! transferred and how to encode it.
//!
//! # Building blocks
//!
//! * [`doc::DocRegistry`] — owns named `yrs` replicas and exposes create/get,
//!   [`apply_update`](doc::DocRegistry::apply_update),
//!   [`state_vector`](doc::DocRegistry::state_vector) and
//!   [`missing_update`](doc::DocRegistry::missing_update).
//! * [`doc::OfflineQueue`] — FIFO cache of local updates awaiting upload while
//!   a peer is offline.
//! * [`protocol`] — [`protocol::SyncMessage`] (hello / subscribe / update / ack
//!   / ping / pong) encoded with `postcard`.
//! * [`crypto`] — end-to-end encryption kernel: a master key, derived
//!   encryption/MAC keys, AEAD [`crypto::Envelope`]s, per-context session keys
//!   and X25519 key-wrapping for new devices. The server only ever sees
//!   ciphertext; keys never leave the client. See the module docs for the
//!   threat model and the fields the server persists.
//!
//! # Example
//!
//! ```no_run
//! use znotes_sync::DocRegistry;
//!
//! let mut reg = DocRegistry::new();
//! reg.create_with_client_id("note-1", 1);
//! let edit = reg.append_text("note-1", "hello").unwrap();
//!
//! // A fresh peer bootstraps from the full history:
//! reg.create_with_client_id("note-1", 2);
//! let full = reg.full_update("note-1").unwrap();
//! reg.apply_update("note-1", &full).unwrap();
//!
//! let _ = edit;
//! ```

pub mod crypto;
pub mod doc;
pub mod protocol;
/// Compact single-replacement text patches (UTF-16 offsets) for realtime sync.
pub mod text_patch;
/// Block-level realtime sync: splitting, table cells, ops and three-way merge.
pub mod block_sync;
/// Share-link policy model (N38), enabled with the `share` feature.
#[cfg(feature = "share")]
pub mod share;
/// Real-time collaboration model (N32), enabled with the `collab` feature:
/// presence/cursors, comment threads, reconnect reconciliation and the
/// read-only gate. Document updates still travel as the unmodified N28
/// protocol messages.
#[cfg(feature = "collab")]
pub mod collab;

pub use crypto::{
    decrypt, derive_session_key, device_fingerprint, doc_context, encrypt, exchange_transcript,
    unwrap_master_key, verify_key_confirmation, wrap_master_key, Algorithm, CryptoError,
    DeviceKeyPair, Envelope, EncryptionKey, KeySet, MacKey, MasterKey, SessionKey, WrappedMasterKey,
    ENVELOPE_VERSION, KEY_LEN, MASTER_KEY_LEN, MAX_ENVELOPE_LEN, NONCE_LEN, TAG_LEN,
    WRAPPED_KEY_VERSION,
};
pub use doc::{DocError, DocRegistry, OfflineQueue, QueuedUpdate, DEFAULT_TEXT_FIELD};
pub use protocol::{
    decode, decode_frame, encode, encode_frame, Ack, Hello, ProtocolError, Subscribe, SyncMessage,
    UpdateMessage, PROTOCOL_VERSION,
};
