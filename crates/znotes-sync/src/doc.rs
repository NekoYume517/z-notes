//! Document registry and offline operation queue built on top of `yrs`.
//!
//! [`DocRegistry`] owns the live [`Doc`] replicas keyed by a logical document
//! id and exposes the operations a sync engine needs: create / look up a
//! replica, apply an incoming update, export a state vector, and compute the
//! update another replica is missing.
//!
//! [`OfflineQueue`] is a small FIFO of pending uploads: while a peer is offline
//! it can keep producing local updates, each captured here so they can be
//! flushed to the network once connectivity returns. Nothing here touches the
//! network — the queue only stores opaque `yrs` update payloads.

use std::collections::{HashMap, VecDeque};

use thiserror::Error;
use yrs::updates::decoder::Decode;
use yrs::updates::encoder::Encode;
use yrs::{Doc, GetString, ReadTxn, StateVector, Text, Transact, Update};

/// Default shared-text field used by the convenience helpers. A document can
/// hold any number of named CRDT types; the sync core keeps one canonical text
/// field for the common note-body case.
pub const DEFAULT_TEXT_FIELD: &str = "content";

/// Errors raised by [`DocRegistry`] / [`OfflineQueue`].
#[derive(Debug, Error)]
pub enum DocError {
    /// The requested document id is not registered.
    #[error("document not found: {0}")]
    NotFound(String),
    /// A `yrs` update could not be decoded or applied.
    #[error("crdt update error: {0}")]
    Update(String),
    /// A state vector could not be decoded.
    #[error("state vector error: {0}")]
    StateVector(String),
}

/// A registry of named CRDT replicas.
///
/// Each document is an independent `yrs` [`Doc`] with its own replica id, so a
/// single process can host many documents and apply updates to each of them
/// without cross-talk.
#[derive(Default)]
pub struct DocRegistry {
    docs: HashMap<String, Doc>,
}

impl DocRegistry {
    /// Create an empty registry.
    pub fn new() -> Self {
        Self {
            docs: HashMap::new(),
        }
    }

    /// Ensure a document exists, creating it with a random client id if absent.
    pub fn create(&mut self, doc_id: impl Into<String>) -> &Doc {
        self.docs.entry(doc_id.into()).or_insert_with(Doc::new)
    }

    /// Ensure a document exists, creating it with a fixed `client_id` if absent.
    ///
    /// A deterministic client id is useful in tests and when the application
    /// persists replica ids.
    pub fn create_with_client_id(&mut self, doc_id: impl Into<String>, client_id: u64) -> &Doc {
        self.docs
            .entry(doc_id.into())
            .or_insert_with(|| Doc::with_client_id(client_id))
    }

    /// Look up a document by id.
    pub fn get(&self, doc_id: &str) -> Option<&Doc> {
        self.docs.get(doc_id)
    }

    /// Whether a document id is registered.
    pub fn contains(&self, doc_id: &str) -> bool {
        self.docs.contains_key(doc_id)
    }

    /// Remove and return a document.
    pub fn remove(&mut self, doc_id: &str) -> Option<Doc> {
        self.docs.remove(doc_id)
    }

    /// Number of registered documents.
    pub fn len(&self) -> usize {
        self.docs.len()
    }

    /// Whether the registry is empty.
    pub fn is_empty(&self) -> bool {
        self.docs.is_empty()
    }

    fn require(&self, doc_id: &str) -> Result<&Doc, DocError> {
        self.docs
            .get(doc_id)
            .ok_or_else(|| DocError::NotFound(doc_id.to_string()))
    }

    /// Apply an incoming `yrs` update (v1 encoded) to a document.
    ///
    /// Updates are idempotent and commutative: re-applying known blocks is a
    /// no-op and out-of-order blocks are stashed until their predecessors
    /// arrive.
    pub fn apply_update(&self, doc_id: &str, update: &[u8]) -> Result<(), DocError> {
        let doc = self.require(doc_id)?;
        let parsed =
            Update::decode_v1(update).map_err(|e| DocError::Update(e.to_string()))?;
        let mut txn = doc.transact_mut();
        txn.apply_update(parsed)
            .map_err(|e| DocError::Update(e.to_string()))?;
        Ok(())
    }

    /// Export the document's current state vector (v1 encoded).
    pub fn state_vector(&self, doc_id: &str) -> Result<Vec<u8>, DocError> {
        let doc = self.require(doc_id)?;
        let txn = doc.transact();
        Ok(txn.state_vector().encode_v1())
    }

    /// Compute the update a peer needs to catch up, given the state vector it
    /// already holds.
    ///
    /// Passing an empty state vector yields the full document history, which is
    /// how a brand-new replica bootstraps.
    pub fn missing_update(
        &self,
        doc_id: &str,
        remote_state_vector: &[u8],
    ) -> Result<Vec<u8>, DocError> {
        let doc = self.require(doc_id)?;
        let sv = StateVector::decode_v1(remote_state_vector)
            .map_err(|e| DocError::StateVector(e.to_string()))?;
        let txn = doc.transact();
        Ok(txn.encode_state_as_update_v1(&sv))
    }

    /// Compute the full update containing the whole document history.
    pub fn full_update(&self, doc_id: &str) -> Result<Vec<u8>, DocError> {
        self.missing_update(doc_id, &StateVector::default().encode_v1())
    }

    /// Read the current string contents of the default text field.
    pub fn text(&self, doc_id: &str) -> Result<String, DocError> {
        let doc = self.require(doc_id)?;
        // Resolve the root type *before* opening a read transaction:
        // `get_or_insert_text` needs exclusive store access internally, so it
        // must not run while a transaction guard is alive.
        let text = doc.get_or_insert_text(DEFAULT_TEXT_FIELD);
        let txn = doc.transact();
        Ok(text.get_string(&txn))
    }

    /// Current character length of the default text field.
    pub fn text_len(&self, doc_id: &str) -> Result<u32, DocError> {
        let doc = self.require(doc_id)?;
        let text = doc.get_or_insert_text(DEFAULT_TEXT_FIELD);
        let txn = doc.transact();
        Ok(text.len(&txn))
    }

    /// Insert `content` at `index` in the default text field and return the
    /// incremental update produced by this edit.
    ///
    /// The returned bytes are exactly what another replica needs to observe
    /// this single local edit.
    pub fn insert_text(
        &self,
        doc_id: &str,
        index: u32,
        content: &str,
    ) -> Result<Vec<u8>, DocError> {
        let doc = self.require(doc_id)?;
        let text = doc.get_or_insert_text(DEFAULT_TEXT_FIELD);
        let mut txn = doc.transact_mut();
        text.insert(&mut txn, index, content);
        Ok(txn.encode_update_v1())
    }

    /// Append `content` to the end of the default text field, returning the
    /// incremental update for that edit.
    pub fn append_text(&self, doc_id: &str, content: &str) -> Result<Vec<u8>, DocError> {
        let doc = self.require(doc_id)?;
        let text = doc.get_or_insert_text(DEFAULT_TEXT_FIELD);
        let mut txn = doc.transact_mut();
        text.push(&mut txn, content);
        Ok(txn.encode_update_v1())
    }
}

/// A single pending upload: which document it belongs to and its update bytes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QueuedUpdate {
    pub doc_id: String,
    pub update: Vec<u8>,
}

impl QueuedUpdate {
    pub fn new(doc_id: impl Into<String>, update: impl Into<Vec<u8>>) -> Self {
        Self {
            doc_id: doc_id.into(),
            update: update.into(),
        }
    }
}

/// FIFO cache of local updates waiting to be uploaded.
///
/// While offline, a peer keeps editing and enqueues each produced update here.
/// On reconnect the queue can be drained in order ([`drain`](Self::drain),
/// [`drain_batch`](Self::drain_batch)) or applied straight into a registry
/// ([`flush_into`](Self::flush_into)).
#[derive(Debug, Default)]
pub struct OfflineQueue {
    pending: VecDeque<QueuedUpdate>,
}

impl OfflineQueue {
    /// Create an empty queue.
    pub fn new() -> Self {
        Self {
            pending: VecDeque::new(),
        }
    }

    /// Append an update to the back of the queue.
    pub fn enqueue(&mut self, doc_id: impl Into<String>, update: impl Into<Vec<u8>>) {
        self.pending.push_back(QueuedUpdate::new(doc_id, update));
    }

    /// Perform a local edit on `registry` and enqueue the resulting update.
    ///
    /// Convenience for the offline-editing path: the caller stays offline but
    /// keeps the document coherent locally while staging uploads.
    pub fn record_edit(
        &mut self,
        registry: &DocRegistry,
        doc_id: &str,
        index: u32,
        content: &str,
    ) -> Result<Vec<u8>, DocError> {
        let update = registry.insert_text(doc_id, index, content)?;
        self.enqueue(doc_id, update.clone());
        Ok(update)
    }

    /// Number of queued updates.
    pub fn len(&self) -> usize {
        self.pending.len()
    }

    /// Whether the queue is empty.
    pub fn is_empty(&self) -> bool {
        self.pending.is_empty()
    }

    /// Inspect the oldest queued update without removing it.
    pub fn peek(&self) -> Option<&QueuedUpdate> {
        self.pending.front()
    }

    /// Remove and return the oldest queued update.
    pub fn pop_front(&mut self) -> Option<QueuedUpdate> {
        self.pending.pop_front()
    }

    /// Drain the whole queue in FIFO order.
    pub fn drain(&mut self) -> Vec<QueuedUpdate> {
        self.pending.drain(..).collect()
    }

    /// Drain at most `max` updates (in FIFO order) for batched uploads.
    pub fn drain_batch(&mut self, max: usize) -> Vec<QueuedUpdate> {
        let take = max.min(self.pending.len());
        self.pending.drain(..take).collect()
    }

    /// Iterate over queued updates without consuming them.
    pub fn iter(&self) -> impl Iterator<Item = &QueuedUpdate> {
        self.pending.iter()
    }

    /// Drop all queued updates.
    pub fn clear(&mut self) {
        self.pending.clear();
    }

    /// Apply every queued update (in FIFO order) into `registry`, then empty the
    /// queue. The queue is left untouched if any apply fails.
    pub fn flush_into(&mut self, registry: &DocRegistry) -> Result<(), DocError> {
        for item in &self.pending {
            registry.apply_update(&item.doc_id, &item.update)?;
        }
        self.pending.clear();
        Ok(())
    }
}
