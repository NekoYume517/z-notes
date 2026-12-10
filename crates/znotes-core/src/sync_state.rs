//! Client-side synchronisation state machine and durable offline outbox (N30).
//!
//! The desktop sync client is split in two layers:
//!
//! * a **pure state machine** ([`SyncState`]) with the five user-visible phases
//!   `idle / connecting / syncing / offline / error`, an explicit transition
//!   table and reconnect backoff;
//! * a **durable outbox** ([`SyncOutbox`]) that queues local updates while the
//!   network is unavailable and replays them in order after a reconnect.
//!
//! Both live here rather than in `znotes-sync` because the queue is a client
//! concern: it must survive restarts, it must be persisted atomically with the
//! state that describes it, and it must be usable without pulling a CRDT or a
//! network stack into the build. The actual wire transport is injected through
//! the [`SyncTransport`] trait, so this module stays testable with a fake in
//! memory.
//!
//! # Persistence choice
//!
//! The outbox is a **single TOML file** (`<vault>/.znotes/sync/outbox.toml`)
//! written through [`write_atomic`], not a new SQLite table. Rationale:
//!
//! * the index database schema is owned by `db::migrate`; adding a client-only
//!   table there would couple every schema change to the sync layer and would
//!   need a migration bump for data that is not part of the vault index;
//! * the outbox is small (payload-sized, not note-sized) and is rewritten as a
//!   whole on every change, which is exactly what an atomic file write does
//!   well;
//! * a corrupt outbox is a local, recoverable problem: [`SyncOutbox::open`]
//!   reports it instead of silently discarding edits.
//!
//! # Transition table
//!
//! | from | event | to |
//! |------|-------|----|
//! | offline / error / idle | `Connect` | connecting |
//! | connecting | `Connected` | syncing if work is pending, else idle |
//! | idle | `WorkQueued` | syncing |
//! | idle / syncing | `FlushStarted` | syncing |
//! | syncing | `FlushFinished { failed: 0 }` | idle (or syncing if work remains) |
//! | syncing | `FlushFinished { failed: >0 }` | error |
//! | connecting / syncing / idle | `ConnectionLost` | offline |
//! | connecting / syncing / idle | `Failed` | error |
//! | any connected phase | `Disconnected` | offline |
//! | error | `Retry` | connecting |
//! | error | `DismissError` | offline |
//!
//! Duplicate `Connect` while already connecting/syncing is an idempotent
//! no-op (a double-clicked button must not be an error). Every other
//! combination returns [`SyncError::IllegalTransition`] and leaves the state
//! untouched, so a buggy caller can never wedge the client in a made-up phase.
//!
//! # Queue semantics
//!
//! * Ops are replayed in enqueue order (FIFO by `seq`).
//! * Consecutive edits for the same document that have **never been attempted**
//!   are coalesced into one outbox entry with multiple payload segments, so a
//!   burst of typing becomes one delivery attempt without losing any bytes.
//! * One failing op does not stop the rest of the queue: the failure is
//!   recorded on that op and the flush continues. The failed op stays queued
//!   for the next attempt.
//! * A successful op is removed only after all of its segments were accepted
//!   by the transport.

use std::collections::HashSet;
use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::atomic::write_atomic;

/// On-disk outbox format version. A file written by a newer build is refused
/// rather than misread.
pub const OUTBOX_VERSION: u32 = 1;

/// Upper bound for the exponential reconnect backoff, in seconds.
pub const MAX_BACKOFF_SECS: i64 = 60;

/// The five user-visible synchronisation phases.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SyncPhase {
    /// Connected and idle: everything known has been delivered.
    Idle,
    /// A connection attempt / handshake is in flight.
    Connecting,
    /// Connected and draining pending work (or waiting to retry it).
    Syncing,
    /// Not connected. Local edits keep accumulating in the outbox.
    ///
    /// This is the default: a fresh client has no session yet, which is the
    /// honest state to show before the first connect.
    #[default]
    Offline,
    /// The last attempt failed in a way the user should see and act on.
    Error,
}

impl SyncPhase {
    /// Stable wire spelling used by the IPC layer and the persisted file.
    pub const fn as_str(self) -> &'static str {
        match self {
            SyncPhase::Idle => "idle",
            SyncPhase::Connecting => "connecting",
            SyncPhase::Syncing => "syncing",
            SyncPhase::Offline => "offline",
            SyncPhase::Error => "error",
        }
    }

    /// Whether the phase implies a live session.
    pub const fn is_connected(self) -> bool {
        matches!(self, SyncPhase::Idle | SyncPhase::Syncing)
    }

    /// Whether the phase represents in-flight work.
    pub const fn is_busy(self) -> bool {
        matches!(self, SyncPhase::Connecting | SyncPhase::Syncing)
    }
}

/// Events that drive [`SyncState`].
///
/// The state machine is deliberately event-driven: the supervisor/transport
/// reports what happened, and this module decides whether that is a legal
/// step and how the user-visible phase changes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SyncEvent {
    /// The user (or an automatic retry) asks for a session.
    Connect,
    /// The transport finished its handshake.
    Connected,
    /// A local update was appended to the outbox.
    WorkQueued,
    /// A flush pass starts draining the queue.
    FlushStarted,
    /// A flush pass finished. `failed` is the number of ops that still need a
    /// retry; `remaining` is everything still queued afterwards.
    FlushFinished {
        sent: usize,
        failed: usize,
        remaining: usize,
        last_error: Option<String>,
    },
    /// The live connection dropped (socket close, probe failure, …).
    ConnectionLost {
        /// Optional message to surface; `None` uses a generic one.
        message: Option<String>,
    },
    /// The user asked to disconnect.
    Disconnected,
    /// A local failure that is not a dropped connection (bad token, protocol
    /// error, …).
    Failed(String),
    /// Retry an errored session.
    Retry,
    /// Clear an error without reconnecting.
    DismissError,
}

impl SyncEvent {
    /// Stable name used in error messages and tests.
    pub fn name(&self) -> &'static str {
        match self {
            SyncEvent::Connect => "connect",
            SyncEvent::Connected => "connected",
            SyncEvent::WorkQueued => "work_queued",
            SyncEvent::FlushStarted => "flush_started",
            SyncEvent::FlushFinished { .. } => "flush_finished",
            SyncEvent::ConnectionLost { .. } => "connection_lost",
            SyncEvent::Disconnected => "disconnected",
            SyncEvent::Failed(_) => "failed",
            SyncEvent::Retry => "retry",
            SyncEvent::DismissError => "dismiss_error",
        }
    }
}

/// The result of one successful [`SyncState::apply`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Transition {
    /// Phase before the event.
    pub from: SyncPhase,
    /// Phase after the event.
    pub to: SyncPhase,
    /// Whether the phase actually changed (`false` for an idempotent event).
    pub changed: bool,
}

/// The state machine refused an event that is not legal from the current
/// phase. The state is left untouched.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
#[error("illegal sync transition from {from:?} on `{event}`")]
pub struct IllegalTransition {
    /// Phase the event arrived in.
    pub from: SyncPhase,
    /// Event name (see [`SyncEvent::name`]).
    pub event: &'static str,
}

/// Exponential reconnect backoff for `failures` consecutive failures.
///
/// `0` failures means "no wait"; then 1, 2, 4, 8, 16, 32 and 60 seconds. The
/// cap keeps a long outage from turning into an hour-long sleep, while the
/// growth avoids hammering a server that is down.
pub fn backoff_delay(failures: u32) -> i64 {
    if failures == 0 {
        return 0;
    }
    let exponent = failures.saturating_sub(1).min(6);
    (1_i64 << exponent).min(MAX_BACKOFF_SECS)
}

/// The synchronisation state machine plus the counters the status UI shows.
///
/// The struct is serialisable so it can be persisted next to the outbox; all
/// mutation goes through [`apply`](Self::apply) (or
/// [`reconcile_pending`](Self::reconcile_pending) for queue-derived counts).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct SyncState {
    phase: SyncPhase,
    pending_ops: u32,
    pending_segments: u32,
    last_synced_at: Option<i64>,
    last_error: Option<String>,
    consecutive_failures: u32,
    retry_at: Option<i64>,
}

impl Default for SyncState {
    fn default() -> Self {
        Self {
            phase: SyncPhase::Offline,
            pending_ops: 0,
            pending_segments: 0,
            last_synced_at: None,
            last_error: None,
            consecutive_failures: 0,
            retry_at: None,
        }
    }
}

impl SyncState {
    /// A fresh state: offline, empty, never synced.
    pub fn new() -> Self {
        Self::default()
    }

    /// Current phase.
    pub const fn phase(&self) -> SyncPhase {
        self.phase
    }

    /// Number of outbox entries waiting for delivery.
    pub const fn pending_ops(&self) -> u32 {
        self.pending_ops
    }

    /// Number of payload segments across all pending entries.
    pub const fn pending_segments(&self) -> u32 {
        self.pending_segments
    }

    /// Unix timestamp (seconds) of the last successful delivery, if any.
    pub const fn last_synced_at(&self) -> Option<i64> {
        self.last_synced_at
    }

    /// Last error message, or `None`.
    pub fn last_error(&self) -> Option<&str> {
        self.last_error.as_deref()
    }

    /// Consecutive failure count (drives the backoff).
    pub const fn consecutive_failures(&self) -> u32 {
        self.consecutive_failures
    }

    /// When the next automatic retry is due, if one is scheduled.
    pub const fn retry_at(&self) -> Option<i64> {
        self.retry_at
    }

    /// Whether an automatic retry is due at `now`.
    ///
    /// Only phases that schedule retries answer `true`; a manual disconnect
    /// leaves `retry_at` unset so it never reconnects on its own.
    pub fn retry_due(&self, now: i64) -> bool {
        matches!(self.phase, SyncPhase::Offline | SyncPhase::Error)
            && self.retry_at.is_some_and(|at| now >= at)
    }

    /// Recompute the queue-derived counters from the outbox.
    ///
    /// The queue is the single source of truth for how much work exists; the
    /// state only mirrors it for cheap status reads and persistence.
    pub fn reconcile_pending(&mut self, ops: usize, segments: usize) {
        self.pending_ops = u32::try_from(ops).unwrap_or(u32::MAX);
        self.pending_segments = u32::try_from(segments).unwrap_or(u32::MAX);
    }

    /// Apply one event.
    ///
    /// Returns the transition (including an idempotent no-op) or
    /// [`IllegalTransition`], in which case `self` is unchanged.
    pub fn apply(
        &mut self,
        event: SyncEvent,
        now: i64,
    ) -> Result<Transition, IllegalTransition> {
        let from = self.phase;
        let event_name = event.name();
        let mut changed = true;

        match event {
            SyncEvent::Connect => match from {
                SyncPhase::Offline | SyncPhase::Error | SyncPhase::Idle => {
                    self.phase = SyncPhase::Connecting;
                    self.last_error = None;
                    self.retry_at = None;
                }
                // A double-clicked "connect" / "retry" is harmless.
                SyncPhase::Connecting | SyncPhase::Syncing => changed = false,
            },
            SyncEvent::Connected => match from {
                SyncPhase::Connecting => {
                    self.phase = if self.pending_ops > 0 {
                        SyncPhase::Syncing
                    } else {
                        SyncPhase::Idle
                    };
                    self.consecutive_failures = 0;
                    self.last_error = None;
                    self.retry_at = None;
                }
                _ => return Err(self.illegal(event_name)),
            },
            SyncEvent::WorkQueued => {
                self.pending_ops = self.pending_ops.saturating_add(1);
                if from == SyncPhase::Idle {
                    self.phase = SyncPhase::Syncing;
                }
                // From connecting/syncing/offline/error the phase is already
                // right for "there is pending work"; the count carries it.
            }
            SyncEvent::FlushStarted => match from {
                SyncPhase::Idle | SyncPhase::Syncing => self.phase = SyncPhase::Syncing,
                _ => return Err(self.illegal(event_name)),
            },
            SyncEvent::FlushFinished {
                sent,
                failed,
                remaining,
                last_error,
            } => match from {
                SyncPhase::Syncing => {
                    self.pending_ops = u32::try_from(remaining).unwrap_or(u32::MAX);
                    if sent > 0 {
                        self.last_synced_at = Some(now);
                    }
                    if failed > 0 {
                        self.phase = SyncPhase::Error;
                        self.last_error = Some(last_error.unwrap_or_else(|| {
                            format!("{failed} pending change(s) could not be delivered")
                        }));
                        self.consecutive_failures = self.consecutive_failures.saturating_add(1);
                        self.retry_at = Some(now + backoff_delay(self.consecutive_failures));
                    } else {
                        self.last_error = None;
                        self.retry_at = None;
                        self.consecutive_failures = 0;
                        self.phase = if self.pending_ops > 0 {
                            SyncPhase::Syncing
                        } else {
                            SyncPhase::Idle
                        };
                    }
                }
                _ => return Err(self.illegal(event_name)),
            },
            SyncEvent::ConnectionLost { message } => match from {
                SyncPhase::Connecting | SyncPhase::Syncing | SyncPhase::Idle => {
                    self.phase = SyncPhase::Offline;
                    self.last_error = Some(
                        message.unwrap_or_else(|| "connection to the sync server was lost".into()),
                    );
                    self.consecutive_failures = self.consecutive_failures.saturating_add(1);
                    self.retry_at = Some(now + backoff_delay(self.consecutive_failures));
                }
                SyncPhase::Offline => changed = false,
                SyncPhase::Error => return Err(self.illegal(event_name)),
            },
            SyncEvent::Disconnected => match from {
                SyncPhase::Idle
                | SyncPhase::Connecting
                | SyncPhase::Syncing
                | SyncPhase::Error => {
                    self.phase = SyncPhase::Offline;
                    self.last_error = None;
                    self.retry_at = None;
                }
                SyncPhase::Offline => changed = false,
            },
            SyncEvent::Failed(message) => match from {
                SyncPhase::Connecting | SyncPhase::Syncing | SyncPhase::Idle => {
                    self.phase = SyncPhase::Error;
                    self.last_error = Some(message);
                    self.consecutive_failures = self.consecutive_failures.saturating_add(1);
                    self.retry_at = Some(now + backoff_delay(self.consecutive_failures));
                }
                SyncPhase::Error => {
                    // A second failure updates the explanation but not the
                    // phase; it still counts toward the backoff.
                    self.last_error = Some(message);
                    self.consecutive_failures = self.consecutive_failures.saturating_add(1);
                    self.retry_at = Some(now + backoff_delay(self.consecutive_failures));
                    changed = false;
                }
                SyncPhase::Offline => return Err(self.illegal(event_name)),
            },
            SyncEvent::Retry => match from {
                SyncPhase::Error => {
                    self.phase = SyncPhase::Connecting;
                    self.last_error = None;
                    self.retry_at = None;
                }
                _ => return Err(self.illegal(event_name)),
            },
            SyncEvent::DismissError => match from {
                SyncPhase::Error => {
                    self.phase = SyncPhase::Offline;
                    self.last_error = None;
                    self.retry_at = None;
                }
                _ => return Err(self.illegal(event_name)),
            },
        }

        let changed = changed && from != self.phase;
        Ok(Transition {
            from,
            to: self.phase,
            changed,
        })
    }

    fn illegal(&self, event: &'static str) -> IllegalTransition {
        IllegalTransition {
            from: self.phase,
            event,
        }
    }
}

/// One queued delivery: all payload segments for a document that should be
/// sent together, in order.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PendingOp {
    seq: u64,
    doc_id: String,
    segments: Vec<Vec<u8>>,
    queued_at: i64,
    attempts: u32,
    last_error: Option<String>,
}

impl PendingOp {
    /// Monotonic queue sequence number (delivery order).
    pub const fn seq(&self) -> u64 {
        self.seq
    }

    /// Logical document the payloads belong to.
    pub fn doc_id(&self) -> &str {
        &self.doc_id
    }

    /// Payload segments, oldest first. Each segment is sent as one update.
    pub fn segments(&self) -> &[Vec<u8>] {
        &self.segments
    }

    /// Unix timestamp the first segment was enqueued.
    pub const fn queued_at(&self) -> i64 {
        self.queued_at
    }

    /// How many delivery attempts this entry has had.
    pub const fn attempts(&self) -> u32 {
        self.attempts
    }

    /// The last failure recorded for this entry, if any.
    pub fn last_error(&self) -> Option<&str> {
        self.last_error.as_deref()
    }
}

/// The durable FIFO outbox.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct SyncQueue {
    next_seq: u64,
    ops: Vec<PendingOp>,
}

impl SyncQueue {
    /// An empty queue.
    pub fn new() -> Self {
        Self::default()
    }

    /// Append one update for `doc_id`, coalescing it with the tail entry when
    /// that entry targets the same document and has never been attempted.
    ///
    /// Returns the sequence number the payload ended up in.
    pub fn enqueue(
        &mut self,
        doc_id: impl Into<String>,
        payload: impl Into<Vec<u8>>,
        now: i64,
    ) -> u64 {
        let doc_id = doc_id.into();
        let payload = payload.into();

        if let Some(tail) = self.ops.last_mut() {
            if tail.doc_id == doc_id && tail.attempts == 0 && tail.last_error.is_none() {
                tail.segments.push(payload);
                return tail.seq;
            }
        }

        let seq = self.next_seq;
        self.next_seq = self.next_seq.saturating_add(1);
        self.ops.push(PendingOp {
            seq,
            doc_id,
            segments: vec![payload],
            queued_at: now,
            attempts: 0,
            last_error: None,
        });
        seq
    }

    /// Number of queued entries.
    pub fn len(&self) -> usize {
        self.ops.len()
    }

    /// Whether the outbox is empty.
    pub fn is_empty(&self) -> bool {
        self.ops.is_empty()
    }

    /// Total number of payload segments across all entries.
    pub fn segment_count(&self) -> usize {
        self.ops.iter().map(|op| op.segments.len()).sum()
    }

    /// Total payload bytes queued.
    pub fn total_bytes(&self) -> usize {
        self.ops
            .iter()
            .flat_map(|op| op.segments.iter())
            .map(Vec::len)
            .sum()
    }

    /// The queued entries in delivery order.
    pub fn ops(&self) -> &[PendingOp] {
        &self.ops
    }

    /// Drop every queued entry (used when the user discards local changes).
    pub fn clear(&mut self) {
        self.ops.clear();
    }

    /// Ensure the persisted sequence counter is ahead of every stored entry.
    fn rebase_seq(&mut self) {
        if let Some(max) = self.ops.iter().map(PendingOp::seq).max() {
            self.next_seq = self.next_seq.max(max.saturating_add(1));
        }
    }

    /// Record a failed attempt against the entry `seq`.
    fn record_failure(&mut self, seq: u64, message: impl Into<String>) {
        if let Some(op) = self.ops.iter_mut().find(|op| op.seq == seq) {
            op.attempts = op.attempts.saturating_add(1);
            op.last_error = Some(message.into());
        }
    }

    /// Replay every queued entry through `transport` in FIFO order.
    ///
    /// A failure is recorded on that entry and replay continues with the next
    /// one; successfully delivered entries are removed. This is the function
    /// that makes "one bad op must not block the rest" true.
    pub fn flush_with<T: SyncTransport + ?Sized>(&mut self, transport: &mut T) -> FlushReport {
        let mut sent_segments = 0_usize;
        let mut failed_ops = 0_usize;
        let mut failures: Vec<(u64, String)> = Vec::new();
        let mut sent: HashSet<u64> = HashSet::new();

        for op in &self.ops {
            let mut failure = None;
            for segment in &op.segments {
                match transport.send(&op.doc_id, segment) {
                    Ok(()) => sent_segments += 1,
                    Err(error) => {
                        failure = Some(error);
                        break;
                    }
                }
            }
            match failure {
                Some(error) => {
                    failed_ops += 1;
                    failures.push((op.seq, error));
                }
                None => {
                    sent.insert(op.seq);
                }
            }
        }

        for (seq, message) in &failures {
            self.record_failure(*seq, message.clone());
        }
        let last_error = failures.last().map(|(_, message)| message.clone());
        let sent_ops = sent.len();
        self.ops.retain(|op| !sent.contains(&op.seq));

        FlushReport {
            sent_ops,
            sent_segments,
            failed_ops,
            remaining_ops: self.ops.len(),
            last_error,
        }
    }
}

/// A transport that can send one document update.
///
/// Implementations are deliberately synchronous: the client supervisor runs on
/// its own worker thread, and keeping the trait free of `async` lets the core
/// be tested without an executor. `Err` is a human-readable reason; it is
/// stored on the queue entry and surfaced to the user.
pub trait SyncTransport {
    /// Deliver one payload for `doc_id`.
    fn send(&mut self, doc_id: &str, payload: &[u8]) -> Result<(), String>;
}

/// Outcome of one [`SyncQueue::flush_with`] pass.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FlushReport {
    /// Entries fully delivered and removed this pass.
    pub sent_ops: usize,
    /// Payload segments accepted (includes segments of a partially delivered
    /// entry that failed halfway).
    pub sent_segments: usize,
    /// Entries that failed and remain queued.
    pub failed_ops: usize,
    /// Entries still queued after the pass.
    pub remaining_ops: usize,
    /// Last failure reason observed, for the status UI.
    pub last_error: Option<String>,
}

/// Errors raised by [`SyncOutbox`].
#[derive(Debug, Error)]
pub enum SyncStoreError {
    /// Reading or writing the outbox file failed.
    #[error("sync outbox io error at {}: {source}", path.display())]
    Io {
        /// File that could not be read/written.
        path: PathBuf,
        /// Underlying filesystem error.
        #[source]
        source: io::Error,
    },
    /// The file exists but is not a valid outbox (or is a newer format).
    #[error("sync outbox is unreadable: {0}")]
    Corrupt(String),
    /// A file written by a newer build.
    #[error("sync outbox version {found} is newer than supported version {supported}")]
    Version {
        /// Version found on disk.
        found: u32,
        /// Highest version this build understands.
        supported: u32,
    },
    /// The state machine rejected an event.
    #[error(transparent)]
    State(#[from] IllegalTransition),
}

#[derive(Debug, Serialize, Deserialize)]
struct OutboxFile {
    version: u32,
    state: SyncState,
    queue: SyncQueue,
}

/// A persisted state machine + offline queue pair.
///
/// Every mutating method writes the whole outbox atomically before returning,
/// so a crash cannot leave the state claiming a different amount of work than
/// the queue actually holds.
#[derive(Debug)]
pub struct SyncOutbox {
    path: PathBuf,
    state: SyncState,
    queue: SyncQueue,
}

impl SyncOutbox {
    /// Open (or create in memory) the outbox at `path`.
    ///
    /// A missing file yields an empty, offline outbox; it is only written once
    /// something changes. An existing file is parsed and its pending counters
    /// are reconciled against the queue.
    pub fn open(path: impl Into<PathBuf>) -> Result<Self, SyncStoreError> {
        let path = path.into();
        if !path.exists() {
            return Ok(Self {
                path,
                state: SyncState::new(),
                queue: SyncQueue::new(),
            });
        }

        let text = std::fs::read_to_string(&path).map_err(|source| SyncStoreError::Io {
            path: path.clone(),
            source,
        })?;
        let file: OutboxFile =
            toml::from_str(&text).map_err(|error| SyncStoreError::Corrupt(error.to_string()))?;
        if file.version > OUTBOX_VERSION {
            return Err(SyncStoreError::Version {
                found: file.version,
                supported: OUTBOX_VERSION,
            });
        }

        let mut outbox = Self {
            path,
            state: file.state,
            queue: file.queue,
        };
        outbox.queue.rebase_seq();
        outbox
            .state
            .reconcile_pending(outbox.queue.len(), outbox.queue.segment_count());
        // Repair the only inconsistent pair a crash could leave behind: an
        // `idle` phase with undelivered work. Everything else is exactly what
        // was saved.
        if outbox.state.phase == SyncPhase::Idle && !outbox.queue.is_empty() {
            outbox.state.phase = SyncPhase::Syncing;
        }
        Ok(outbox)
    }

    /// Where this outbox is persisted.
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// The state machine.
    pub const fn state(&self) -> &SyncState {
        &self.state
    }

    /// The offline queue.
    pub const fn queue(&self) -> &SyncQueue {
        &self.queue
    }

    /// Queue one local update and persist immediately.
    pub fn enqueue(
        &mut self,
        doc_id: impl Into<String>,
        payload: impl Into<Vec<u8>>,
        now: i64,
    ) -> Result<u64, SyncStoreError> {
        let seq = self.queue.enqueue(doc_id, payload, now);
        self.state
            .apply(SyncEvent::WorkQueued, now)
            .expect("WorkQueued is legal from every phase");
        self.reconcile();
        self.save()?;
        Ok(seq)
    }

    /// Apply one state event and persist.
    pub fn apply(
        &mut self,
        event: SyncEvent,
        now: i64,
    ) -> Result<Transition, SyncStoreError> {
        let transition = self.state.apply(event, now)?;
        self.reconcile();
        self.save()?;
        Ok(transition)
    }

    /// Mark a handshake as complete (connecting → idle/syncing).
    pub fn mark_connected(&mut self, now: i64) -> Result<Transition, SyncStoreError> {
        self.apply(SyncEvent::Connected, now)
    }

    /// Record a dropped connection and schedule the backoff retry.
    pub fn connection_lost(
        &mut self,
        message: Option<String>,
        now: i64,
    ) -> Result<Transition, SyncStoreError> {
        self.apply(SyncEvent::ConnectionLost { message }, now)
    }

    /// Record a local sync failure.
    pub fn fail(&mut self, message: impl Into<String>, now: i64) -> Result<Transition, SyncStoreError> {
        self.apply(SyncEvent::Failed(message.into()), now)
    }

    /// User-initiated disconnect.
    pub fn disconnect(&mut self, now: i64) -> Result<Transition, SyncStoreError> {
        self.apply(SyncEvent::Disconnected, now)
    }

    /// User-initiated retry of an errored session.
    pub fn retry(&mut self, now: i64) -> Result<Transition, SyncStoreError> {
        self.apply(SyncEvent::Retry, now)
    }

    /// Drain the queue through `transport`, updating state and persisting.
    ///
    /// The phase must be `idle` or `syncing`; otherwise the state machine
    /// rejects `FlushStarted` and nothing is sent.
    pub fn flush<T: SyncTransport + ?Sized>(
        &mut self,
        transport: &mut T,
        now: i64,
    ) -> Result<FlushReport, SyncStoreError> {
        self.state.apply(SyncEvent::FlushStarted, now)?;
        let report = self.queue.flush_with(transport);
        self.state.apply(
            SyncEvent::FlushFinished {
                sent: report.sent_ops,
                failed: report.failed_ops,
                remaining: report.remaining_ops,
                last_error: report.last_error.clone(),
            },
            now,
        )?;
        self.reconcile();
        self.save()?;
        Ok(report)
    }

    /// Persist the current state + queue atomically.
    pub fn save(&self) -> Result<(), SyncStoreError> {
        if let Some(parent) = self.path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent).map_err(|source| SyncStoreError::Io {
                    path: self.path.clone(),
                    source,
                })?;
            }
        }

        let text = toml::to_string(&OutboxFile {
            version: OUTBOX_VERSION,
            state: self.state.clone(),
            queue: self.queue.clone(),
        })
        .map_err(|error| SyncStoreError::Corrupt(error.to_string()))?;

        write_atomic(&self.path, text.as_bytes()).map_err(|source| SyncStoreError::Io {
            path: self.path.clone(),
            source,
        })
    }

    fn reconcile(&mut self) {
        self.state
            .reconcile_pending(self.queue.len(), self.queue.segment_count());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn work_queued_moves_idle_to_syncing() {
        let mut state = SyncState::new();
        state.apply(SyncEvent::Connect, 0).unwrap();
        state.apply(SyncEvent::Connected, 0).unwrap();
        assert_eq!(state.phase(), SyncPhase::Idle);

        state.apply(SyncEvent::WorkQueued, 0).unwrap();
        assert_eq!(state.phase(), SyncPhase::Syncing);
        assert_eq!(state.pending_ops(), 1);
    }

    #[test]
    fn backoff_grows_then_caps() {
        assert_eq!(backoff_delay(0), 0);
        assert_eq!(backoff_delay(1), 1);
        assert_eq!(backoff_delay(2), 2);
        assert_eq!(backoff_delay(3), 4);
        assert_eq!(backoff_delay(7), 60);
        assert_eq!(backoff_delay(99), 60);
    }
}
